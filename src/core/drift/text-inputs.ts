import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { regularFile } from './index-worktree.js';

const git = promisify(execFile);
const flags = ['--no-optional-locks', '--no-replace-objects'];
const maxBuffer = 64 * 1024 * 1024;
interface TreeFile { root: string; path: string; oid: string }

// Traverse only materialized gitlinks. Each submodule must be at the commit
// recorded by its parent and must use its own attributes and filter drivers.
async function collectTree(root: string, commit: string, prefix: string, blobs: Map<string, TreeFile>) {
  const opts = { cwd: root, maxBuffer };
  const { stdout } = await git('git', [...flags, 'ls-tree', '-rz', '--full-tree', commit], opts);
  for (const row of stdout.split('\0')) {
    const match = /^(100644|100755|160000) (?:blob|commit) ([0-9a-f]+)\t/.exec(row);
    if (!match) continue;
    const path = row.slice(match[0].length), oid = match[2];
    if (match[1] === '160000') {
      const child = join(root, path);
      if (!existsSync(join(child, '.git'))) continue;
      const info = await git('git', [...flags, 'rev-parse', '--verify', 'HEAD'], { cwd: child });
      if (info.stdout.trim() !== oid) throw new Error('Submodule commit mismatch');
      await collectTree(child, oid, prefix + path + '/', blobs);
    } else {
      blobs.set(prefix + path, { root, path, oid });
    }
  }
  // Assume-unchanged and skip-worktree can hide a deleted file or a changed
  // ignore rule before it even reaches the walker. Include oversized paths.
  const { stdout: entries } = await git('git', [...flags, 'ls-files', '-v', '-z'], opts);
  for (const row of entries.split('\0')) {
    if (!/^[a-zS] /.test(row)) continue;
    const path = row.slice(2);
    const file = blobs.get(prefix + path);
    if (!file) continue;
    if (!await regularFile(root, path)) throw new Error('Tracked file missing');
    const result = await git('git', [...flags, 'hash-object', '--path=' + path, '--', path], opts);
    if (result.stdout.trim() !== file.oid) throw new Error('Tracked file changed');
  }
}

// For translated checkouts ask Git to normalize the actual indexed buffer.
// A lossy clean filter alone could hide private edits, so also check that the
// stored blob produces those exact bytes on checkout (or only CRLF differs).
function matchesBlob(file: TreeFile, bytes: Buffer): boolean {
  const blob = (input: Buffer) => createHash(file.oid.length === 64 ? 'sha256' : 'sha1')
    .update('blob ' + input.length + '\0').update(input).digest('hex');
  if (blob(bytes) === file.oid) return true;
  const opts = { cwd: file.root, maxBuffer, stdio: 'pipe' as const };
  try {
    const clean = execFileSync('git', [...flags, 'hash-object', '--path=' + file.path, '--stdin'], { ...opts, input: bytes });
    if (clean.toString().trim() !== file.oid) return false;
    if (blob(Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')) === file.oid) return true;
    return execFileSync('git', [...flags, 'cat-file', '--filters', '--path=' + file.path, file.oid], opts).equals(bytes);
  } catch { return false; }
}

export async function textInputProof(root: string, commit: string) {
  const blobs = new Map<string, TreeFile>();
  await collectTree(root, commit, '', blobs);
  const hashes = new Map<string, string>();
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
      const file = blobs.get(name);
      if (!file || hashes.has(name) || !matchesBlob(file, bytes)) { valid = false; return; }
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
