/**
 * PDLC-3414: the consolidation lock under interleavings that real timing hits only
 * rarely. node:fs/promises is wrapped so a test can hold or fail calls on the lock path
 * and so replay the interleaving deterministically.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, utimes, readFile } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { acquireDecisionsLock } from './lock.js';
import { decisionsDir } from './store.js';

type Hook = (op: string, args: unknown[]) => Promise<void> | void;
const fsHook = vi.hoisted(() => ({ before: null as Hook | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const wrap = <K extends 'stat' | 'readFile' | 'unlink' | 'rename'>(op: K) =>
    (async (...args: unknown[]) => {
      await fsHook.before?.(op, args);
      return (real[op] as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as (typeof real)[K];
  return {
    ...real,
    stat: wrap('stat'),
    readFile: wrap('readFile'),
    unlink: wrap('unlink'),
    rename: wrap('rename'),
  };
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const eacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
let root: string;
let lockPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ol-lock-race-'));
  await mkdir(decisionsDir(root), { recursive: true });
  lockPath = join(decisionsDir(root), '.consolidate.lock');
});
afterEach(async () => {
  fsHook.before = null;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('acquireDecisionsLock — stealing a stale lock', () => {
  it('two waiters that judged the same stale lock: the late one does not remove the fresh lock the first took', async () => {
    await writeFile(lockPath, `99999 ${new Date(Date.now() - 200_000).toISOString()} ${hostname()}`);
    const old = (Date.now() - 200_000) / 1000; // older than STALE_MS (120 s)
    await utimes(lockPath, old, old);

    // Both waiters examine the stale lock before either removes it; the second one's
    // removal then runs only after the first has taken the lock afresh.
    let firstTaken!: () => void;
    const taken = new Promise<void>((r) => { firstTaken = r; });
    let statsHeld = 0;
    let releaseStats!: () => void;
    const statsGate = new Promise<void>((r) => { releaseStats = r; });
    let removals = 0;
    fsHook.before = async (op, args) => {
      if (args[0] !== lockPath) return;
      if (op === 'stat' && statsHeld < 2) {
        if (++statsHeld === 2) releaseStats();
        await statsGate;
      }
      if ((op === 'unlink' || op === 'rename') && ++removals === 2) {
        await Promise.race([taken, sleep(1000)]);
      }
    };

    const held: string[] = [];
    const a = acquireDecisionsLock(root).then((r) => { held.push('a'); return r; });
    const b = acquireDecisionsLock(root).then((r) => { held.push('b'); return r; });
    void Promise.race([a, b]).then(() => firstTaken());

    await sleep(800);
    expect(held, 'both waiters hold the lock at once').toHaveLength(1);
    const first = held[0] === 'a' ? a : b;
    const second = held[0] === 'a' ? b : a;
    await (await first)();
    await (await second)();
    expect(held).toHaveLength(2);
  }, 10_000);
});

describe('acquireDecisionsLock — a lock it cannot read or examine', () => {
  it.each(['readFile', 'stat'])('%s failing with EACCES: waits with a pause, no busy loop', async (failing) => {
    await writeFile(lockPath, `1 ${new Date().toISOString()} ${hostname()}`);
    let calls = 0;
    fsHook.before = (op, args) => {
      if (op === failing && args[0] === lockPath) { calls++; throw eacces(); }
    };
    let acquired = false;
    const p = acquireDecisionsLock(root).then((r) => { acquired = true; return r; });
    p.catch(() => {});
    await sleep(600);
    const seen = calls;
    fsHook.before = null;
    await rm(lockPath);
    await (await p)();
    expect(acquired).toBe(true);
    expect(seen, 'polled without pause').toBeLessThan(20);
  }, 10_000);

  it('readFile failing with EACCES on a lock dated in the future: gives up at MAX_WAIT_MS and proceeds, as on base', async () => {
    const content = `1 ${new Date().toISOString()} ${hostname()}`;
    await writeFile(lockPath, content);
    const future = (Date.now() + 3_600_000) / 1000; // clock skew: never reaches STALE_MS
    await utimes(lockPath, future, future);
    fsHook.before = (op, args) => {
      if (op === 'readFile' && args[0] === lockPath) throw eacces();
    };
    // The clock jumps past MAX_WAIT_MS (180 s) once acquire has taken its start time.
    const realNow = Date.now.bind(Date);
    const t0 = realNow();
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + (realNow() - t0 > 100 ? 181_000 : 0));

    const p = acquireDecisionsLock(root);
    p.catch(() => {});
    const got = await Promise.race([p, sleep(2000).then(() => null)]);
    vi.restoreAllMocks();
    fsHook.before = null;
    if (got === null) { await rm(lockPath); await (await p)(); }
    expect(got, 'kept looping past MAX_WAIT_MS').not.toBeNull();
    expect(await readFile(lockPath, 'utf8'), 'stole a lock it could not judge').toBe(content);
    await got!();
    expect(await readFile(lockPath, 'utf8'), 'best-effort release removed the holder lock').toBe(content);
  }, 10_000);
});

describe('acquireDecisionsLock — a system without PID namespaces (not Linux)', () => {
  it('no namespace in the record nor on this side: a dead holder on this host is robbed at once', async () => {
    fsHook.before = (op, args) => {
      if (op === 'stat' && args[0] === '/proc/self/ns/pid') {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      }
    };
    vi.resetModules();   // the own namespace is read once per module
    const fresh = await import('./lock.js');
    const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise<void>((r) => dead.once('exit', () => r()));
    await writeFile(lockPath, `${dead.pid} ${new Date().toISOString()} ${hostname()}`);

    const t0 = Date.now();
    const got = await Promise.race([fresh.acquireDecisionsLock(root), sleep(5000).then(() => null)]);
    expect(got, 'waited on a lock whose holder is dead').not.toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect((await readFile(lockPath, 'utf8')).split(' '), 'recorded a namespace it has not got')
      .toEqual([String(process.pid), expect.any(String), hostname()]);
    await got!();
  }, 10_000);
});
