import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join, parse, sep } from 'node:path';
import { promisify } from 'node:util';

const git = promisify(execFile);

async function names(cwd: string, args: string[]): Promise<string[]> {
  // Git always emits slash-delimited names. -z preserves tabs, spaces and non-ASCII paths.
  const { stdout } = await git('git', ['--no-optional-locks', ...args], { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

export async function gitIgnoredDirectory(root: string, dir: string): Promise<boolean> {
  if (!dir) return false;
  try {
    await git('git', ['--no-optional-locks', 'check-ignore', '-q', '--', dir + '/'], { cwd: root });
    return true;
  } catch { return false; }
}

export async function trackedPaths(root: string): Promise<Set<string>> {
  return new Set(await names(root, ['ls-files', '--cached', '-z']));
}

export async function dirtyPaths(root: string): Promise<string[]> {
  const entries = await names(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  return entries.map(line => line.slice(3)).filter(name => !name.startsWith('.openlore/'));
}

// A portable search snapshot includes more than source files. A local note,
// ignored configuration file or modified manifest can also be in text_lines.
export async function cleanBuildCommit(root: string): Promise<string | undefined> {
  try {
    const sha = async () => (await git('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root })).stdout.trim();
    const before = await sha();
    const entries = await names(root, ['status', '--porcelain=v1', '-z', '--no-renames',
      '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none']);
    if (entries.some(line => !/^(?:!!|\?\?) \.openlore\//.test(line))) return undefined;
    return before === await sha() ? before : undefined;
  } catch {
    return undefined; // Local analysis does not depend on having a Git checkout.
  }
}

function safeRelativeName(rel: string): boolean {
  return typeof rel === 'string' && !rel.includes('\0') && !(sep === '\\' && rel.includes('\\')) &&
    !parse(rel).root && !rel.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git');
}

// A persisted marker can come from another checkout. Never follow its symlinks
// or let a path from that document escape the local repository.
export async function regularFile(root: string, rel: string): Promise<boolean> {
  if (!safeRelativeName(rel)) return false;
  let current = root;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) return false;
      if (i === parts.length - 1) return info.isFile();
      if (!info.isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
}

export async function committedPaths(root: string, base: string, head: string | null): Promise<string[]> {
  if (!head || base === head) return [];
  return names(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', '--end-of-options', base, head, '--']);
}

export async function indexWorktreeDelta(
  root: string, base: string, head: string | null, previous: string[], include: (path: string) => boolean,
): Promise<{ changed: string[]; deleted: string[]; dirty: string[] }> {
  // Compare the two trees directly, including after switching branches. A
  // merge-base diff misses files present only in the old checkout.
  const committed = await committedPaths(root, base, head);
  const dirty = (await dirtyPaths(root)).filter(include);
  const changed: string[] = [], deleted: string[] = [];
  // A marker can also mention a now-ignored file. Only allow current Git entries
  // and explicitly visible local files to supply content.
  const visible = previous.length
    ? new Set([...(await names(root, ['ls-files', '--cached', '-z'])), ...dirty])
    : undefined;
  // A formerly dirty file may have been restored or an untracked file removed.
  // Such paths disappear from git status but are still present in the index.
  for (const rel of new Set([...committed, ...dirty, ...previous])) {
    if (!safeRelativeName(rel) || !include(rel)) continue;
    const group = (!visible || visible.has(rel)) && await regularFile(root, rel) ? changed : deleted;
    group.push(join(root, rel));
  }
  return { changed, deleted, dirty };
}
