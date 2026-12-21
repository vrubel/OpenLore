import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextLineIndex, TEXT_INDEX_MAX_FILE_BYTES } from '../../core/analyzer/text-line-index.js';
import { openStoredVectorIndex } from '../../core/analyzer/vector-store.js';
import { VectorIndex } from '../../core/analyzer/vector-index.js';
import { analyzeCommand, runAnalysis } from './analyze.js';
import { openloreAnalyze } from '../../api/analyze.js';
import { EdgeStore } from '../../core/services/edge-store.js';

let root: string, output: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
const cli = (...args: string[]) => execFileSync(process.execPath, [
  '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../index.ts', import.meta.url)), ...args,
], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
const update = () => JSON.parse(cli('reindex', '--no-embed', '--json'));
const graphOnly = () => runAnalysis(root, output, { maxFiles: 1000, include: [], exclude: [] });
const edit = (name: string) => {
  writeFileSync(join(root, 'sample.ts'), 'export function ' + name + '() { return 2; }\n');
  git('add', 'sample.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', name);
};
const checkSearch = async (name: string) => {
  const { backend } = await openStoredVectorIndex(join(output, 'vector-index'), 'functions');
  expect((await backend.loadAll()).map(row => row.name)).toEqual([name]);
  const hits = await TextLineIndex.searchText(output, name, { filePath: 'sample.ts' });
  expect(hits.map(hit => hit.text)).toEqual(['export function ' + name + '() { return 2; }']);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ol-index-anchor-'));
  output = join(root, '.openlore', 'analysis');
  vi.stubEnv('HOME', root);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['EMBED_BASE_URL', 'EMBED_MODEL', 'QDRANT_URL']) vi.stubEnv(key, '');
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, '.gitignore'), '.openlore/\n');
  writeFileSync(join(root, 'README.md'), '# obsoletequartz\n');
  git('add', 'README.md', '.gitignore');
  edit('oldSymbol');
  cli('init', '--force');
  cli('analyze', '--force', '--no-embed');
}, 60_000); // Two CLI starts and a full analysis can exceed Vitest's default 10 s hook budget on CI.

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('publishes the updated text immediately on a full API build', async () => {
  writeFileSync(join(root, 'README.md'), '# currentjasper\n');
  await openloreAnalyze({ rootPath: root, force: true });
  expect(await TextLineIndex.searchText(output, 'currentjasper', { filePath: 'README.md' })).toHaveLength(1);
  expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
});

it.each([true, false])('refreshes README text without adding it to the graph (graph-only pass %s)', async graphBuild => {
  const readme = join(root, 'README.md');
  const search = (term: string) => TextLineIndex.searchText(output, term, { filePath: 'README.md' });
  expect(await search('obsoletequartz')).toHaveLength(1);
  writeFileSync(readme, '# currentjasper\n');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'README');
  const pending = join(output, 'reindex-pending.json');
  if (graphBuild) {
    await graphOnly();
    expect(JSON.parse(readFileSync(pending, 'utf8')).dirty).toContain('README.md');
  }
  expect(await search('obsoletequartz')).toHaveLength(1);
  const context = join(output, 'llm-context.json');
  const before = readFileSync(context, 'utf8');
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  expect(await search('obsoletequartz')).toHaveLength(0);
  expect(await search('currentjasper')).toHaveLength(1);
  expect(readFileSync(context, 'utf8')).toBe(before);
  const graph = EdgeStore.open(EdgeStore.dbPath(output));
  try { expect(graph.getNodesForFile('README.md')).toEqual([]); } finally { graph.close(); }
  expect(existsSync(pending)).toBe(false);
  expect(update()).toMatchObject({ upToDate: true });
  await checkSearch('oldSymbol');
});

const commitAll = (message: string) => {
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', message);
};

