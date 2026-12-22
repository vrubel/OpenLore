#!/usr/bin/env node
/**
 * Judge one Windows unit run against the tracked deny-list (issue #434).
 *
 * The `windows-unit` CI job runs the ENTIRE suite on windows-latest — nothing is filtered out — and
 * this script decides whether the result is acceptable, in both directions:
 *
 *   1. a failing file that is NOT on the list is a NEW Windows regression → fail;
 *   2. a listed file with zero failures has been fixed → fail, so the entry must be deleted.
 *
 * An entry marked `flaky: true` is exempt from BOTH rules and merely reported. A file that
 * oscillates run to run cannot satisfy either one — listed and passing trips rule 2, unlisted and
 * failing trips rule 1 — so without this a single unstable file would fail the build whichever way
 * it was recorded. The flag is a last resort, not a mute button: it demands observed evidence in
 * the entry's reason, it prints on every run, and it is tracked as a bug to fix.
 *
 * A `flaky` entry is SCOPED TO THE CASES IT NAMES. It must carry a `tests` array of exact vitest
 * `fullName` strings, and only those cases are tolerated; any other failing case in the same file
 * is still a rule-1 regression. The flag is otherwise the one way a failing file leaves this job
 * green, so a file-wide `flaky` would leave the gate weakest exactly where a file is already known
 * to misbehave — one unstable case would mute every other case beside it, including a real
 * regression landing later. A suite that could not be collected has no `fullName` to match and is
 * therefore never tolerated, however the file is listed.
 *
 * Rule 2 is what keeps the list a shrinking backlog rather than a permanent hole. Rule 1 is what
 * makes the job a real gate: without it, the deny-list would be the only thing under test.
 *
 * WHY ONE RUN RATHER THAN TWO. The first version of this ran the suite with the listed files
 * excluded, then re-ran just those files to see if any passed. The two runs disagreed on their very
 * first outing: `git-diff-corpus-materialization.test.ts` passed in the small re-run and failed in
 * the full one. A test's outcome can depend on what else is running beside it — temp directories,
 * worker concurrency, shared fixtures — so two runs in two contexts can each be right and still
 * contradict each other, leaving the job with no consistent verdict. Judging a single run removes
 * the contradiction by construction, and costs about a minute: the full suite takes ~7m against
 * ~6.5m for the filtered one, because the excluded files fail fast far more often than they hang.
 *
 * Usage: node scripts/windows-unit-report.mjs <vitest-json-report>
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { stripVTControlCharacters } from 'node:util';
import { redactLocalPaths, redactSecretString } from '../src/core/services/secret-redaction.ts';

const LIST_PATH = join(process.cwd(), '.github', 'windows-unit-exclusions.json');
const reportPath = process.argv[2];

// Gitea does not upload the JSON artifact. Keep the first diagnostic line useful
// after cleanup, without emitting a stack, terminal controls or workflow commands.
const MAX_FILES = 40;
const MAX_CASES = 4;
function logText(value) {
  if (typeof value !== 'string') return '';
  const first = value.split(/[\r\n\u2028\u2029]/u, 1)[0];
  if (first.length > 4096) return '<long line omitted>';
  const line = stripVTControlCharacters(first).replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  // Hide short or custom credentials too, before cutting through a token.
  const safe = redactLocalPaths(redactSecretString(line))
    .replace(/(?:authorization|cookie|password|passwd|secret|token|api[_.-]?key)["']?\s*[:=].*|\b(?:bearer|basic)\s+\S+/gi, '[REDACTED]')
    .replace(/\b[a-z]:[\\/][^\s:]+/gi, '[path]')
    .replace(/:{2,}/g, ':').replace(/#{2,}/g, '#');
  return safe.length > 160 ? safe.slice(0, 159) + '…' : safe;
}

function die(message) {
  process.stderr.write(`\nwindows-unit-report: ${message}\n`);
  process.exit(1);
}

if (!reportPath) die('usage: windows-unit-report.mjs <vitest-json-report>');
if (!existsSync(reportPath)) {
  // A missing report means the run died before writing one — never read that as "nothing failed".
  die(`no JSON report at ${logText(reportPath)}; the suite did not run to completion.`);
}

const { exclusions } = JSON.parse(readFileSync(LIST_PATH, 'utf-8'));
const excluded = new Map(exclusions.map((entry) => [entry.file, entry]));

const missing = exclusions.filter((entry) => !existsSync(join(process.cwd(), entry.file)));
if (missing.length > 0) {
  die(
    'these entries name files that no longer exist — remove or rename them:\n' +
      missing.map((entry) => `  ${logText(entry.file)}`).join('\n'),
  );
}

// A `flaky` entry is the only way a FAILING file can leave this job green, so it is the one entry
// that must say exactly which cases it covers. Without `tests` the flag would mute the whole file,
// and a genuine new Windows failure in any other case of that file would pass unseen — the gate
// would be weakest precisely where a file is already known to misbehave.
const unscopedFlaky = exclusions.filter(
  (entry) =>
    entry.flaky &&
    (!Array.isArray(entry.tests) ||
      entry.tests.length === 0 ||
      entry.tests.some((name) => typeof name !== 'string' || name.trim() === '')),
);
if (unscopedFlaky.length > 0) {
  die(
    `${unscopedFlaky.length} entr(y/ies) marked \`flaky\` do not name the failing cases. Add a ` +
      '`tests` array of exact vitest `fullName` strings, so only those cases are tolerated and the ' +
      'rest of the file stays gated:\n' +
      unscopedFlaky.map((entry) => `  ${logText(entry.file)}`).join('\n'),
  );
}

const report = JSON.parse(readFileSync(reportPath, 'utf-8'));

/** Repo-relative, POSIX-spelled — vitest reports absolute Windows paths. */
function repoRelative(name) {
  const posix = name.replace(/\\/g, '/');
  const at = posix.indexOf('/src/');
  return at === -1 ? posix : posix.slice(at + 1);
}

