import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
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
  searchRebuildRequired?: boolean;
}

export async function readState(outputPath: string, name = REINDEX_STATE_FILE): Promise<ReindexState | null> {
  try {
    const value = JSON.parse(await readFile(readTarget(outputPath, name), 'utf-8'));
    if (typeof value?.baseRef !== 'string' || (value.dirty && !Array.isArray(value.dirty))) throw new Error();
    return value as ReindexState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cannot read ${name}. Run "openlore analyze --force" to rebuild.`);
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
    throw new Error('Cannot read fingerprint.json. Run "openlore analyze --force" to rebuild.');
  }
  if (!withRecords || !value.recordsSha256) return value;
  try {
    const raw = await readFile(readTarget(outputPath, ARTIFACT_SOURCE_STAMPS), 'utf8');
    if (createHash('sha256').update(raw).digest('hex') !== value.recordsSha256) throw new Error();
    const { dirty, sourceStamps } = JSON.parse(raw);
    if (!Array.isArray(dirty) || (sourceStamps && !Array.isArray(sourceStamps))) throw new Error();
    return { ...value, dirty, sourceStamps };
  } catch {
    throw new Error(`Missing or invalid ${ARTIFACT_SOURCE_STAMPS}. Run "openlore analyze --force" to rebuild.`);
  }
}

export async function writeState(outputPath: string, name: string, state: Omit<ReindexState, 'updatedAt'>): Promise<void> {
  const path = writeUnderApprovedDir(outputPath, name);
  const tmp = path + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2), { flag: 'wx' });
  await rename(tmp, writeUnderApprovedDir(outputPath, name));
  if (name === REINDEX_STATE_FILE) await rm(writeUnderApprovedDir(outputPath, PENDING_FILE), { force: true });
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
  try {
    const previous = await analysisBase(output);
    const saved = await readState(output);
    const pending = await readState(output, PENDING_FILE);
    const state = saved?.analysis === previous.computedAt ? saved : null;
    const base = state?.baseRef ?? previous.commit;
    if (commit && base && /^[a-f0-9]{40,64}$/.test(base) && dirty && !pending?.searchRebuildRequired) {
      paths = [...new Set([
        ...(state?.dirty ?? previous.dirty ?? []), ...(pending?.dirty ?? []),
        ...await committedPaths(root, base, commit), ...dirty,
      ])];
      // Graph-only builds replace the fingerprint but leave search on the
      // old rules. For indexes without a rule digest use the Git delta.
      if (textIndex && (previous.ignoreRulesSha256 ? previous.ignoreRulesSha256 !== ignoreRulesSha256
        : paths.some(path => ROOT_IGNORE_FILES.includes(path)))) paths = undefined;
      // Clean Git status alone does not prove identical bytes after checkout.
      else if (!paths.length && !state?.incremental && (!hash || hash !== previous.hash)) paths = undefined;
    }
  } catch {
    // Corrupt markers or an unreachable base must not prevent a full rebuild.
    // A delta cannot establish freshness until that rebuild has completed.
  }
  if (paths?.length === 0) return clearDelta(output);
  await writeState(output, PENDING_FILE, {
    baseRef: commit ?? 'HEAD', analysis: computedAt, dirty: paths, searchRebuildRequired: paths ? undefined : true,
  });
  await rm(writeUnderApprovedDir(output, REINDEX_STATE_FILE), { force: true });
}

// Only a successful publication of both search tables supersedes the delta.
export async function clearDelta(output: string): Promise<void> {
  for (const name of [REINDEX_STATE_FILE, PENDING_FILE]) {
    await rm(writeUnderApprovedDir(output, name), { force: true });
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
  });
}