it('rebuilds the text index when root ignore rules hide or reveal an unchanged README', async () => {
  const search = () => TextLineIndex.searchText(output, 'obsoletequartz', { filePath: 'README.md' });
  const rules = join(root, '.gitignore');
  expect(update()).toMatchObject({ upToDate: true });
  writeFileSync(rules, '.openlore/\nREADME.md\n');
  commitAll('hide README');
  expect(update()).toMatchObject({ rebuilt: ['text'] });
  expect(await search()).toHaveLength(0);
  // The new rules are recorded with the rebuilt text index.
  expect(update()).toMatchObject({ upToDate: true });
  await checkSearch('oldSymbol');

  // The incoming search index may predate the rule digest. Its Git delta
  // still proves that the rules changed, even if README was untouched.
  cli('analyze', '--force', '--no-embed');
  const fingerprint = join(output, 'fingerprint.json');
  const prior = JSON.parse(readFileSync(fingerprint, 'utf8'));
  delete prior.ignoreRulesSha256;
  writeFileSync(fingerprint, JSON.stringify(prior));
  writeFileSync(rules, '.openlore/\n');
  commitAll('show README');
  expect(update()).toMatchObject({ rebuilt: ['text'] });
  expect(await search()).toHaveLength(1);

  // A graph-only build records the new rules for the graph only. The search
  // tables keep the earlier ones until the next reindex rebuilds the text.
  cli('analyze', '--force', '--no-embed');
  writeFileSync(rules, '.openlore/\nREADME.md\n');
  commitAll('hide README again');
  await graphOnly();
  expect(JSON.parse(readFileSync(join(output, 'reindex-pending.json'), 'utf8')).searchRebuildRequired).toBeUndefined();
  expect(await search()).toHaveLength(1);
  expect(update()).toMatchObject({ rebuilt: ['text'] });
  expect(await search()).toHaveLength(0);
  expect(update()).toMatchObject({ upToDate: true });
  await checkSearch('oldSymbol');
});

it('keeps rule changes without affected files cheap, and drops a deleted README hidden by new rules', async () => {
  // A rule that matches nothing rebuilds only the text index, once.
  writeFileSync(join(root, '.gitignore'), '.openlore/\n*.log\n');
  edit('bazQux');
  commitAll('ignore logs');
  expect(update()).toMatchObject({ rebuilt: ['text'] });
  await checkSearch('bazQux');
  expect(update()).toMatchObject({ upToDate: true });

  const rules = join(root, '.openlore-ignore');
  writeFileSync(rules, 'README.md\n');
  git('rm', '-q', 'README.md');
  commitAll('hide and delete README');
  expect(update()).toMatchObject({ rebuilt: ['text'] });
  expect(await TextLineIndex.searchText(output, 'obsoletequartz')).toHaveLength(0);
  writeFileSync(rules, '.openlore-ignore\nREADME.md\n');
  cli('analyze', '--force', '--no-embed');
  expect(update()).toMatchObject({ upToDate: true });
  // A local rule edit hidden from git status still reaches the text index.
  git('update-index', '--assume-unchanged', '.openlore-ignore');
  writeFileSync(rules, '.openlore-ignore\n');
  expect(git('status', '--porcelain', '--', '.openlore-ignore').length).toBe(0);
  expect(update()).toMatchObject({ rebuilt: ['text'] });
  expect(update()).toMatchObject({ upToDate: true });
});

it('rebuilds both search tables when a graph-only build cannot prove the search baseline', async () => {
  // An unreadable directory leaves the analysis without a source hash. A
  // graph-only build then cannot tell which bytes the search tables saw.
  const data = join(root, 'data');
  mkdirSync(data);
  writeFileSync(join(data, 'seed.ts'), 'export const seed = 1;\n');
  chmodSync(data, 0);
  try {
    cli('analyze', '--force', '--no-embed');
    expect(JSON.parse(readFileSync(join(output, 'fingerprint.json'), 'utf8')).hash).toBeNull();
    await graphOnly();
    expect(JSON.parse(readFileSync(join(output, 'reindex-pending.json'), 'utf8')).searchRebuildRequired).toBe(true);
    edit('bazQux');
    expect(update()).toMatchObject({ changed: 1, rebuilt: ['text', 'functions'] });
    await checkSearch('bazQux');
    expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
    expect(update()).toMatchObject({ upToDate: true });
  } finally {
    chmodSync(data, 0o700);
  }
});

