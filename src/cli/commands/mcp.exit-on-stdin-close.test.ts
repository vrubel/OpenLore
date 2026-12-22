/**
 * `openlore mcp --exit-on-stdin-close` (PDLC-3414, F-OPS-021.R3).
 *
 * A server whose parent died past any signal handler (SIGKILL, out of memory) used to
 * live until reboot: nothing tied it to the parent. With the flag the server exits when
 * its stdin closes — the parent closed the pipe or died — in stdio and in --http mode.
 * Without the flag nothing changes: with --http, or while a file watcher runs, a stdin
 * from /dev/null (systemd, nohup, docker without -i, `stdio: 'ignore'` in Node) does not
 * stop it; plain stdio without a watcher still exits when stdin ends.
 *
 * The core learns whether a binary knows the flag from `openlore mcp --help`, so the
 * flag must be listed there.
 *
 * Every scenario keeps a witness process outside the server's tree; it must survive.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const CLI = join(REPO, 'src', 'cli', 'index.ts');
// In-process tsx loader: one process, no relay parent between the test and the server.
const TSX_LOADER = pathToFileURL(join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const NODE_CLI = ['--import', TSX_LOADER, CLI];
const EXIT_WITHIN_MS = 5000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const dirs: string[] = [];
const children: ChildProcess[] = [];
const pids = new Set<number>();
afterEach(async () => {
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  // On Windows the server can still hold its cwd after kill() returns.
  await Promise.all(children.map(child => exited(child, EXIT_WITHIN_MS)));
  children.length = 0; pids.clear();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
});

const project = (): string => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ol-stdin-close-')));
  dirs.push(base);
  const proj = join(base, 'proj');
  mkdirSync(proj);
  return proj;
};

/** A process outside the server's tree, in a group of its own: every scenario must leave it alive. */
const spawnWitness = (): number => {
  const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { detached: true, stdio: 'ignore' });
  children.push(w);
  return w.pid!;
};

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  // A killed parent cannot reap its child. On Linux the orphan may be a zombie
  // until the test runner's subreaper waits for it. It cannot hold an open port.
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat[stat.lastIndexOf(')') + 2] !== 'Z';
    } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; }
  }
  return true;
};

const exited = (child: ChildProcess, ms: number): Promise<boolean> => new Promise((res) => {
  if (child.exitCode !== null || child.signalCode) return res(true);
  const t = setTimeout(() => res(false), ms);
  child.once('exit', () => { clearTimeout(t); res(true); });
});

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(100); }
  return cond();
}

const PORT_RE = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/;

function httpArgs(proj: string, token: string, extra: string[]): string[] {
  return [...NODE_CLI, 'mcp', '--http', '--host', '127.0.0.1', '--port', '0', '--token', token,
    '--no-watch-auto', '--root', proj, '--write-root', proj, ...extra];
}

/** Start the HTTP server as a child of the test and wait until it listens. */
async function startHttp(proj: string, token: string, stdin: 'pipe' | 'ignore', extra: string[]): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, httpArgs(proj, token, extra), { cwd: proj, stdio: [stdin, 'ignore', 'pipe'] });
  children.push(child);
  let err = '';
  const port = await new Promise<number>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`server did not listen:\n${err}`)), 30_000);
    child.stderr!.on('data', (c: Buffer) => {
      err += c.toString();
      const m = PORT_RE.exec(err);
      if (m) { clearTimeout(t); res(Number(m[1])); }
    });
    child.once('exit', (code, sig) => { clearTimeout(t); rej(new Error(`server exited (${code ?? sig}) before listening:\n${err}`)); });
  });
  return { child, port };
}

/** An MCP `initialize` over HTTP; the status code tells whether the server answers. */
async function initialize(port: number, token: string): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stdin-close-test', version: '1.0.0' } } }),
  });
  await res.text();
  return res.status;
}

const portRefuses = (port: number): Promise<boolean> => new Promise((res) => {
  const s = connect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); res(false); });
  s.once('error', () => res(true));
});

