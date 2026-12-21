/**
 * close() of the HTTP MCP server kills the decision consolidation (PDLC-3414, F-OPS-021.R3).
 *
 * `startHttpMcpServer` returns a handle whose close() is how an in-process host (an
 * embedding, a test) shuts the server down. The consolidation that `record_decision`
 * starts must not outlive that close() either, and close() must still close the server
 * when killing the consolidation goes wrong: reading the process table can throw (EMFILE),
 * and the consolidation, already stopped with SIGSTOP by then, must still get SIGKILL.
 *
 * The consolidation is a stand-in on the operator's PATH, outside the target repository.
 * It ignores SIGTERM, starts a child and waits. A witness
 * process outside the tree must survive.
 *
 * POSIX only (the stand-in is a shell script). The failing process-table walk is Linux
 * only: there the walk reads /proc, elsewhere it runs `ps`.
 */
import { getDefaultConfig } from '../../core/services/config-manager.js';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpMcpServer, type HttpMcpHandle } from './mcp.js';
import { _resetRootAllowlistForTesting } from '../../core/services/mcp-handlers/root-allowlist.js';

// Reading /proc throws while `failProcWalk` is set, the way it does when the process runs
// out of file descriptors.
const state = vi.hoisted(() => ({ failProcWalk: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const readdirSync = ((path: unknown, ...rest: unknown[]) => {
    if (state.failProcWalk && path === '/proc') {
      throw Object.assign(new Error("EMFILE: too many open files, scandir '/proc'"), { code: 'EMFILE' });
    }
    return (fs.readdirSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readdirSync;
  return { ...fs, readdirSync, default: { ...fs, readdirSync } };
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Live, non-zombie, not stopped-forever: a zombie is dead, it only waits to be reaped. */
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
    } catch { return false; }
  }
  return true;
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(100); }
  return cond();
}

const portRefuses = (port: number): Promise<boolean> => new Promise((res) => {
  const s = netConnect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); res(false); });
  s.once('error', () => res(true));
});

const dirs: string[] = [];
const pids = new Set<number>();
const children: ChildProcess[] = [];
const handles: HttpMcpHandle[] = [];

afterEach(async () => {
  state.failProcWalk = false;
  vi.unstubAllEnvs();
  while (handles.length) await handles.pop()!.close().catch(() => {});
  for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  pids.clear(); children.length = 0;
  _resetRootAllowlistForTesting();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface Stage { handle: HttpMcpHandle; consolidation: number; child: number; witness: number }

/** Start the server in-process, record a decision, wait until the stand-in consolidation runs. */
async function stage(): Promise<Stage> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ol-consolidate-close-')));
  dirs.push(base);
  const proj = join(base, 'proj');
  const binDir = join(base, 'bin');
  vi.stubEnv('PATH', binDir + ':' + (process.env.PATH ?? ''));
  mkdirSync(join(proj, '.openlore'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(proj, '.openlore', 'config.json'), JSON.stringify({ ...getDefaultConfig('nodejs'), generation: { provider: 'qwen', domains: 'auto' } }));
  const mark = join(base, 'consolidation.pids');
  writeFileSync(join(binDir, 'openlore'), [
    '#!/bin/sh',
    "trap '' TERM",
    'sleep 600 &',
    `echo "$$ $!" > "${mark}.tmp" && mv "${mark}.tmp" "${mark}"`,
    'wait',
    '',
  ].join('\n'));
  chmodSync(join(binDir, 'openlore'), 0o755);

  const witness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { detached: true, stdio: 'ignore' });
  children.push(witness);
  pids.add(witness.pid!);

  const token = randomUUID();
  const handle = await startHttpMcpServer({ http: true, host: '127.0.0.1', port: '0', token, root: [proj], writeRoot: [proj], watchAuto: false });
  handles.push(handle);
  const client = new Client({ name: 'consolidation-close-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const res = await client.callTool({
    name: 'record_decision',
    arguments: { directory: proj, title: 'Store sessions in Redis', rationale: 'The session API contract needs shared state across instances.' },
  }) as { isError?: boolean; content?: unknown };
  await client.close().catch(() => {});
  expect(res.isError, JSON.stringify(res.content)).toBeFalsy();

  expect(await waitFor(() => existsSync(mark), 15_000), 'consolidation never started').toBe(true);
  const [consolidation, child] = readFileSync(mark, 'utf8').trim().split(' ').map(Number);
  pids.add(consolidation);
  pids.add(child);
  expect(isAlive(consolidation) && isAlive(child)).toBe(true);
  return { handle, consolidation, child, witness: witness.pid! };
}

describe.skipIf(process.platform === 'win32')('startHttpMcpServer close(): the consolidation does not outlive it', () => {
  it('kills the consolidation and its descendants; the witness lives', async () => {
    const s = await stage();
    await s.handle.close();
    handles.length = 0;
    await waitFor(() => !isAlive(s.consolidation) && !isAlive(s.child), 3000);
    expect([s.consolidation, s.child].filter(isAlive), 'consolidation or its child outlived close()').toEqual([]);
    expect(isAlive(s.witness), 'witness outside the tree was hit').toBe(true);
    expect(await portRefuses(s.handle.port), 'port still taken').toBe(true);
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('reading the process table throws: close() still closes the server, the stopped consolidation still gets SIGKILL', async () => {
    const s = await stage();
    state.failProcWalk = true;
    const closed = s.handle.close();
    handles.length = 0;
    await expect(closed).resolves.toBeUndefined();
    state.failProcWalk = false;
    expect(await portRefuses(s.handle.port), 'port still taken').toBe(true);
    await waitFor(() => !isAlive(s.consolidation), 3000);
    expect(isAlive(s.consolidation), 'consolidation left alive (stopped by SIGSTOP)').toBe(false);
    expect(isAlive(s.witness), 'witness outside the tree was hit').toBe(true);
  }, 60_000);
});