it.each(['rules', 'baseline', 'dirty'])('skips an unreadable file in the text index as a full analysis does (%s)', async cause => {
  // rules: a root rule change rebuilds the text index. baseline: an unreadable
  // source leaves no source hash, so after a graph-only build reindex rebuilds
  // both search tables. dirty: Git reports an unreadable tracked file as changed.
  const dir = join(root, 'notes');
  mkdirSync(dir);
  const secret = join(dir, cause === 'baseline' ? 'out.ts' : 'secret.md');
  if (cause !== 'dirty') writeFileSync(join(root, '.git', 'info', 'exclude'), 'notes/' + basename(secret) + '\n');
  writeFileSync(secret, cause === 'baseline' ? 'export const secretword = 1;\n' : 'secretword\n');
  commitAll('notes');
  if (cause === 'baseline') chmodSync(secret, 0);
  try {
    cli('analyze', '--force', '--no-embed');
    if (cause === 'baseline') {
      expect(JSON.parse(readFileSync(join(output, 'fingerprint.json'), 'utf8')).hash).toBeNull();
      await graphOnly();
    }
    if (cause === 'rules') {
      writeFileSync(join(root, '.gitignore'), '.openlore/\n*.log\n');
      commitAll('ignore logs');
    }
    if (cause !== 'baseline') chmodSync(secret, 0);
    edit('bazQux');
    const run = spawnSync(process.execPath, [
      '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../index.ts', import.meta.url)), 'reindex', '--no-embed', '--json',
    ], { cwd: root, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ...cause === 'baseline' ? { rebuilt: ['text', 'functions'] } : cause === 'rules' ? { rebuilt: ['text'] } : { changed: 2 },
      skipped: ['notes/' + basename(secret)],
    });
    expect(run.stderr).toContain('The text index skips notes/' + basename(secret) + ', which cannot be read (EACCES)');
    expect(run.stderr).toContain('run "openlore analyze --force"');
    await checkSearch('bazQux');
    expect(await TextLineIndex.searchText(output, 'secretword')).toHaveLength(0);
  } finally {
    chmodSync(secret, 0o600);
  }
});

it.each([false, true])('reads a file again on the next reindex after a text rebuild could not read it (graph-only build between %s)', async between => {
  // Git ignores notes/doc.md through .git/info/exclude, so no Git delta names it later.
  const dir = join(root, 'notes');
  const doc = join(dir, 'doc.md');
  mkdirSync(dir);
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'notes/doc.md\n');
  writeFileSync(doc, 'firstword\n');
  commitAll('notes');
  cli('analyze', '--force', '--no-embed');
  const search = (term: string) => TextLineIndex.searchText(output, term, { filePath: join('notes', 'doc.md') });
  expect(await search('firstword')).toHaveLength(1);
  writeFileSync(doc, 'firstword\nsecondword\n');
  // A root rule change rebuilds the text index from a new walk.
  writeFileSync(join(root, '.gitignore'), '.openlore/\n*.log\n');
  commitAll('ignore logs');
  chmodSync(doc, 0);
  let first: Record<string, unknown>;
  try {
    first = update();
  } finally {
    chmodSync(doc, 0o644);
  }
  expect(first).toMatchObject({ rebuilt: ['text'], skipped: ['notes/doc.md'] });
  expect(await search('firstword')).toHaveLength(0);
  // A graph-only build leaves the text lines alone, so the file stays pending.
  if (between) await graphOnly();
  expect(update()).not.toHaveProperty('skipped');
  expect(await search('firstword')).toHaveLength(1);
  expect(await search('secondword')).toHaveLength(1);
  expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
  expect(update()).toMatchObject({ upToDate: true });
  await checkSearch('oldSymbol');
});