const failuresByFile = new Map();
/** Which cases failed, per file, so a `flaky` entry can be judged case by case. */
const failedCasesByFile = new Map();
/** Files whose failure cannot be attributed to a named case — see `suiteFailures` below. */
const suiteFailures = new Map();
for (const suite of report.testResults ?? []) {
  const file = repoRelative(suite.name);
  const failed = (suite.assertionResults ?? []).filter((a) => a.status === 'failed');
  failuresByFile.set(file, (failuresByFile.get(file) ?? 0) + failed.length);
  const cases = failedCasesByFile.get(file) ?? [];
  for (const assertion of failed) {
    cases.push({ name: assertion.fullName ?? '', message: assertion.failureMessages?.[0] });
  }
  failedCasesByFile.set(file, cases);
  // Vitest may have failed to collect the suite, or a worker may have stopped
  // after collection. Neither case can be attributed to a named flaky test.
  if (suite.status === 'failed' && failed.length === 0) {
    failuresByFile.set(file, (failuresByFile.get(file) ?? 0) + 1);
    const pending = suite.assertionResults?.find((a) => a.status === 'pending');
    suiteFailures.set(file, {
      name: suite.assertionResults?.length ? '<suite failed outside a named test>' : '<suite could not be collected>',
      message: suite.message || (pending && `unfinished: ${pending.fullName}`),
    });
  }
}

const regressions = [];
for (const [file, count] of failuresByFile) {
  if (count === 0) continue;
  const entry = excluded.get(file);
  // Plain entries tolerate the entire file. A flaky entry covers named cases only.
  if (entry && !entry.flaky) continue;
  const cases = failedCasesByFile.get(file).filter(({ name }) => !entry || !entry.tests.includes(name));
  if (suiteFailures.has(file)) {
    cases.unshift(suiteFailures.get(file));
  }
  if (cases.length) regressions.push({ file, count: entry ? cases.length : count, flaky: !!entry, cases });
}

