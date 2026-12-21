/**
 * Exercise the built stdio server with a real index. The fork always sets a root
 * allowlist, so only an operator's explicit --watch may start indexing edits.
 * An allowed orient call must succeed in every case. After the edit we observe
 * the persisted signatures without another request to the server.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, writeFile, readFile, stat, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FileSignatureMap } from '../../core/analyzer/signature-extractor.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../');
const MCP_BIN = join(REPO_ROOT, 'dist/cli/index.js');

/** Give an inadvertently started watcher time to arm in the negative controls. */
const WATCHER_WARMUP_MS = 1_500;
/** How long a POSITIVE assertion waits for the edit to reach the artifact. */
const INDEXED_BUDGET_MS = 30_000;
/** How long a NEGATIVE assertion gives the server to prove it is NOT watching. */
const QUIET_WINDOW_MS = 6_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Fixture { rootPath: string; contextPath: string; srcFile: string }

/**
 * A one-file repository with a REAL index — `init` then `analyze --no-embed`, ~3s.
 *
 * A hand-seeded llm-context.json is not enough, and the failure is silent enough to be
 * worth recording. With only that file present the watcher arms, sees no matching graph
 * store, and correctly refuses the edit:
 *
 *   [mcp-watcher] graph index not ready (schema-mismatch) — scheduling a background
 *   rebuild. Skipping incremental update to avoid a partial graph.
 *
 * A test built on that fixture fails while reporting nothing about `--watch`, which
 * is exactly the sort of false signal this file exists to prevent.
 *
 * A real index also keeps the cold-start bootstrap out of the picture: with one present it
 * returns early instead of rebuilding this same artifact from a child process, which would
 * let the test pass on the bootstrap's output while the watcher did nothing.
 * OPENLORE_NO_AUTO_ANALYZE closes that path too — belt and braces, because the two are easy
 * to confuse and only one of them is under test.
 */
async function makeFixture(): Promise<Fixture> {
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), 'ol-watch-auto-')));
  roots.push(rootPath);
  const srcFile = join(rootPath, 'service.ts');
  await writeFile(srcFile, 'export function watchAutoBefore(): number { return 1; }\n', 'utf-8');

  const run = (args: string[]): void => {
    execFileSync('node', [MCP_BIN, ...args], { cwd: rootPath, stdio: 'ignore', windowsHide: true });
  };
  run(['init']);
  run(['analyze', '--no-embed']);

  const contextPath = join(rootPath, '.openlore', 'analysis', 'llm-context.json');
  return { rootPath, contextPath, srcFile };
}

async function serviceSymbols(contextPath: string): Promise<string[]> {
  const { signatures } = JSON.parse(await readFile(contextPath, 'utf-8')) as { signatures: FileSignatureMap[] };
  return signatures.filter(file => file.path === 'service.ts').flatMap(file => file.entries.map(entry => entry.name));
}

/**
 * Poll the artifact for `needle`, reading only when its mtime has moved.
 *
 * Deliberately NOT a `readFile` loop. The watcher publishes this file by temp+rename,
 * and on Windows any open handle on the destination blocks that rename whatever share
 * mode the reader asked for (issue #457) - a tight read loop makes the test the cause
 * of the failure it then reports.
 */
async function indexed(contextPath: string, needle: string, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  let lastMtimeMs = -1;
  let cached: string[] = [];
  for (;;) {
    try {
      const { mtimeMs } = await stat(contextPath);
      if (mtimeMs !== lastMtimeMs) {
        cached = await serviceSymbols(contextPath);
        lastMtimeMs = mtimeMs;
      }
      if (cached.includes(needle)) return true;
    } catch { /* mid-rename: the next pass sees it */ }
    if (Date.now() >= deadline) return false;
    await wait(100);
  }
}

const clients: Array<{ client: Client; transport: StdioClientTransport }> = [];
const roots: string[] = [];

/** Start the real built server over stdio, exactly as an agent host does. */
async function startServer(rootPath: string, extraArgs: string[]) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [MCP_BIN, 'mcp', '--preset', 'navigation', '--watch-no-embed', '--watch-debounce', '100', ...extraArgs],
    cwd: rootPath,
    stderr: 'pipe',
    // Isolate the mechanism under test from the cold-start bootstrap, which writes
    // the same artifact from a child process.
    env: { ...process.env, OPENLORE_NO_AUTO_ANALYZE: '1' } as Record<string, string>,
  });
  const client = new Client({ name: 'watch-auto-e2e', version: '1.0.0' });
  let stderr = '';
  transport.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
  clients.push({ client, transport });
  await client.connect(transport);
  const result = await client.callTool({
    name: 'orient', arguments: { directory: rootPath, task: 'change watchAutoBefore' },
  });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return { transport, log: () => stderr };
}

afterEach(async () => {
  for (const { client } of clients.splice(0)) await client.close().catch(() => {});
  // The server owns a SQLite handle on call-graph.db inside the fixture, and its teardown
  // runs after stdin closes rather than before close() resolves. Removing the tree straight
  // away races that and throws EBUSY on the -shm file. Retry briefly, then let it go: a
  // leftover temp directory is the OS's problem, a failed afterEach would be ours.
  for (const root of roots.splice(0)) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await rm(root, { recursive: true, force: true }); break; } catch { await wait(300); }
    }
  }
});

describe.skipIf(!existsSync(MCP_BIN))('MCP file watching under the root allowlist', () => {
  it('indexes a later edit under --watch with no further tool call', async () => {
    const { rootPath, contextPath, srcFile } = await makeFixture();
    const { log } = await startServer(rootPath, ['--watch', rootPath]);
    await expect.poll(log, { timeout: INDEXED_BUDGET_MS }).toContain('[mcp-watcher] watching');
    expect(await serviceSymbols(contextPath)).toEqual(['watchAutoBefore']);

    await writeFile(srcFile, 'export function watchAutoAfter(): string { return "x"; }\n', 'utf-8');
    expect(await indexed(contextPath, 'watchAutoAfter', INDEXED_BUDGET_MS), log()).toBe(true);
    expect(await serviceSymbols(contextPath)).toEqual(['watchAutoAfter']);
  }, 90_000);

  it.each([
    { mode: 'by default', args: [] },
    { mode: 'with --no-watch-auto', args: ['--no-watch-auto'] },
  ])('leaves the index unchanged after an allowed call $mode', async ({ args }) => {
    const { rootPath, contextPath, srcFile } = await makeFixture();
    const { transport, log } = await startServer(rootPath, args);
    await wait(WATCHER_WARMUP_MS);
    expect(await serviceSymbols(contextPath)).toEqual(['watchAutoBefore']);

    await writeFile(srcFile, 'export function watchAutoNever(): string { return "x"; }\n', 'utf-8');
    expect(await indexed(contextPath, 'watchAutoNever', QUIET_WINDOW_MS), log()).toBe(false);
    expect(transport.pid, log()).not.toBeNull();
    expect(log()).not.toContain('[mcp-watcher] watching');
    expect(await serviceSymbols(contextPath)).toEqual(['watchAutoBefore']);
  }, 90_000);
});