it('keeps a skipped file pending while its directory cannot be read', async () => {
  const dir = join(root, 'notes');
  const doc = join(dir, 'doc.md');
  mkdirSync(dir);
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'notes/doc.md\n');
  writeFileSync(doc, 'firstword\n');
  commitAll('notes');
  cli('analyze', '--force', '--no-embed');
  const search = (term: string) => TextLineIndex.searchText(output, term, { filePath: join('notes', 'doc.md') });
  writeFileSync(doc, 'firstword\nsecondword\n');
  writeFileSync(join(root, '.gitignore'), '.openlore/\n*.log\n');
  commitAll('ignore logs');
  chmodSync(doc, 0);
  try {
    expect(update()).toMatchObject({ rebuilt: ['text'], skipped: ['notes/doc.md'] });
  } finally {
    chmodSync(doc, 0o644);
  }
  chmodSync(dir, 0);
  let run: import('node:child_process').SpawnSyncReturns<string>;
  try {
    run = spawnSync(process.execPath, [
      '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../index.ts', import.meta.url)), 'reindex', '--no-embed', '--json',
    ], { cwd: root, encoding: 'utf8' });
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(run.status, run.stderr).toBe(0);
  expect(JSON.parse(run.stdout)).toMatchObject({ upToDate: false, skipped: ['notes/doc.md'] });
  expect(run.stderr).toContain('The text index skips notes/doc.md, which cannot be read (EACCES)');
  expect(await search('firstword')).toHaveLength(0);
  expect(update()).not.toHaveProperty('skipped');
  expect(await search('secondword')).toHaveLength(1);
  expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
});

it('sends an edited graph source to the graph after a text rebuild could not read it', async () => {
  // Git ignores gen/out.ts through .git/info/exclude. Only the source stamps reveal its edit.
  const dir = join(root, 'gen');
  const source = join(dir, 'out.ts');
  mkdirSync(dir);
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'gen/out.ts\n');
  writeFileSync(source, 'export function genOld() { return 1; }\n');
  commitAll('gen');
  cli('analyze', '--force', '--no-embed');
  writeFileSync(join(root, '.gitignore'), '.openlore/\n*.log\n');
  commitAll('ignore logs');
  chmodSync(source, 0);
  try {
    expect(update()).toMatchObject({ rebuilt: ['text'], skipped: ['gen/out.ts'] });
  } finally {
    chmodSync(source, 0o644);
  }
  // A graph-only build drops the reindex marker, so the next reindex checks source stamps.
  await graphOnly();
  writeFileSync(source, 'export function genNew() { return 2; }\n');
  const nodes = () => {
    const graph = EdgeStore.open(EdgeStore.dbPath(output));
    try { return graph.getNodesForFile('gen/out.ts').map(node => node.name); } finally { graph.close(); }
  };
  expect(update()).not.toHaveProperty('upToDate');
  expect(nodes()).toEqual(['genNew']);
  expect((await TextLineIndex.searchText(output, 'genNew', { filePath: 'gen/out.ts' })).map(row => row.text))
    .toEqual(['export function genNew() { return 2; }']);
  expect(update()).toMatchObject({ upToDate: true });
  expect(nodes()).toEqual(['genNew']);
});

it.each(['nested', 'exclude'])('uses the same ignore scope as analyze on a Git-ignored source (%s rule)', async mode => {
  mkdirSync(join(root, 'sub'));
  const generated = join(root, 'sub', 'gen.ts');
  if (mode === 'nested') writeFileSync(join(root, 'sub', '.gitignore'), 'gen.ts\n');
  else writeFileSync(join(root, '.git', 'info', 'exclude'), 'sub/gen.ts\n');
  commitAll('rules');
  writeFileSync(generated, 'export function subGenOld() { return 1; }\n');
  cli('analyze', '--force', '--no-embed');
  const indexed = async () => (await TextLineIndex.searchText(output, 'subGen', { filePath: 'sub/gen.ts' })).map(row => row.text);
  // Nested .gitignore is honored by the 3.11 walker. Repository-local Git
  // excludes are not project rules and must not hide an indexed edit.
  expect(await indexed()).toEqual(mode === 'nested' ? [] : ['export function subGenOld() { return 1; }']);
  writeFileSync(generated, 'export function subGenNew() { return 2; }\n');
  expect(git('status', '--porcelain').toString()).toBe('');
  expect(update()).toMatchObject(mode === 'nested' ? { upToDate: true } : { changed: 1 });
  expect(await indexed()).toEqual(mode === 'nested' ? [] : ['export function subGenNew() { return 2; }']);
});

