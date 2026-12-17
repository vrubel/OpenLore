import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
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
}

export async function readState(outputPath: string, name = REINDEX_STATE_FILE): Promise<ReindexState | null> {
  try {
    const value = JSON.parse(await readFile(join(outputPath, name), 'utf-8'));
    if (typeof value?.baseRef !== 'string' || (value.dirty && !Array.isArray(value.dirty))) throw new Error();
    return value as ReindexState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cannot read ${name}. Run "openlore analyze --force" to rebuild.`);
  }
}

// A fresh full analysis supersedes any old reindex marker, even on the same commit.
interface AnalysisBase {
  algorithm?: string;
  hash?: string | null;
  sourceStamps?: string[];
  commit?: string;
  computedAt?: string;
  dirty?: string[];
}

export async function analysisBase(outputPath: string, withRecords = true): Promise<AnalysisBase> {
  let value;
  try {
    value = JSON.parse(await readFile(join(outputPath, ARTIFACT_FINGERPRINT), 'utf-8'));
    if (!value || (value.dirty && !Array.isArray(value.dirty))) throw new Error();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Cannot read fingerprint.json. Run "openlore analyze --force" to rebuild.');
  }
  if (!withRecords || !value.recordsSha256) return value;
  try {
    const raw = await readFile(join(outputPath, ARTIFACT_SOURCE_STAMPS), 'utf8');
    if (createHash('sha256').update(raw).digest('hex') !== value.recordsSha256) throw new Error();
    const { dirty, sourceStamps } = JSON.parse(raw);
    if (!Array.isArray(dirty) || (sourceStamps && !Array.isArray(sourceStamps))) throw new Error();
    return { ...value, dirty, sourceStamps };
  } catch {
    throw new Error(`Missing or invalid ${ARTIFACT_SOURCE_STAMPS}. Run "openlore analyze --force" to rebuild.`);
  }
}

export async function writeState(outputPath: string, name: string, state: Omit<ReindexState, 'updatedAt'>): Promise<void> {
  const path = join(outputPath, name);
  const tmp = path + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2), { flag: 'wx' });
  await rename(tmp, path);
  if (name === REINDEX_STATE_FILE) await rm(join(outputPath, PENDING_FILE), { force: true });
}

// Retain all touched paths until a successful Git catch-up. Watcher events can
// outlive their working-tree changes, as can the first writes of a failed batch.
export async function rememberDelta(root: string, outputPath: string, paths: string[]): Promise<void> {
  if (!paths.length || !existsSync(outputPath)) return;
  const fp = await analysisBase(outputPath, false);
  const pending = await readState(outputPath, PENDING_FILE);
  const dirty = new Set(pending?.analysis === fp.computedAt ? pending?.dirty : []);
  for (const path of paths) dirty.add(relative(root, path).split(sep).join('/'));
  await writeState(outputPath, PENDING_FILE, {
    baseRef: fp.commit ?? 'HEAD', analysis: fp.computedAt, incremental: true, dirty: [...dirty],
  });
}
