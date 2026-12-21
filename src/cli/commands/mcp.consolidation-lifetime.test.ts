/**
 * Decision consolidation must not outlive the MCP server (PDLC-3414, F-OPS-021.R3).
 *
 * `record_decision` starts `openlore decisions --consolidate` in the background. That
 * process calls the agent CLI and waits for it, up to five minutes. If closing the
 * server leaves the consolidation or its agent CLI running, every recorded decision
 * leaves a `node` and a CLI behind.
 *
 * The scenario is the real one: the CLI server runs over HTTP inside a "run" process
 * group, the way the Maestro core starts it, and is closed by each way the core closes
 * it on pdlc-core 9f42086a:
 *   - `close()`: SIGTERM to the server's pid, SIGKILL only if it has not exited in time;
 *   - `killTree`: SIGTERM to the run group, SIGKILL to the group only if its root has not
 *     exited in time;
 *   - `killSubtree`: SIGTERM to every pid of the server's tree, SIGKILL to them only if
 *     the server has not exited in time.
 * The agent CLI is a stand-in that ignores SIGTERM and waits on a child of its own:
 * without a model provider the consolidation exits by itself and nothing would be left
 * to find. A witness process outside the tree, and a sibling of the server inside the
 * run group, must survive.
 *
 * The consolidation must also leave the host its own way out: `openlore serve` finishes
 * its teardown on SIGTERM (exit code 0, serve.json removed), and a stdio server without
 * --exit-on-stdin-close still exits once its client closes stdin. There the consolidation
 * is a stand-in in the target's node_modules/.bin.
 *
 * POSIX only: the stand-in is a shell script, and process groups do not exist on
 * Windows. The Windows path (`taskkill /T`) is not exercised here.
 */
import { getDefaultConfig } from '../../core/services/config-manager.js';
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const CLI = join(REPO, 'src', 'cli', 'index.ts');
// tsx as an in-process loader, not the `tsx` binary: the binary is a relay parent that
// forwards signals to a child, which would put a foreign process between the signal and
// the server under test.
const TSX_LOADER = pathToFileURL(join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const GRACE_MS = 2500;   // the core's grace before SIGKILL in killTree / killSubtree

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Live, non-zombie process. A zombie is dead: it only waits to be reaped. */
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
    } catch { return false; }
  }
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const state = (r.stdout ?? '').trim();
  return state !== '' && !state.startsWith('Z');
}

/** pid → its direct children, from one snapshot of the process table. */
function childrenMap(): Map<number, number[]> {
  const map = new Map<number, number[]>();
  const add = (pid: number, ppid: number) => { map.set(ppid, [...(map.get(ppid) ?? []), pid]); };
  if (process.platform === 'linux') {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        add(Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
      } catch { /* exited while scanning */ }
    }
    return map;
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  for (const line of (r.stdout ?? '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid) add(pid, ppid);
  }
  return map;
}

function descendantPids(root: number): number[] {
  const map = childrenMap();
  const out: number[] = [];
  const queue = [root];
  while (queue.length) {
    for (const c of map.get(queue.shift()!) ?? []) { out.push(c); queue.push(c); }
  }
  return out;
}

function parentPid(pid: number): number {
  if (process.platform === 'linux') {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  }
  return Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(100); }
  return cond();
}

const dirs: string[] = [];
const ownPids = new Set<number>();         // every process this file started or found in its own tree
const ownGroups = new Set<number>();
const spawned: ChildProcess[] = [];

