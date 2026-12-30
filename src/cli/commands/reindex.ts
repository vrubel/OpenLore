/**
 * openlore reindex command
 *
 * One-shot INCREMENTAL catch-up of the code knowledge base (call graph +
 * signatures + text-line + dependency-graph + vector index) for the files that
 * changed since the last index — WITHOUT a full `analyze --force` and WITHOUT a
 * long-lived file watcher. It computes the delta from git and drives the same
 * incremental pipeline the MCP watch mode uses (McpWatcher.reindexDelta), so
 * freshness is O(change), not O(repo).
 *
 * This is the batch-mode counterpart to `openlore mcp --watch-auto` (Spec 13.1):
 * the watcher keeps a live session fresh reactively; `reindex` does one delta
 * pass and exits — the right fit for discrete, between-run refreshes (e.g. a
 * control plane that re-indexes a target after pulling new commits).
 *
 * Boundary (documented, by design): the incremental path refreshes the graph,
 * signatures, text-line and dependency-edge lanes + the vector index. Repo-LEVEL
 * aggregates (architecture pattern, domains, high-value ranking in
 * repo-structure) are whole-tree derivations and are NOT recomputed here — a
 * periodic full `analyze --force` refreshes those "by cadence". This mirrors the
 * intended semantics of the `openlore.reindex: watch-auto` config: depth-1
 * continuously; full rebuild on a cadence.
 *
 * Precondition: a prior `analyze` must exist (llm-context + call-graph). Reindex
 * is a delta catch-up, not a cold build — it fails loud if the base index is
 * missing.
 */

import { Command } from 'commander';
import { execFileGit } from '../../utils/git-exec.js';
import { join, relative, sep } from 'node:path';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { jsonOutput } from '../output.js';
import { logger } from '../../utils/logger.js';
import { fileExists, formatDuration } from '../../utils/command-helpers.js';
import { resolveOpenspecDir } from '../../utils/openspec-dir.js';
import {
  OPENLORE_DIR,
  OPENLORE_ANALYSIS_SUBDIR,
  ARTIFACT_LLM_CONTEXT,
  OPENSPEC_DIR,
  OPENSPEC_SPECS_SUBDIR,
  OPENSPEC_DECISIONS_SUBDIR,
} from '../../constants.js';
import { EdgeStore } from '../../core/services/edge-store.js';
import { FileWalker, ROOT_IGNORE_FILES } from '../../core/analyzer/file-walker.js';
import { SpecVectorIndex } from '../../core/analyzer/spec-vector-index.js';
import { TextLineIndex } from '../../core/analyzer/text-line-index.js';
import { VectorIndex, VectorIndexRebuildRequired } from '../../core/analyzer/vector-index.js';
import { resolveEmbedder } from '../../core/analyzer/embedder.js';
import { FilePolicyResolver } from '../../core/configuration/policy.js';
import { readOpenLoreConfig } from '../../core/services/config-manager.js';
import { IndexUnavailable } from '../../core/analyzer/vector-store.js';
import { computePortableFingerprint } from '../../core/services/mcp-handlers/utils.js';
import {
  McpWatcher, SOURCE_EXTENSIONS, HTML_EXTENSIONS, isIgnoredRelPath, skipUnreadableText,
} from '../../core/services/mcp-watcher.js';
import {
  isGitRepository,
  isSkippableFile,
  classifyFile,
} from '../../core/drift/git-diff.js';
import { indexWorktreeDelta, regularFile } from '../../core/drift/index-worktree.js';
import {
  analysisBase, PENDING_FILE, readState, rememberTextSkips, REINDEX_STATE_FILE, writeState,
} from '../../core/drift/reindex-state.js';
import type { ChangedFile } from '../../types/index.js';

function isIndexable(p: string): boolean {
  return !isIgnoredRelPath(p) && !isSkippableFile(p) && !classifyFile(p).isTest &&
    (SOURCE_EXTENSIONS.test(p) || HTML_EXTENSIONS.test(p));
}

