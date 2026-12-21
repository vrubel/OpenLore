/**
 * Spec 15 dogfood fix — the consolidation lock that stops concurrent
 * `decisions --consolidate` processes from clobbering pending.json.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, utimes, stat, readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { acquireDecisionsLock } from '../runtime/advisory-lock.js';
import { decisionsDir } from './store.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let root: string;

// PDLC-3414: a pid is judged only inside the PID namespace that wrote it (Linux: inode of
// /proc/self/ns/pid). A record without a namespace where this system has one (an older Linux
// writer) is judged by age alone; where neither side has one (macOS, Windows), host and pid decide.
const ownNs = (() => { try { return String(statSync('/proc/self/ns/pid').ino); } catch { return null; } })();

async function deadPid(): Promise<number> {
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise<void>((r) => dead.once('exit', () => r()));
  return dead.pid!;
}

/** Acquire must still be waiting after 600 ms; then the holder releases and it acquires. */
async function expectWaits(lockPath: string): Promise<void> {
  let acquired = false;
  const p = acquireDecisionsLock(root).then((r) => { acquired = true; return r; });
  await sleep(600);
  expect(acquired, 'stole a lock whose holder it cannot judge dead').toBe(false);
  await rm(lockPath);
  await (await p)();
}

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'ol-lock-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('acquireDecisionsLock', () => {
  it('serializes: a second acquire waits until the first releases', async () => {
    const release1 = await acquireDecisionsLock(root);
    let acquired2 = false;
    const p2 = acquireDecisionsLock(root).then((r) => { acquired2 = true; return r; });

    await sleep(450); // > poll interval (150ms): the second acquire must still be blocked
    expect(acquired2).toBe(false);

    await release1();
    const release2 = await p2;
    expect(acquired2).toBe(true);
    await release2();
  });

  it('release is idempotent (double release does not throw)', async () => {
    const release = await acquireDecisionsLock(root);
    await release();
    await expect(release()).resolves.toBeUndefined();
  });

  it('releasing frees the lock so the next acquire is immediate', async () => {
    const r1 = await acquireDecisionsLock(root);
    await r1();
    const t0 = Date.now();
    const r2 = await acquireDecisionsLock(root);
    expect(Date.now() - t0).toBeLessThan(300); // no waiting — lock was free
    await r2();
  });

  it('steals a stale lock left by a crashed holder', async () => {
    const dir = decisionsDir(root);
    await mkdir(dir, { recursive: true });
    const lockPath = join(dir, '.consolidate.lock');
    await writeFile(lockPath, '99999 crashed');
    const old = (Date.now() - 200_000) / 1000; // 200s ago > STALE_MS (120s)
    await utimes(lockPath, old, old);

    // Should steal the stale lock and return promptly, not hang.
    const release = await acquireDecisionsLock(root);
    await stat(lockPath); // lock exists again (ours)
    await release();
  }, 10_000);

  // PDLC-3414: the MCP server kills its consolidation with SIGKILL when it closes, so the
  // holder leaves a fresh lock behind. The next consolidation must not wait out STALE_MS.
  it.skipIf(ownNs === null)('steals a fresh lock at once when the pid recorded in it is dead on this host', async () => {
    const pid = await deadPid();
    const dir = decisionsDir(root);
    await mkdir(dir, { recursive: true });
    const lockPath = join(dir, '.consolidate.lock');
    await writeFile(lockPath, `${pid} ${new Date().toISOString()} ${hostname()} ${ownNs}`);

    const t0 = Date.now();
    const acquired = await Promise.race([acquireDecisionsLock(root), sleep(5000).then(() => null)]);
    expect(acquired, 'waited on a lock whose holder is dead').not.toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect((await readFile(lockPath, 'utf8')).split(' ')[0]).toBe(String(process.pid));
    await acquired!();
  }, 10_000);

  it('records its PID namespace in the lock where the system has one', async () => {
    const release = await acquireDecisionsLock(root);
    const fields = (await readFile(join(decisionsDir(root), '.consolidate.lock'), 'utf8')).split(' ');
    expect(fields[3]).toBe(ownNs ?? undefined);
    await release();
  });

  it('does not judge a dead pid recorded in another PID namespace with the same host name', async () => {
    const pid = await deadPid();
    const dir = decisionsDir(root);
    await mkdir(dir, { recursive: true });
    const lockPath = join(dir, '.consolidate.lock');
    await writeFile(lockPath, `${pid} ${new Date().toISOString()} ${hostname()} 0${ownNs ?? ''}`);
    await expectWaits(lockPath);
  }, 10_000);

  it.skipIf(ownNs === null)('does not judge a dead pid whose PID namespace is not recorded (older writer)', async () => {
    const pid = await deadPid();
    const dir = decisionsDir(root);
    await mkdir(dir, { recursive: true });
    const lockPath = join(dir, '.consolidate.lock');
    await writeFile(lockPath, `${pid} ${new Date().toISOString()} ${hostname()}`);
    await expectWaits(lockPath);
  }, 10_000);

  it('does not steal a fresh lock whose recorded holder is alive', async () => {
    const dir = decisionsDir(root);
    await mkdir(dir, { recursive: true });
    const lockPath = join(dir, '.consolidate.lock');
    const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
    try {
      await writeFile(lockPath, `${live.pid} ${new Date().toISOString()} ${hostname()}`);
      let acquired = false;
      const p = acquireDecisionsLock(root).then((r) => { acquired = true; return r; });
      await sleep(600);
      expect(acquired).toBe(false);
      await rm(lockPath);              // the holder releases
      await (await p)();
      expect(acquired).toBe(true);
    } finally {
      live.kill('SIGKILL');
    }
  }, 10_000);

  it('does not judge a pid recorded on another host', async () => {
    const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise<void>((r) => dead.once('exit', () => r()));
    const dir = decisionsDir(root);
    await mkdir(dir, { recursive: true });
    const lockPath = join(dir, '.consolidate.lock');
    await writeFile(lockPath, `${dead.pid} ${new Date().toISOString()} other-host-${hostname()}`);
    let acquired = false;
    const p = acquireDecisionsLock(root).then((r) => { acquired = true; return r; });
    await sleep(600);
    expect(acquired).toBe(false);
    await rm(lockPath);
    await (await p)();
  }, 10_000);
});
