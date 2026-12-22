import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { gitPathArgs } from '../../utils/git-args.js';
import { execFileGit, execFileGitSync } from '../../utils/git-exec.js';
import { regularFile } from './index-worktree.js';

const flags = ['--no-optional-locks', '--no-replace-objects'];
const maxBuffer = 64 * 1024 * 1024;
interface TreeFile { root: string; path: string; oid: string }

/** Why a full build cannot certify its text index. The text names one path. */
export class ProofWithheld extends Error {}

// Traverse only materialized gitlinks. Each submodule must be at the commit
// recorded by its parent and must use its own attributes and filter drivers.
async function collectTree(root: string, commit: string, prefix: string, blobs: Map<string, TreeFile>) {
  const opts = { cwd: root, maxBuffer };
  const { stdout } = await execFileGit('git', gitPathArgs(...flags, 'ls-tree', '-rz', '--full-tree', commit), opts);
  for (const row of stdout.split('\0')) {
    const match = /^(100644|100755|160000) (?:blob|commit) ([0-9a-f]+)\t/.exec(row);
    if (!match) continue;
    const path = row.slice(match[0].length), oid = match[2];
    if (match[1] === '160000') {
      const child = join(root, path);
      if (!existsSync(join(child, '.git'))) continue;
      const info = await execFileGit('git', [...flags, 'rev-parse', '--verify', 'HEAD'], { cwd: child });
      if (info.stdout.trim() !== oid) {
        throw new ProofWithheld(`submodule ${prefix + path} is not at the commit recorded by its parent (run "git submodule update")`);
      }
      await collectTree(child, oid, prefix + path + '/', blobs);
    } else {
      blobs.set(prefix + path, { root, path, oid });
    }
  }
  // Assume-unchanged and skip-worktree can hide a deleted file or a changed
  // ignore rule before it even reaches the walker. Include oversized paths.
  const { stdout: entries } = await execFileGit('git', gitPathArgs(...flags, 'ls-files', '-v', '-z'), opts);
  for (const row of entries.split('\0')) {
    if (!/^[a-zS] /.test(row)) continue;
    const path = row.slice(2);
    const file = blobs.get(prefix + path);
    if (!file) continue;
    const hidden = `${prefix + path} is marked assume-unchanged or skip-worktree and`;
    if (!await regularFile(root, path)) throw new ProofWithheld(`${hidden} is missing from the working tree`);
    const result = await execFileGit('git', [...flags, 'hash-object', '--path=' + path, '--', path], opts);
    if (result.stdout.trim() !== file.oid) throw new ProofWithheld(`${hidden} differs from the commit`);
  }
}

function blobId(file: TreeFile, input: Buffer): string {
  return createHash(file.oid.length === 64 ? 'sha256' : 'sha1')
    .update('blob ' + input.length + '\0').update(input).digest('hex');
}

// The text index reads the bytes Git checked out, which line-ending
// conversion and filters may change. Accept such a buffer when it carries the
// committed text: either it differs only by CR before LF, or Git's clean filter
// turns it into the blob and checking the blob out yields exactly these bytes.
// A lossy clean filter alone could hide private lines, hence the second test.
// 'filter' means only that second test failed: the filter maps the file to the
// blob, but its checkout of the blob is different.
function blobMismatch(file: TreeFile, bytes: Buffer): 'content' | 'filter' | undefined {
  if (blobId(file, bytes) === file.oid) return;
  if (bytes.includes(13) && blobId(file, Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')) === file.oid) {
    return;
  }
  const opts = { cwd: file.root, maxBuffer, stdio: 'pipe', encoding: 'buffer' } as const;
  try {
    const clean = execFileGitSync('git', [...flags, 'hash-object', '--path=' + file.path, '--stdin'], { ...opts, input: bytes });
    if (clean.toString().trim() !== file.oid) return 'content';
    return execFileGitSync('git', [...flags, 'cat-file', '--filters', '--path=' + file.path, file.oid], opts).equals(bytes) ? undefined : 'filter';
  } catch { return 'content'; }
}

export async function textInputProof(root: string, commit: string) {
  const blobs = new Map<string, TreeFile>();
  let reason: string | undefined;
  try {
    await collectTree(root, commit, '', blobs);
  } catch (error) {
    reason = error instanceof ProofWithheld ? error.message : `Git could not list commit ${commit.slice(0, 12)}`;
  }
  const hashes = new Map<string, string>();
  const withhold = (why: string) => { reason ??= why; };
  const outside = (name: string) => `${name} is not part of commit ${commit.slice(0, 12)}`;
  return {
    // A clean checkout can cross the limit after LF/CRLF or LFS conversion.
    // Bind the decision, not the contents of files excluded by size.
    oversized(path: string) {
      if (reason) return;
      const name = path.split(sep).join('/');
      if (!blobs.has(name) || hashes.has(name)) return withhold(outside(name));
      hashes.set(name, 'over-limit');
    },
    add(path: string, bytes: Buffer) {
      if (reason) return;
      const name = path.split(sep).join('/');
      const file = blobs.get(name);
      if (!file || hashes.has(name)) return withhold(outside(name));
      const mismatch = blobMismatch(file, bytes);
      // Either a local edit the filter hides, or a filter whose checkout varies.
      // A fresh clone tells them apart; only the second is beyond the publisher.
      if (mismatch === 'filter') {
        return withhold(`Git filter for ${name} does not reproduce the checked-out file from the commit ` +
          '(a local edit the filter hides, or filter output that varies); if a fresh clone reports this too, ' +
          'this repository cannot certify a transfer and receivers run local analysis');
      }
      if (mismatch) return withhold(`${name} differs from the committed file after Git line-ending and filter conversion`);
      hashes.set(name, createHash('sha256').update(bytes).digest('hex'));
    },
    /** Local search stays available. Only the transfer proof is withheld. */
    unreadable(path: string) {
      withhold(`${path.split(sep).join('/')} could not be read`);
    },
    get reason() { return reason; },
    finish() {
      if (reason) return;
      const names = [...hashes.keys()].sort();
      const digest = createHash('sha256');
      for (const name of names) digest.update(JSON.stringify([name, hashes.get(name)]) + '\n');
      return { names, textInputsSha256: digest.digest('hex') };
    },
  };
}