const flaky = exclusions.filter((entry) => entry.flaky);
const fixed = exclusions.filter(
  (entry) => !entry.flaky && (failuresByFile.get(entry.file) ?? 0) === 0,
);

const total = report.numTotalTests ?? 0;
const failed = report.numFailedTests ?? 0;
const pending = report.numPendingTests ?? 0;
const passed = report.numPassedTests ?? total - failed - pending - (report.numTodoTests ?? 0);
const stillFailing = exclusions.filter(
  (entry) => !entry.flaky && (failuresByFile.get(entry.file) ?? 0) > 0,
).length;
const filesRun = failuresByFile.size;
process.stdout.write(
  `windows-unit-report: ${passed}/${total} tests passed across ${filesRun} file${filesRun === 1 ? '' : 's'}; ${failed} failed, ${pending} pending; ` +
    `${stillFailing} of ${exclusions.length - flaky.length} deny-listed files still failing, ` +
    `${flaky.length} tolerated flaky, ${regressions.length} new.\n`,
);

// Reported every run, passing or failing, so a tolerated flake stays visible rather than becoming
// invisible permanent debt.
for (const entry of flaky) {
  const failedNames = (failedCasesByFile.get(entry.file) ?? []).map(({ name }) => name);
  const hit = entry.tests.filter((name) => failedNames.includes(name));
  process.stdout.write(
    `windows-unit-report: flaky (tolerated, tracked): ${logText(entry.file)} — ` +
      `${hit.length} of ${entry.tests.length} tolerated case(s) failing this run` +
      `${hit.length === 0 ? ' (all passed)' : `: ${hit.slice(0, MAX_CASES).map(logText).join('; ')}`}.\n`,
  );
}

if (regressions.length > 0) {
  const lines = [
    `NEW Windows failure(s) in ${regressions.length} file(s) that are not on the deny-list. ` +
      'Fix them, or add them to .github/windows-unit-exclusions.json with a reason:',
  ];
  for (const { file, count, flaky, cases } of regressions.sort((a, b) => b.count - a.count).slice(0, MAX_FILES)) {
    // Keep absolute runner paths out of the log without changing the key used by the gate.
    const label = /^(?:[a-z]:)?\//i.test(file)
      ? file.match(/\/(examples\/.*)$/)?.[1] ?? file.split('/').pop()
      : file;
    lines.push(`  ${logText(label)}  (${count} test${count === 1 ? '' : 's'}${flaky ? ' not covered by its flaky entry' : ''})`);
    for (const diagnostic of cases.slice(0, MAX_CASES)) {
      const name = logText(diagnostic.name) || '<unnamed test>';
      const message = logText(diagnostic.message);
      lines.push(`      ${name}${message ? ' — ' + message : ''}`);
    }
    if (cases.length > MAX_CASES) lines.push(`      … ${cases.length - MAX_CASES} more`);
  }
  if (regressions.length > MAX_FILES) lines.push(`  … ${regressions.length - MAX_FILES} more files`);
  // Let the pipe finish writing the diagnostics before Node exits.
  process.exitCode = 1;
  process.stderr.write(`\nwindows-unit-report: ${lines.join('\n')}\n`);
} else if (!stillFailing && !failed && (report.success === false || Number(process.env.OPENLORE_VITEST_EXIT ?? 0) !== 0)) {
  die('Vitest reported a failure outside the test results. Check the console log for worker errors.');
} else if (fixed.length > 0) {
  die(
    `${fixed.length} deny-listed file(s) now pass on Windows. Delete them from ` +
      '.github/windows-unit-exclusions.json so the list stays a shrinking backlog:\n' +
      fixed.map((entry) => `  ${logText(entry.file)}`).join('\n'),
  );
} else {
  process.stdout.write('windows-unit-report: OK — no new failures, and nothing stale on the list.\n');
}