describe('openlore mcp --exit-on-stdin-close', () => {
  it('is listed in `openlore mcp --help`', () => {
    const r = spawnSync(process.execPath, [...NODE_CLI, 'mcp', '--help'], { encoding: 'utf8' });
    expect(r.stdout).toContain('--exit-on-stdin-close');
  }, 60_000);

  it('--http: answers while the stdin pipe is open, exits and frees the port once it closes', async () => {
    const proj = project();
    const witness = spawnWitness();
    const token = randomUUID();
    const { child, port } = await startHttp(proj, token, 'pipe', ['--exit-on-stdin-close']);
    expect(await initialize(port, token)).toBe(200);
    await sleep(1500);
    expect(child.exitCode, 'exited with the pipe still open').toBeNull();
    expect(await initialize(port, token)).toBe(200);
    child.stdin!.end();
    expect(await exited(child, EXIT_WITHIN_MS), 'still running after stdin closed').toBe(true);
    expect(await portRefuses(port), 'port still taken').toBe(true);
    expect(isAlive(witness), 'witness outside the tree was hit').toBe(true);
  }, 60_000);

  it('--http: exits when the parent that holds the stdin pipe dies from SIGKILL', async () => {
    const proj = project();
    const witness = spawnWitness();
    const token = randomUUID();
    const log = join(proj, '..', 'server.log');
    // The parent gives the server a stdin pipe and a log file for stderr (not a pipe to
    // itself: a broken stderr pipe would end the server for the wrong reason), prints
    // the server pid, then waits to be killed.
    const parentSrc = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const err = fs.openSync(process.env.T_LOG, 'a');
      const s = spawn(process.execPath, JSON.parse(process.env.T_ARGS), { cwd: process.env.T_CWD, stdio: ['pipe', 'ignore', err] });
      process.stdout.write(String(s.pid) + '\\n');
      setInterval(() => {}, 1e6);
    `;
    closeSync(openSync(log, 'w'));
    const parent = spawn(process.execPath, ['-e', parentSrc], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, T_LOG: log, T_CWD: proj, T_ARGS: JSON.stringify(httpArgs(proj, token, ['--exit-on-stdin-close'])) },
    });
    children.push(parent);
    const serverPid = await new Promise<number>((res) => {
      let out = '';
      parent.stdout!.on('data', (c: Buffer) => { out += c.toString(); if (out.includes('\n')) res(Number(out.trim())); });
    });
    pids.add(serverPid);
    const listening = await waitFor(() => PORT_RE.test(readFileSync(log, 'utf8')), 30_000);
    expect(listening, readFileSync(log, 'utf8')).toBe(true);
    const port = Number(PORT_RE.exec(readFileSync(log, 'utf8'))![1]);
    expect(await initialize(port, token)).toBe(200);
    parent.kill('SIGKILL');
    expect(await waitFor(() => !isAlive(serverPid), EXIT_WITHIN_MS), 'server outlived its parent').toBe(true);
    pids.delete(serverPid);
    expect(await portRefuses(port), 'port still taken').toBe(true);
    expect(isAlive(witness), 'witness outside the tree was hit').toBe(true);
  }, 60_000);

  it('stdio: answers the client, exits once the client closes stdin', async () => {
    const proj = project();
    const witness = spawnWitness();
    // --watch keeps the event loop busy, so the exit comes from the flag and not from
    // an event loop that simply ran out of work.
    const child = spawn(process.execPath, [...NODE_CLI, 'mcp', '--exit-on-stdin-close', '--watch', proj, '--root', proj, '--write-root', proj],
      { cwd: proj, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    let err = '';
    child.stderr!.on('data', (c: Buffer) => { err += c.toString(); });
    const reply = new Promise<string>((res, rej) => {
      let out = '';
      const t = setTimeout(() => rej(new Error(`no reply:\n${err}`)), 30_000);
      child.stdout!.on('data', (c: Buffer) => { out += c.toString(); if (out.includes('\n')) { clearTimeout(t); res(out.split('\n')[0]); } });
      child.once('exit', (code, sig) => { clearTimeout(t); rej(new Error(`server exited (${code ?? sig}) before replying:\n${err}`)); });
    });
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stdin-close-test', version: '1.0.0' } } }) + '\n');
    expect(JSON.parse(await reply).result?.serverInfo?.name).toBe('openlore');
    await sleep(1000);
    expect(child.exitCode, 'exited with stdin still open').toBeNull();
    child.stdin!.end();
    expect(await exited(child, EXIT_WITHIN_MS), `still running after stdin closed:\n${err}`).toBe(true);
    expect(isAlive(witness), 'witness outside the tree was hit').toBe(true);
  }, 60_000);

  it('without the flag: --http with stdin from /dev/null stays up and answers', async () => {
    const proj = project();
    const witness = spawnWitness();
    const token = randomUUID();
    const { child, port } = await startHttp(proj, token, 'ignore', []);
    await sleep(3000);   // a server with the flag would have exited on the empty stdin at once
    expect(child.exitCode, 'server exited').toBeNull();
    expect(await initialize(port, token)).toBe(200);
    expect(isAlive(witness), 'witness outside the tree was hit').toBe(true);
  }, 60_000);
});
