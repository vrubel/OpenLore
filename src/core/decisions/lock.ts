/**
 * Cross-process advisory lock for the decision store (Spec 15 dogfood fix).
 *
 * `record_decision` spawns a background `decisions --consolidate` per call. Under
 * rapid recording, several consolidations run at once; each does a
 * load → mutate → save of `pending.json`, and the later save clobbers the
 * earlier one — silently losing decisions (observed during the spec-15 dogfood:
 * 5 rapid records produced 3 stored decisions).
 *
 * Serializing consolidation behind this lock — and reloading the store *inside*
 * it — makes the read-modify-write safe: whoever holds the lock sees every draft
 * written so far, so nothing is lost.
 */
import { open, stat, unlink, mkdir, readFile, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { decisionsDir } from './store.js';

const LOCK_FILE = '.consolidate.lock';
const STALE_MS = 120_000;     // steal a lock older than this (crashed/killed holder); see also holderDead
const POLL_MS = 150;
const MAX_WAIT_MS = 180_000;  // give up waiting after this and proceed best-effort

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errCode = (err: unknown) => (err as NodeJS.ErrnoException).code;

/**
 * The PID namespace of this process (Linux: the inode of /proc/self/ns/pid), or null
 * where it cannot be read (macOS, Windows, /proc not mounted). A host name does not
 * name a PID namespace: containers of one pod, or a container with the host's name,
 * share a host name over a common directory while their pids mean different things.
 */
let ownPidNsP: Promise<string | null> | undefined;
function ownPidNs(): Promise<string | null> {
  ownPidNsP ??= stat('/proc/self/ns/pid').then((s) => String(s.ino), () => null);
  return ownPidNsP;
}

/**
 * The holder recorded in the lock (`<pid> <time> <host> <pid namespace>`) ran on this
 * host in this PID namespace and no longer exists: it was killed with SIGKILL (the MCP
 * server kills its consolidation that way when it closes, PDLC-3414) or crashed, and
 * could not release. A pid means something only in the namespace that wrote it, so a
 * lock from another host or namespace, or one without a namespace read where this system
 * has one (an older Linux writer), is judged by its age alone. Where neither side has a
 * namespace (macOS, Windows), host and pid decide.
 */
async function holderDead(content: string): Promise<boolean> {
  const [pid, , host, ns] = content.trim().split(' ');
  if (host !== hostname() || !/^[1-9]\d*$/.test(pid ?? '')) return false;
  const own = await ownPidNs();
  // No namespace on either side (not Linux): host and pid decide, as before PDLC-3414's
  // namespace field. This side has one and the record has none (an older Linux writer)
  // or another one: the pid cannot be judged here.
  if (own === null ? ns !== undefined : ns !== own) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (err) {
    return errCode(err) === 'ESRCH';   // EPERM: alive, another user's
  }
}

/** The lock file a waiter judged: its identity, and its content when readable. */
interface SeenLock { dev: bigint; ino: bigint; content: string | null }

/**
 * Remove the lock the waiter judged stale, and only that one. A plain unlink by path
 * would remove whatever file sits there, including the fresh lock another waiter took
 * after it stole the same dead lock first. So the file is moved aside under a unique
 * name (rename is atomic: exactly one waiter gets each file), compared with what was
 * judged, and deleted only when it is that lock; a fresh lock moved aside by mistake is
 * put back. Returns true when the path is free to retry at once, false to wait.
 */
async function stealLock(lockPath: string, seen: SeenLock): Promise<boolean> {
  const aside = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.stale`;
  try {
    await rename(lockPath, aside);
  } catch (err) {
    return errCode(err) === 'ENOENT';   // already gone: retry; otherwise wait and judge again
  }
  let same = false;
  try {
    const s = await stat(aside, { bigint: true });
    same = s.dev === seen.dev && s.ino === seen.ino
      && (seen.content === null || (await readFile(aside, 'utf8')) === seen.content);
  } catch { /* cannot compare: treat as not the judged lock */ }
  if (same) {
    await unlink(aside).catch(() => {});
    return true;
  }
  // Another waiter's fresh lock: put it back. Only a third waiter that took the free
  // path in between could be clobbered here — a far narrower window than unlink by path.
  await rename(aside, lockPath).catch(() => {});
  return false;
}

/**
 * Acquire the consolidation lock. Returns an idempotent release function.
 * Waits (polling) while another process holds it; steals a stale lock left by a
 * crashed or killed holder: one older than STALE_MS, or one whose holder is dead
 * (holderDead). A lock that cannot be read or examined is waited on like a held one.
 * On the rare MAX_WAIT timeout it proceeds without the lock rather than block a
 * background process forever.
 */
export async function acquireDecisionsLock(rootPath: string): Promise<() => Promise<void>> {
  const dir = decisionsDir(rootPath);
  await mkdir(dir, { recursive: true });
  const lockPath = join(dir, LOCK_FILE);
  const start = Date.now();

  for (;;) {
    try {
      const fh = await open(lockPath, 'wx'); // exclusive create — fails if held
      const ns = await ownPidNs();
      await fh.writeFile(`${process.pid} ${new Date().toISOString()} ${hostname()}${ns === null ? '' : ` ${ns}`}`);
      await fh.close();
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await unlink(lockPath).catch(() => {});
      };
    } catch (err) {
      if (errCode(err) !== 'EEXIST') throw err;
      // Held by someone else — steal if stale, else wait.
      let s;
      try {
        s = await stat(lockPath, { bigint: true });
      } catch (statErr) {
        if (errCode(statErr) === 'ENOENT') continue; // lock vanished between open and stat — retry acquire
        s = null;                                     // cannot examine it: wait like a held lock
      }
      if (s) {
        let content: string | null = null;
        try {
          content = await readFile(lockPath, 'utf8');
        } catch (readErr) {
          if (errCode(readErr) === 'ENOENT') continue; // vanished — retry acquire
          // unreadable (another user's, a mandatory access control denial): judge by age alone
        }
        const stale = Date.now() - Number(s.mtimeMs) > STALE_MS
          || (content !== null && (await holderDead(content)));
        if (stale && (await stealLock(lockPath, { dev: s.dev, ino: s.ino, content }))) continue;
      }
      if (Date.now() - start > MAX_WAIT_MS) {
        return async () => {}; // best-effort: proceed without the lock
      }
      await sleep(POLL_MS);
    }
  }
}

/** Run `fn` while holding the consolidation lock; always releases. */
export async function withDecisionsLock<T>(rootPath: string, fn: () => Promise<T>): Promise<T> {
  const release = await acquireDecisionsLock(rootPath);
  try {
    return await fn();
  } finally {
    await release();
  }
}