afterEach(() => {
  for (const g of ownGroups) { try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ } }
  for (const p of ownPids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  for (const c of spawned) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  ownGroups.clear(); ownPids.clear(); spawned.length = 0;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface Stage {
  runRoot: ChildProcess;
  server: number;
  sibling: number;
  witness: number;
  consolidation: number;
  agent: number;
  agentChild: number;
}

/**
 * Raise the run group with the server and a sibling in it, record a decision, and wait
 * until the consolidation sits in the stand-in agent CLI.
 */
async function stage(): Promise<Stage> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ol-consolidate-')));
  dirs.push(base);
  const proj = join(base, 'proj');
  const bin = join(base, 'bin');
  mkdirSync(join(proj, '.openlore'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(proj, '.openlore', 'config.json'), JSON.stringify({ ...getDefaultConfig('nodejs'), generation: { provider: 'qwen', domains: 'auto' } }));
  // `openlore` on PATH is this tree's CLI: the consolidation runs the code under test.
  writeFileSync(join(bin, 'openlore'), `#!/bin/sh\nexec "${process.execPath}" --import "${TSX_LOADER}" "${CLI}" "$@"\n`);
  chmodSync(join(bin, 'openlore'), 0o755);
  // Stand-in agent CLI: ignores SIGTERM (as does its child, by inheritance) and waits.
  const mark = join(base, 'agent.pids');
  writeFileSync(join(bin, 'fake-agent'), [
    '#!/bin/sh',
    "trap '' TERM",
    'sleep 600 &',
    `echo "$PPID $$ $!" > "${mark}.tmp" && mv "${mark}.tmp" "${mark}"`,
    'wait',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'fake-agent'), 0o755);

  const witness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { detached: true, stdio: 'ignore' });
  spawned.push(witness);
  ownPids.add(witness.pid!);
  ownGroups.add(witness.pid!);

  const token = randomUUID();
  const serverArgv = [process.execPath, '--import', TSX_LOADER, CLI, 'mcp', '--http', '--host', '127.0.0.1', '--port', '0',
    '--token', token, '--no-watch-auto', '--root', proj, '--write-root', proj];
  // The run process: group leader, starts the server with stdin `ignore` as the core does,
  // plus a sibling, and prints their pids and the port once the server listens.
  const runSrc = `
    const { spawn } = require('node:child_process');
    const [cmd, ...args] = JSON.parse(process.env.T_SERVER_ARGV);
    const server = spawn(cmd, args, { cwd: process.env.T_SERVER_CWD, stdio: ['ignore', 'pipe', 'pipe'] });
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
    let buf = '', sent = false;
    server.stdout.resume();
    server.stderr.on('data', (c) => {
      buf += c;
      const m = /http:\\/\\/127\\.0\\.0\\.1:(\\d+)\\/mcp/.exec(buf);
      if (m && !sent) { sent = true; process.stdout.write(JSON.stringify({ server: server.pid, sibling: sibling.pid, port: Number(m[1]) }) + '\\n'); }
    });
    setInterval(() => {}, 1e6);
  `;
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    QWEN_CLI: join(bin, 'fake-agent'),
    OPENLORE_TELEMETRY: '0',
    T_SERVER_ARGV: JSON.stringify(serverArgv),
    T_SERVER_CWD: proj,
  };
  const runRoot = spawn(process.execPath, ['-e', runSrc], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
  spawned.push(runRoot);
  ownPids.add(runRoot.pid!);
  ownGroups.add(runRoot.pid!);
  let errBuf = '';
  runRoot.stderr!.on('data', (c: Buffer) => { errBuf += c.toString(); });
  const info = await new Promise<{ server: number; sibling: number; port: number }>((res, rej) => {
    let out = '';
    const t = setTimeout(() => rej(new Error(`server did not start:\n${errBuf}`)), 30_000);
    runRoot.stdout!.on('data', (c: Buffer) => {
      out += c.toString();
      const nl = out.indexOf('\n');
      if (nl >= 0) { clearTimeout(t); res(JSON.parse(out.slice(0, nl))); }
    });
  });
  ownPids.add(info.server);
  ownPids.add(info.sibling);

  const client = new Client({ name: 'consolidation-lifetime-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${info.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const res = await client.callTool({
    name: 'record_decision',
    arguments: { directory: proj, title: 'Store sessions in Redis', rationale: 'The session API contract needs shared state across instances.' },
  }) as { isError?: boolean; content?: Array<{ text?: string }> };
  await client.close().catch(() => {});
  expect(res.isError, JSON.stringify(res.content)).toBeFalsy();

  const reached = await waitFor(() => existsSync(mark), 30_000);
  expect(reached, `consolidation never reached the agent CLI:\n${errBuf}`).toBe(true);
  const [consolidation, agent, agentChild] = readFileSync(mark, 'utf8').trim().split(' ').map(Number);
  for (const p of [consolidation, agent, agentChild]) ownPids.add(p);
  // Precondition: this is the server's own consolidation, waiting on the agent CLI.
  expect(parentPid(consolidation)).toBe(info.server);
  expect(isAlive(agent) && isAlive(agentChild)).toBe(true);

  return { runRoot, server: info.server, sibling: info.sibling, witness: witness.pid!, consolidation, agent, agentChild };
}

/** After the close: the consolidation and its descendants are gone, foreign processes live. */
async function expectReaped(s: Stage, { siblingSurvives }: { siblingSurvives: boolean }): Promise<void> {
  const leaked = () => [s.consolidation, s.agent, s.agentChild].filter(isAlive);
  await waitFor(() => !isAlive(s.server) && leaked().length === 0, 3000);
  expect(isAlive(s.server), 'server is still alive').toBe(false);
  expect(leaked(), 'consolidation or its descendants outlived the server').toEqual([]);
  expect(isAlive(s.witness), 'witness outside the tree was hit').toBe(true);
  if (siblingSurvives) {
    expect(isAlive(s.sibling), 'sibling of the server in the run group was hit').toBe(true);
    expect(isAlive(s.runRoot.pid!), 'run process was hit').toBe(true);
  }
}

/**
 * A project whose `openlore` for the consolidation is a stand-in: spawnConsolidateBackground
 * finds it on the operator's PATH outside the target repository. The stand-in ignores SIGTERM,
 * starts a child of its own and waits; its pid and the child's land in the returned mark.
 */
function standInProject(prefix: string): { proj: string; mark: string; binDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(base);
  const proj = join(base, 'proj');
  const binDir = join(base, 'bin');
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
  return { proj, mark, binDir };
}

/** A process outside every tree under test, in a group of its own. */
function spawnWitness(): number {
  const witness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { detached: true, stdio: 'ignore' });
  spawned.push(witness);
  ownPids.add(witness.pid!);
  ownGroups.add(witness.pid!);
  return witness.pid!;
}