/**
 * Split a git diff into ABSOLUTE {changed, deleted} source paths for the watcher.
 * Pure — no fs/git — so it is unit-tested directly. Drops test files and
 * non-source noise (binaries/locks); handleBatch/handleDeletions apply the
 * authoritative per-language filter downstream. Renames become oldPath-deleted +
 * newPath-changed (add == delete-then-add in the incremental pipeline).
 */
export function splitDelta(files: ChangedFile[], rootPath: string): { changed: string[]; deleted: string[] } {
  const changedRel = new Set<string>();
  const deletedRel = new Set<string>();
  for (const f of files) {
    if (f.status === 'deleted') {
      if (isIndexable(f.path)) deletedRel.add(f.path);
    } else if (f.status === 'renamed') {
      if (f.oldPath && isIndexable(f.oldPath)) deletedRel.add(f.oldPath);
      if (isIndexable(f.path)) changedRel.add(f.path);
    } else {
      // added | modified
      if (isIndexable(f.path)) changedRel.add(f.path);
    }
  }
  return {
    changed: [...changedRel].map((rel) => join(rootPath, rel)),
    deleted: [...deletedRel].map((rel) => join(rootPath, rel)),
  };
}

/** Resolve the current HEAD commit SHA (marker for the NEXT reindex). */
async function currentHead(rootPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileGit('git', ['rev-parse', 'HEAD'], { cwd: rootPath });
    return stdout.trim() || null;
  } catch {
    return null; // e.g. a repo with no commits yet — marker stays unset, next run re-diffs
  }
}

