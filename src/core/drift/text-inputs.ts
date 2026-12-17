import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { regularFile } from './index-worktree.js';

// status can hide assume-unchanged, skip-worktree or filtered content. Compare
// the actual buffers passed to the line index with the blobs of one Git tree.
// Local analysis remains available even without a transferable proof.
export async function textInputProof(root: string, commit: string) {
  const { stdout } = await promisify(execFile)('git', ['--no-replace-objects', 'ls-tree', '-rz', '--full-tree', commit],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const blobs = new Map<string, string>();
  for (const row of stdout.split('\0')) {
    const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(row);
    if (match) blobs.set(row.slice(match[0].length), match[1]);
  }
  const hashes = new Map<string, string>();
  const format = commit.length === 64 ? 'sha256' : 'sha1';
  // A flagged file might not reach FileWalker at all (deleted, replaced by
  // a symlink or grown beyond the text size limit). Verify just those entries
  // independently, including ignore rules that can change the whole walk.
  const { stdout: flags } = await promisify(execFile)('git', ['ls-files', '-v', '-z'],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  for (const row of flags.split('\0')) {
    if (!/^[a-zS] /.test(row)) continue;
    const name = row.slice(2);
    if (!blobs.has(name)) continue;
    if (!await regularFile(root, name)) return;
    const file = join(root, name);
    const hash = createHash(format).update('blob ' + (await stat(file)).size + '\0');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest('hex') !== blobs.get(name)) return;
  }
  let valid = true;
  return {
    // A clean checkout can cross the limit after LF/CRLF or LFS conversion.
    // Bind the decision, not the contents of files excluded by size.
    oversized(path: string) {
      const name = path.split(sep).join('/');
      if (!blobs.has(name) || hashes.has(name)) { valid = false; return; }
      hashes.set(name, 'over-limit');
    },
    add(path: string, bytes: Buffer) {
      if (!valid) return;
      const name = path.split(sep).join('/');
      const blob = createHash(format).update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
      if (blobs.get(name) !== blob || hashes.has(name)) { valid = false; return; }
      hashes.set(name, createHash('sha256').update(bytes).digest('hex'));
    },
    finish() {
      if (!valid) return;
      const names = [...hashes.keys()].sort();
      const digest = createHash('sha256');
      for (const name of names) digest.update(JSON.stringify([name, hashes.get(name)]) + '\n');
      return { names, textInputsSha256: digest.digest('hex') };
    },
  };
}