it('resolves the saved base with a Git that predates --end-of-options', () => {
  // Git before 2.24 (diff) and 2.30 (rev-parse) rejects this option.
  const bin = join(root, '.old-git');
  mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nfor a in "$@"; do [ "$a" = "--end-of-options" ] && { echo "error: unknown option" >&2; exit 129; }; done\nexec ' + JSON.stringify(real) + ' "$@"\n');
  chmodSync(join(bin, 'git'), 0o755);
  writeFileSync(join(root, '.git', 'info', 'exclude'), '.old-git/\n');
  edit('bazQux');
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH };
  const out = execFileSync(process.execPath, [
    '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../index.ts', import.meta.url)), 'reindex', '--no-embed', '--json',
  ], { cwd: root, encoding: 'utf8', stdio: 'pipe', env });
  expect(JSON.parse(out)).toMatchObject({ changed: 1, deleted: 0 });
});

it('replays text-only worktree edits, removals and size limits alongside source changes', async () => {
  const readme = join(root, 'README.md');
  const search = (term: string) => TextLineIndex.searchText(output, term);
  writeFileSync(join(root, '.openlore-ignore'), 'skip.md\n');
  git('add', '.openlore-ignore');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'exclude skip.md');
  writeFileSync(readme, '# transientopal\n');
  cli('analyze', '--force', '--no-embed');
  expect(await search('transientopal')).toHaveLength(1);
  git('restore', 'README.md');
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  expect(await search('transientopal')).toHaveLength(0);
  expect(await search('obsoletequartz')).toHaveLength(1);

  writeFileSync(readme, 'oversizedtopaz' + ' '.repeat(TEXT_INDEX_MAX_FILE_BYTES));
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  expect(await search('obsoletequartz')).toHaveLength(0);
  expect(await search('oversizedtopaz')).toHaveLength(0);

  git('restore', 'README.md');
  writeFileSync(join(root, 'skip.md'), 'skipzircon\n');
  writeFileSync(join(root, 'extra.txt'), 'onlycitrine\n');
  edit('newSymbol');
  update();
  expect(await search('skipzircon')).toHaveLength(0);
  expect(await search('onlycitrine')).toHaveLength(1);
  expect(await search('obsoletequartz')).toHaveLength(1);
  await checkSearch('newSymbol');
  rmSync(readme);
  rmSync(join(root, 'extra.txt'));
  expect(update()).toMatchObject({ deleted: 2 });
  expect(await search('obsoletequartz')).toHaveLength(0);
  expect(await search('onlycitrine')).toHaveLength(0);
  await checkSearch('newSymbol');
});

it.each([true, false])('refreshes both search tables after graph-only analysis (prior marker %s)', async marker => {
  if (marker) {
    await graphOnly();
    expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
    expect(update()).toMatchObject({ upToDate: true });
  }
  edit('bazQux');
  await graphOnly();
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  await checkSearch('bazQux');
  expect(update()).toMatchObject({ upToDate: true });
});

it.each(['functions', 'lines'])('retains pending work when publishing %s fails after repeated analyses', async table => {
  edit('bazQux');
  await graphOnly();
  await graphOnly();
  const original = process.cwd();
  const exitCode = process.exitCode;
  try {
    process.chdir(root);
    const publish = table === 'functions' ? vi.spyOn(VectorIndex, 'build') : vi.spyOn(TextLineIndex, 'build');
    publish.mockRejectedValueOnce(new Error('storage unavailable'));
    await analyzeCommand.parseAsync(['--force', '--no-embed'], { from: 'user' });
    expect(publish).toHaveBeenCalledOnce();
  } finally {
    process.chdir(original);
    process.exitCode = exitCode;
  }
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  await checkSearch('bazQux');
});

it('repairs a partially published delta reverted before a graph-only rebuild', async () => {
  writeFileSync(join(output, 'dependency-graph.json'), '{');
  writeFileSync(join(root, 'sample.ts'), 'export function transientDraft() { return 1; }\n');
  expect(update).toThrow();
  expect(await TextLineIndex.searchText(output, 'transientDraft')).toHaveLength(1);
  git('restore', 'sample.ts');
  await graphOnly();
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  await checkSearch('oldSymbol');
  expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
});

it('retires the last function when a successful full build has no symbols', async () => {
  writeFileSync(join(root, 'sample.ts'), '// No symbols\n');
  cli('analyze', '--force', '--no-embed');
  const { backend } = await openStoredVectorIndex(join(output, 'vector-index'), 'functions');
  expect(await backend.loadAll()).toEqual([]);
  expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
});