async function resolveCommit(rootPath: string, ref: string): Promise<string | null> {
  // A leading dash would be read as an option. Check it here instead of
  // --end-of-options, which Git learned only in 2.30.
  if (!ref || ref.startsWith('-')) return null;
  try {
    const { stdout } = await execFileGit('git', ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], { cwd: rootPath });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export const reindexCommand = new Command('reindex')
  .description('Incrementally re-index only the files changed since the last analysis (delta catch-up, no full rebuild)')
  .option(
    '--since <ref>',
    'Re-index files changed since this git ref (default: last reindex marker, else the commit analyze recorded in fingerprint.json, else working-tree changes vs HEAD)'
  )
  .option(
    '--no-embed',
    'Refresh graph, signatures and keyword indexes without calling an embedding service',
  )
  .option(
    '--json',
    'Output the result as JSON only',
    false,
  )
  .action(async (options: { since?: string; embed?: boolean; json?: boolean }) => {
    const startTime = Date.now();
    const rootPath = process.cwd();
    const outputPath = join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    const jsonOnly = !!options.json;

    try {
      // ── Preconditions (fail-loud) ──────────────────────────────────────────
      if (!(await isGitRepository(rootPath))) {
        logger.error('Not a git repository. `reindex` computes the delta from git — run it inside the repo.');
        process.exitCode = 1;
        return;
      }
      const contextPath = join(outputPath, ARTIFACT_LLM_CONTEXT);
      if (!(await fileExists(contextPath)) || !EdgeStore.exists(outputPath)) {
        logger.error('No existing analysis found (missing llm-context or call graph). Run "openlore analyze" first — reindex is a delta catch-up, not a cold build.');
        process.exitCode = 1;
        return;
      }
      // A read never migrates a stale schema. An incremental update cannot
      // repopulate missing rows, so leave the marker and request a full build.
      {
        const store = EdgeStore.open(EdgeStore.dbPath(outputPath));
        const wasReset = store.wasReset || store.notReady;
        store.close();
        if (wasReset) {
          logger.error('The call-graph index schema was upgraded — the incremental graph is stale. Run "openlore analyze --force" to rebuild before reindexing.');
          process.exitCode = 1;
          return;
        }
      }

      // A semantic index this run cannot keep current fails every run — an empty
      // delta included — until a full analysis rebuilds it; reporting "fresh" would
      // hide it. The preflight applies updateFiles()'s rule as if changes need
      // vectors (no generation, another or one-sided unnamed model, no embedder),
      // plus the lag marker an earlier refusal left. Graph and signatures are still
      // brought up to date; the reindex marker stays.
      const embed = options.embed ?? true;
      const config = await readOpenLoreConfig(rootPath);
      const embedder = embed ? await resolveEmbedder(config, outputPath).catch(() => null) : null;
      const policy = config?.filePolicies ? new FilePolicyResolver(config.filePolicies) : undefined;
      let blocker = await VectorIndex.incrementalUpdateBlocker(outputPath, embedder, embed, policy)
        ?? (embedder && SpecVectorIndex.embeddingsPending(outputPath)
        ? new VectorIndexRebuildRequired('vectors-behind', 'An earlier update left the specification embeddings incomplete.')
        : null);
      if (!blocker) {
        const openspecRoot = resolveOpenspecDir(rootPath, config?.openspecPath ?? OPENSPEC_DIR);
        if (await SpecVectorIndex.corpusReturned(
          outputPath, join(openspecRoot, OPENSPEC_SPECS_SUBDIR), join(openspecRoot, OPENSPEC_DECISIONS_SUBDIR),
        )) {
          blocker = new VectorIndexRebuildRequired('vectors-missing', 'The specification corpus is available again and needs indexing.');
        }
      }
      // The text says what this run did to the vector index: deletions may have been
      // published before a change was refused.
      const failVectorIndex = (cause: string, published: boolean, report: Record<string, unknown>, ordinaryRecovery = false): void => {
        if (jsonOnly) process.stdout.write(jsonOutput({ ...report, vectorIndex: 'rebuild-required', vectorIndexPublished: published }, 0) + '\n');
        const outcome = published
          ? 'This run published an update of it, but cannot keep it current.'
          : 'This run did not change it.';
        const recovery = ordinaryRecovery ? 'openlore analyze' + (embed ? '' : ' --no-embed') : VectorIndexRebuildRequired.recovery;
        logger.error(`The semantic vector index cannot be kept current incrementally: ${cause} ${outcome} Rebuild it with \`${recovery}\`.`);
        process.exitCode = 1;
      };

      // ── Compute the delta ──────────────────────────────────────────────────
      // Base ref precedence: explicit --since > last reindex marker > the commit
      // `analyze` recorded in fingerprint.json > HEAD (working-tree-only fallback).
      const fp = await analysisBase(outputPath);
      const saved = await readState(outputPath);
      const state = saved?.analysis === fp.computedAt || (!fp.algorithm && !saved?.analysis) ? saved : null;
      const pending = await readState(outputPath, PENDING_FILE);
      // A graph-only build could not tell which paths changed since the search
      // tables were published. Rebuild both from the current graph instead.
      const rebuildSearch = !!pending?.searchRebuildRequired;
      const priorDirty = [
        ...(state?.dirty ?? fp.dirty ?? []),
        // A crash can separate the pending write from the new fingerprint.
        ...(pending?.dirty ?? []),
      ];
      const baseRef = options.since ?? state?.baseRef ?? fp.commit ?? 'HEAD';
      const baseSource = options.since ? '--since' : state ? 'last reindex' : fp.commit ? 'analyze commit' : 'working tree';
      const head = await currentHead(rootPath);
      const resolvedBase = baseRef === 'HEAD' ? head : await resolveCommit(rootPath, baseRef);
      if (baseRef !== 'HEAD' && !resolvedBase) {
        logger.error(`Base ref "${baseRef}" (${baseSource}) does not resolve to a commit here — a shallow clone, rebase, or gc can orphan it. Run a full "openlore analyze", or pass --since <reachable-ref>. Refusing to diff against a silent fallback (it would leave a stale index).`);
        process.exitCode = 1;
        return;
      }
      const base = resolvedBase ?? 'HEAD';
      // The full CLI text index covers all walked files, including README,
      // templates and manifests. Do not send those files through the graph.
      const walked = TextLineIndex.exists(outputPath) ? await FileWalker.pathFilter(rootPath) : null;
      // Root ignore rules decide which files the text index contains. When they
      // change, rebuild that index from a new walk rather than refusing.
      const searchRules = pending?.ignoreRulesSha256 ?? state?.ignoreRulesSha256 ?? fp.ignoreRulesSha256;
      let rebuildText = !!walked && (rebuildSearch || !!pending?.textRebuildRequired ||
        (!!searchRules && walked.ignoreRulesSha256 !== searchRules));
      const textOnly = new Set<string>();
      const { changed, deleted, dirty } = await indexWorktreeDelta(rootPath, base, head, priorDirty, path => {
        // An index without a rule digest learns about a rule change from Git.
        if (walked && !searchRules && ROOT_IGNORE_FILES.includes(path)) rebuildText = true;
        if (isIndexable(path)) return true;
        if (!walked?.(path)) return false;
        textOnly.add(join(rootPath, path));
        return true;
      });
      // An earlier reindex could not read these files for the text index. Git
      // may never report them again, so read their lines again below.
      const retry: string[] = [];
      // Files this run still cannot reach. They stay pending for the next reindex.
      const unreachable: string[] = [];
      if (walked && Array.isArray(pending?.textSkipped)) {
        const listed = new Set([...changed, ...deleted]);
        for (const path of pending.textSkipped) {
          const abs = join(rootPath, path);
          if (listed.has(abs)) continue;
          let regular: boolean;
          try {
            regular = await regularFile(rootPath, path);
          } catch (error) {
            // A directory permission error can hide its .gitignore too. Keep
            // the retry until the regular file and its rules can both be checked.
            if (skipUnreadableText(path, error)) unreachable.push(path);
            continue;
          }
          if (regular && walked(path)) retry.push(abs);
        }
      }

      // Git may report a clean checkout with different bytes after line-ending
      // conversion, and it does not report files ignored by nested or personal
      // rules which the walker still analysed. Re-index such files as well.
      let verifiedHash: string | null | undefined;
      if (!state?.incremental && fp.algorithm && fp.hash) {
        const untouched = new Set(fp.sourceStamps);
        const delta = new Set(changed);
        const analysed = walked ?? await FileWalker.pathFilter(rootPath);
        const outside: string[] = [];
        verifiedHash = await computePortableFingerprint(rootPath, (path, stamp) => {
          const abs = join(rootPath, path);
          if (!fp.sourceStamps || untouched.has(stamp) || delta.has(abs) || !analysed(path)) return;
          if (isIndexable(path)) outside.push(abs);
          else if (walked) { textOnly.add(abs); outside.push(abs); }
        }).catch(error => {
          // Search metadata is optional. Never certify an incomplete walk.
          if (['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ESTALE'].includes(error.code)) return null;
          throw error;
        });
        changed.push(...outside);
        if (!fp.sourceStamps && verifiedHash && !changed.length && !retry.length && !deleted.length &&
            fp.commit === head && verifiedHash !== fp.hash) {
          logger.error('Source bytes outside the Git delta differ from the saved analysis. Run "openlore analyze --force" locally.');
          process.exitCode = 1;
          return;
        }
      }
      // The walk above sends a changed graph source to the graph. Read the
      // other files again for the text index only.
      {
        const listed = new Set(changed);
        for (const abs of retry) {
          if (listed.has(abs)) continue;
          changed.push(abs);
          textOnly.add(abs);
        }
      }

      const rebuilt = [...(rebuildText ? ['text'] : []), ...(rebuildSearch ? ['functions'] : [])];
      const rules = walked?.ignoreRulesSha256;
      // Paths a watcher adds to the pending marker during this run stay pending.
      const settled = [...priorDirty, ...[...changed, ...deleted].map(abs => relative(rootPath, abs).split(sep).join('/'))];
      if (changed.length === 0 && deleted.length === 0 && !rebuilt.length) {
        const unread = unreachable.length ? { skipped: unreachable } : {};
        if (blocker) {
          failVectorIndex(blocker.detail, false, { base, changed: 0, deleted: 0, ...unread }, blocker.reason === 'vectors-missing');
          return;
        }
        if (jsonOnly) {
          process.stdout.write(jsonOutput({ base, changed: 0, deleted: 0, upToDate: unreachable.length === 0, ...unread }, 0) + '\n');
        } else if (!unreachable.length) {
          logger.success(`Index is up to date — no indexed files changed since ${base.slice(0, 12)}.`);
        }
        if (head) await writeState(outputPath, REINDEX_STATE_FILE,
          { baseRef: head, dirty, analysis: fp.computedAt, incremental: state?.incremental, ignoreRulesSha256: rules },
          settled);
        // Writing the state drops the pending marker. Keep the files still out of reach.
        await rememberTextSkips(outputPath, unreachable);
        return;
      }

      // ── Apply the incremental update ───────────────────────────────────────
      const notice = rebuildSearch
        ? 'The previous search baseline was unknown, so both search tables were rebuilt from the current graph and files.'
        : rebuildText
          ? 'Root .gitignore or .openlore-ignore rules changed, so the text index was rebuilt from a new walk. The graph keeps its file set until the next full "openlore analyze".'
          : undefined;
      if (!jsonOnly) {
        logger.section('Incremental re-index');
        logger.info('Base', `${base.slice(0, 12)} (${baseSource})`);
        logger.info('Changed/added files', String(changed.length));
        logger.info('Deleted files', String(deleted.length));
        logger.blank();
      }

      const watcher = new McpWatcher({ rootPath, outputPath, embed });
      const applied = await watcher.reindexDelta(
        { changed, deleted, textOnly, rebuild: { text: rebuildText, functions: rebuildSearch && !blocker } }, verifiedHash,
      );
      const durationMs = Date.now() - startTime;
      // Files left without text lines because they could not be read. The next
      // reindex reads them again; a full analysis also clears the list.
      const skipped = [...new Set([...watcher.skippedTextPaths, ...unreachable])].sort();
      if (notice && jsonOnly) process.stderr.write(`[warn] ${sanitizeForTerminal(notice)}\n`);
      else if (notice) logger.warning(notice);

      // The semantic index refused part of the delta (or was blocked up front):
      // graph and signatures are applied, the index is not current. Fail (a control
      // plane then runs the full analysis) and keep the marker.
      const refusal = watcher.vectorRebuildRequired ?? blocker?.detail;
      if (refusal) {
        await rememberTextSkips(outputPath, skipped);
        failVectorIndex(refusal, watcher.vectorIndexPublished, {
          base, changed: applied.changed, deleted: applied.deleted,
          embed, durationMs, ...(rebuilt.length ? { rebuilt } : {}), ...(skipped.length ? { skipped } : {}),
        }, !watcher.vectorRebuildRequired && blocker?.reason === 'vectors-missing');
        return;
      }

      // Advance the marker to the current HEAD so the next reindex diffs from here.
      if (head) await writeState(outputPath, REINDEX_STATE_FILE,
        { baseRef: head, dirty, analysis: fp.computedAt, incremental: true, ignoreRulesSha256: rules }, settled);
      // Writing the state drops the skipped files from the pending marker. Keep them.
      await rememberTextSkips(outputPath, skipped);

      if (jsonOnly) {
        process.stdout.write(jsonOutput({
          base,
          changed: applied.changed,
          deleted: applied.deleted,
          embed,
          durationMs,
          ...(rebuilt.length ? { rebuilt, warning: notice } : {}),
          ...(skipped.length ? { skipped } : {}),
        }, 0) + '\n');
      } else {
        logger.success(`Re-indexed ${applied.changed} changed + ${applied.deleted} deleted file(s) in ${formatDuration(durationMs)}.`);
        logger.info('Note', 'Graph/signatures/vector are fresh. Repo-level summaries (architecture, domains) refresh on the next full "openlore analyze --force".');
      }
    } catch (error) {
      const recovery = error instanceof IndexUnavailable ? ' Rebuild locally with "openlore analyze --force".' : '';
      logger.error(`reindex failed: ${(error as Error).message}${recovery}`);
      process.exitCode = 1;
    }
  });