/** Wait for the stand-in consolidation to start; returns its pid and its child's. */
async function standInPids(mark: string, log: () => string): Promise<[number, number]> {
  const reached = await waitFor(() => existsSync(mark), 30_000);
  expect(reached, `consolidation never started:\n${log()}`).toBe(true);
  const [consolidation, child] = readFileSync(mark, 'utf8').trim().split(' ').map(Number);
  ownPids.add(consolidation);
  ownPids.add(child);
  expect(isAlive(consolidation) && isAlive(child)).toBe(true);
  return [consolidation, child];
}

const exitOf = (child: ChildProcess, ms: number): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null> =>
  new Promise((res) => {
    if (child.exitCode !== null || child.signalCode) return res({ code: child.exitCode, signal: child.signalCode });
    const t = setTimeout(() => res(null), ms);
    child.once('exit', (code, signal) => { clearTimeout(t); res({ code, signal }); });
  });

describe.skipIf(process.platform === 'win32')('record_decision: the consolidation leaves the host process its own way out', () => {
  it('openlore serve: on SIGTERM the daemon finishes its teardown (serve.json removed, exit code 0)', async () => {
    const { proj, mark, binDir } = standInProject('ol-serve-consolidate-');
    const witness = spawnWitness();
    const token = randomUUID();
    const daemon = spawn(process.execPath, ['--import', TSX_LOADER, CLI, 'serve', '--preset', 'all', '-d', proj, '--port', '0', '--token', token, '--idle-timeout', '0'],
      { cwd: proj, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: binDir + delimiter + (process.env.PATH ?? ''), OPENLORE_TELEMETRY: '0' } });
    spawned.push(daemon);
    ownPids.add(daemon.pid!);
    let log = '';
    daemon.stdout!.on('data', (c: Buffer) => { log += c.toString(); });
    daemon.stderr!.on('data', (c: Buffer) => { log += c.toString(); });
    // The daemon installs its own SIGTERM handler right after the watcher starts.
    const ready = await waitFor(() => /\[serve\] (watching|watcher failed)/.test(log), 30_000);
    expect(ready, `daemon did not start:\n${log}`).toBe(true);
    const servePath = join(proj, '.openlore', 'serve.json');
    const { port } = JSON.parse(readFileSync(servePath, 'utf8')) as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/tool/record_decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openlore-token': token, connection: 'close' },
      body: JSON.stringify({ args: { directory: proj, title: 'Store sessions in Redis', rationale: 'The session API contract needs shared state across instances.' } }),
    });
    const body = await res.text();
    expect(res.status, body).toBe(200);
    const [consolidation, child] = await standInPids(mark, () => log);

    process.kill(daemon.pid!, 'SIGTERM');
    const exit = await exitOf(daemon, 10_000);
    expect(exit, `daemon still running:\n${log}`).not.toBeNull();
    expect(exit, `daemon did not finish its teardown:\n${log}`).toEqual({ code: 0, signal: null });
    expect(existsSync(servePath), 'serve.json left behind').toBe(false);
    await waitFor(() => !isAlive(consolidation) && !isAlive(child), 3000);
    expect([consolidation, child].filter(isAlive), 'consolidation or its child outlived the daemon').toEqual([]);
    expect(isAlive(witness), 'witness outside the tree was hit').toBe(true);
  }, 90_000);

  it('stdio without --exit-on-stdin-close: the server exits once the client closes stdin, as before, and takes the consolidation along', async () => {
    const { proj, mark, binDir } = standInProject('ol-stdio-consolidate-');
    const witness = spawnWitness();
    // Under --root the watcher stays off, so nothing but stdin keeps the server up.
    const server = spawn(process.execPath, ['--import', TSX_LOADER, CLI, 'mcp', '--root', proj, '--write-root', proj],
      { cwd: proj, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PATH: binDir + delimiter + (process.env.PATH ?? ''), OPENLORE_TELEMETRY: '0' } });
    spawned.push(server);
    ownPids.add(server.pid!);
    let log = '';
    server.stderr!.on('data', (c: Buffer) => { log += c.toString(); });
    const replies = new Map<number, unknown>();
    let out = '';
    server.stdout!.on('data', (c: Buffer) => {
      out += c.toString();
      let nl: number;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl); out = out.slice(nl + 1);
        try { const m = JSON.parse(line) as { id?: number }; if (typeof m.id === 'number') replies.set(m.id, m); } catch { /* not a frame */ }
      }
    });
    const send = (msg: object): void => { server.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); };
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'consolidation-lifetime-test', version: '1.0.0' } } });
    expect(await waitFor(() => replies.has(1), 30_000), `no initialize reply:\n${log}`).toBe(true);
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/call', params: { name: 'record_decision',
      arguments: { directory: proj, title: 'Store sessions in Redis', rationale: 'The session API contract needs shared state across instances.' } } });
    expect(await waitFor(() => replies.has(2), 30_000), `no record_decision reply:\n${log}`).toBe(true);
    const reply = replies.get(2) as { result?: { isError?: boolean; content?: unknown } };
    expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
    const [consolidation, child] = await standInPids(mark, () => log);

    server.stdin!.end();
    const exit = await exitOf(server, 5000);
    expect(exit, `server still running after stdin closed:\n${log}`).not.toBeNull();
    await waitFor(() => !isAlive(consolidation) && !isAlive(child), 3000);
    expect([consolidation, child].filter(isAlive), 'consolidation or its child outlived the server').toEqual([]);
    expect(isAlive(witness), 'witness outside the tree was hit').toBe(true);
  }, 90_000);
});

