import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { confinedRename, confinedRm, confinedWriteFile, outputWriteRoot } from '../../utils/path-confinement.js';
import { join, relative, sep } from 'node:path';
import { readTarget, writeUnderApprovedDir } from '../services/write-target.js';
import { hasStoredVectorIndex } from '../analyzer/vector-store.js';
import { ROOT_IGNORE_FILES } from '../analyzer/file-walker.js';
import { committedPaths } from './index-worktree.js';
import { ARTIFACT_FINGERPRINT, ARTIFACT_SOURCE_STAMPS } from '../../constants.js';

/** Marker persisted under .openlore/analysis so the next reindex knows the base. */
export const REINDEX_STATE_FILE = 'reindex-state.json';
export const PENDING_FILE = 'reindex-pending.json';

interface ReindexState {
  /** Git ref (commit SHA) the index was last brought up to. */
  baseRef: string;
  updatedAt: string;
  dirty?: string[];
  analysis?: string;
  incremental?: boolean;
  /** The search baseline is unknown: the next reindex rebuilds both search tables. */
  searchRebuildRequired?: boolean;
  /** Root ignore rules the text index was last built with. */
  ignoreRulesSha256?: string;
  /** The rules changed before their digest was recorded: rebuild the text index. */
  textRebuildRequired?: boolean;
  /** Files the text index has no lines for because a reindex could not read them. */
  textSkipped?: string[];
}

