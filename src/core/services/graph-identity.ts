import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  confinedMkdirSync, confinedRenameSync, confinedRmSync, confinedWriteFileSync, outputWriteRoot,
} from '../../utils/path-confinement.js';

// The identifier moves with the index. Keep it outside analysis, which a full
// rebuild can replace. The graph itself is stored only in PostgreSQL.
function marker(dir: string) {
  const root = realpathSync(dir);
  return join(basename(root) === 'analysis' ? dirname(root) : root, '.graph-id');
}
export function legacyGraphKey(dir: string) {
  return createHash('sha256').update(realpathSync(dir)).digest('hex');
}
export function savedGraphKey(dir: string) {
  const path = marker(dir);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  const ids = entry.isDirectory() ? readdirSync(path, { withFileTypes: true }) : [];
  if (ids.length !== 1 || !ids[0].isFile() || !/^[0-9a-f]{64}$/.test(ids[0].name))
    throw new Error('Invalid OpenLore graph identifier');
  return ids[0].name;
}

export function bindGraphKey(dir: string, key = randomBytes(32).toString('hex')) {
  const current = savedGraphKey(dir);
  if (current) return current;
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid OpenLore graph identifier');
  // Publish a complete, nonempty directory. A concurrent rename cannot
  // overwrite the winner; no hard links or advisory file locks are needed.
  const path = marker(dir);
  const root = outputWriteRoot(dirname(path));
  const staging = path + '-' + randomBytes(16).toString('hex');
  confinedMkdirSync(root, staging, { mode: 0o700 });
  const id = join(staging, key);
  try {
    confinedWriteFileSync(root, id, '', { flag: 'wx' });
    confinedRenameSync(root, staging, path);
    return key;
  } catch (error) {
    confinedRmSync(root, staging, { recursive: true, force: true });
    const winner = savedGraphKey(dir);
    if (!winner) throw error;
    return winner;
  }
}