describe.skipIf(process.platform === 'win32')('record_decision: consolidation does not outlive the MCP server', () => {
  it('close(): SIGTERM to the server pid, SIGKILL only after the grace', async () => {
    const s = await stage();
    process.kill(s.server, 'SIGTERM');
    const exitedInGrace = await waitFor(() => !isAlive(s.server), GRACE_MS);
    if (!exitedInGrace) process.kill(s.server, 'SIGKILL');
    await expectReaped(s, { siblingSurvives: true });
    // The server reaped its consolidation itself, not the escalation.
    expect(exitedInGrace, 'server needed SIGKILL').toBe(true);
  }, 90_000);

  it('killTree: SIGTERM to the run group, SIGKILL to the group only if its root outlives the grace', async () => {
    const s = await stage();
    const root = s.runRoot;
    process.kill(-root.pid!, 'SIGTERM');
    const rootExited = await new Promise<boolean>((res) => {
      if (root.exitCode !== null || root.signalCode) return res(true);
      const t = setTimeout(() => res(false), GRACE_MS);
      root.once('exit', () => { clearTimeout(t); res(true); });
    });
    if (!rootExited) process.kill(-root.pid!, 'SIGKILL');
    await expectReaped(s, { siblingSurvives: false });
    expect(rootExited, 'run group needed SIGKILL').toBe(true);
  }, 90_000);

  it('killSubtree: SIGTERM to every pid of the server tree, SIGKILL only if the server outlives the grace', async () => {
    const s = await stage();
    const tree = [...descendantPids(s.server), s.server];
    for (const p of tree) { try { process.kill(p, 'SIGTERM'); } catch { /* gone */ } }
    await sleep(GRACE_MS);
    const exitedInGrace = !isAlive(s.server);
    if (!exitedInGrace) for (const p of tree) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    await expectReaped(s, { siblingSurvives: true });
    expect(exitedInGrace, 'server tree needed SIGKILL').toBe(true);
  }, 90_000);
});