export async function readState(outputPath: string, name = REINDEX_STATE_FILE): Promise<ReindexState | null> {
  try {
    const value = JSON.parse(await readFile(readTarget(outputPath, name), 'utf-8'));
    if (typeof value?.baseRef !== 'string' || (value.dirty && !Array.isArray(value.dirty))) throw new Error();
    return value as ReindexState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cannot read ${name}. Run "openlore analyze --force" to rebuild.`, { cause: error });
  }
}

// Analysis describes the graph. The search tables can still be on an earlier commit.
interface AnalysisBase {
  algorithm?: string;
  ignoreRulesSha256?: string;
  hash?: string | null;
  sourceStamps?: string[];
  commit?: string;
  computedAt?: string;
  dirty?: string[];
}

export async function analysisBase(outputPath: string, withRecords = true): Promise<AnalysisBase> {
  let value;
  try {
    value = JSON.parse(await readFile(readTarget(outputPath, ARTIFACT_FINGERPRINT), 'utf-8'));
    if (!value || (value.dirty && !Array.isArray(value.dirty))) throw new Error();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Cannot read fingerprint.json. Run "openlore analyze --force" to rebuild.', { cause: error });
  }
  if (!withRecords || !value.recordsSha256) return value;
  try {
    const raw = await readFile(readTarget(outputPath, ARTIFACT_SOURCE_STAMPS), 'utf8');
    if (createHash('sha256').update(raw).digest('hex') !== value.recordsSha256) throw new Error();
    const { dirty, sourceStamps } = JSON.parse(raw);
    if (!Array.isArray(dirty) || (sourceStamps && !Array.isArray(sourceStamps))) throw new Error();
    return { ...value, dirty, sourceStamps };
  } catch (error) {
    throw new Error(`Missing or invalid ${ARTIFACT_SOURCE_STAMPS}. Run "openlore analyze --force" to rebuild.`, { cause: error });
  }
}

/** Readers may run in another process. Never expose a partially written file. */
export async function writeAtomically(outputPath: string, name: string, content: string): Promise<void> {
  const path = writeUnderApprovedDir(outputPath, name);
  const tmp = path + '.' + randomUUID() + '.tmp';
  const root = outputWriteRoot(outputPath);
  await confinedWriteFile(root, tmp, content, { flag: 'wx' });
  try {
    await confinedRename(root, tmp, writeUnderApprovedDir(outputPath, name));
  } catch (error) {
    await confinedRm(root, tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * `settled` lists the paths this run applied. A watcher may add other paths
 * to the pending marker meanwhile: those stay pending for the next run.
 */
export async function writeState(
  outputPath: string, name: string, state: Omit<ReindexState, 'updatedAt'>, settled?: Iterable<string>,
): Promise<void> {
  await writeAtomically(outputPath, name, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2));
  if (name !== REINDEX_STATE_FILE) return;
  const pending = settled ? await readState(outputPath, PENDING_FILE).catch(() => null) : null;
  const done = new Set(settled);
  const rest = pending?.dirty?.filter(path => !done.has(path)) ?? [];
  if (!rest.length) {
    await confinedRm(outputWriteRoot(outputPath), writeUnderApprovedDir(outputPath, PENDING_FILE), { force: true });
    return;
  }
  // This run already handled the rebuild flags, so only the paths remain.
  await writeAtomically(outputPath, PENDING_FILE, JSON.stringify({
    baseRef: pending!.baseRef, analysis: state.analysis, incremental: true, dirty: rest, updatedAt: new Date().toISOString(),
  }, null, 2));
}

// A graph-only build (API, MCP, or CLI before search publication) changes
// the Git baseline. Carry forward the paths outstanding against either table,
// including transient worktree edits which Git no longer reports. Capturing
// the diff now also handles a later checkout back to the old search commit.
export async function carrySearchDelta(
  output: string, root: string,
  { commit, computedAt, dirty, hash, ignoreRulesSha256 }: {
    commit: string | null; computedAt: string; dirty: string[] | null; hash: string | null; ignoreRulesSha256: string;
  },
): Promise<void> {
  const textIndex = hasStoredVectorIndex(join(output, 'text-line-index'), 'text_lines');
  if (!textIndex && !hasStoredVectorIndex(join(output, 'vector-index'), 'functions')) {
    await clearDelta(output);
    return;
  }

  let paths: string[] | undefined;
  // Graph-only builds replace the fingerprint but leave the text index on
  // the rules it was built with. Keep them so reindex can rebuild it.
  let searchRules: string | undefined;
  let textRebuildRequired: boolean | undefined;
  let textSkipped: string[] | undefined;
  try {
    const previous = await analysisBase(output);
    const saved = await readState(output);
    const pending = await readState(output, PENDING_FILE);
    const state = saved?.analysis === previous.computedAt ? saved : null;
    const base = state?.baseRef ?? previous.commit;
    searchRules = pending?.ignoreRulesSha256 ?? state?.ignoreRulesSha256 ?? previous.ignoreRulesSha256;
    textRebuildRequired = pending?.textRebuildRequired;
    // The graph-only build does not touch text lines. These files still lack them.
    textSkipped = textIndex && pending?.textSkipped?.length ? pending.textSkipped : undefined;
    if (commit && base && /^[a-f0-9]{40,64}$/.test(base) && dirty && !pending?.searchRebuildRequired) {
      paths = [...new Set([
        ...(state?.dirty ?? previous.dirty ?? []), ...(pending?.dirty ?? []),
        ...await committedPaths(root, base, commit), ...dirty,
      ])];
      // For indexes without a rule digest the Git delta shows a rule change.
      if (textIndex && !searchRules && paths.some(path => ROOT_IGNORE_FILES.includes(path))) textRebuildRequired = true;
      // Clean Git status alone does not prove identical bytes after checkout.
      if (!paths.length && !state?.incremental && (!hash || hash !== previous.hash)) paths = undefined;
    }
  } catch {
    // Corrupt markers or an unreachable base must not prevent a full rebuild.
    // The next reindex rebuilds both search tables from the current graph.
  }
  const rulesChanged = textIndex && (textRebuildRequired || (!!searchRules && searchRules !== ignoreRulesSha256));
  if (paths?.length === 0 && !rulesChanged && !textSkipped) return clearDelta(output);
  await writeState(output, PENDING_FILE, {
    baseRef: commit ?? 'HEAD', analysis: computedAt, dirty: paths, searchRebuildRequired: paths ? undefined : true,
    ignoreRulesSha256: textIndex ? searchRules : undefined, textRebuildRequired: textIndex ? textRebuildRequired : undefined,
    textSkipped,
  });
  await confinedRm(outputWriteRoot(output), writeUnderApprovedDir(output, REINDEX_STATE_FILE), { force: true });
}

// Only a successful publication of both search tables supersedes the delta.
export async function clearDelta(output: string): Promise<void> {
  for (const name of [REINDEX_STATE_FILE, PENDING_FILE]) {
    await confinedRm(outputWriteRoot(output), writeUnderApprovedDir(output, name), { force: true });
  }
}

// Retain all touched paths until a successful Git catch-up. Watcher events can
// outlive their working-tree changes, as can the first writes of a failed batch.
export async function rememberDelta(root: string, outputPath: string, paths: string[]): Promise<void> {
  if (!paths.length || !existsSync(outputPath)) return;
  const fp = await analysisBase(outputPath, false);
  const pending = await readState(outputPath, PENDING_FILE);
  const dirty = new Set(pending?.dirty);
  for (const path of paths) dirty.add(relative(root, path).split(sep).join('/'));
  await writeState(outputPath, PENDING_FILE, {
    baseRef: fp.commit ?? 'HEAD', analysis: fp.computedAt, incremental: true, dirty: [...dirty],
    searchRebuildRequired: pending?.searchRebuildRequired,
    ignoreRulesSha256: pending?.ignoreRulesSha256, textRebuildRequired: pending?.textRebuildRequired,
    textSkipped: pending?.textSkipped,
  });
}

// Git may never report an ignored or unchanged file again. Keep the files a
// reindex could not read for the text index, so the next reindex reads them.
// `paths` replaces the previous list: this run has just tried those files.
export async function rememberTextSkips(outputPath: string, paths: string[]): Promise<void> {
  const pending = await readState(outputPath, PENDING_FILE);
  if (!paths.length && !pending?.textSkipped?.length) return;
  const fp = await analysisBase(outputPath, false);
  await writeState(outputPath, PENDING_FILE, {
    ...pending, baseRef: pending?.baseRef ?? fp.commit ?? 'HEAD', analysis: pending?.analysis ?? fp.computedAt,
    incremental: true, textSkipped: paths.length ? paths : undefined,
  });
}
