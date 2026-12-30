/**
 * D2 (PDLC-2785): `openlore reindex` on a semantic index it cannot update
 * incrementally (ru18: no publication generation) exits non-zero with the
 * recovery command, leaves the index as it was and does not advance its marker
 * — Maestro then runs the full `analyze --embed --force`. Graph and signatures
 * of the delta are still applied. Control: an index with a generation of the
 * same model is updated semantically and the command exits 0.
 *
 * Real git repo, real EdgeStore and vector store, a real EmbeddingService from
 * the environment against a stubbed `/embeddings` endpoint.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EdgeStore } from '../../core/services/edge-store.js';
import { computePortableFingerprint } from '../../core/services/mcp-handlers/utils.js';
import { McpWatcher } from '../../core/services/mcp-watcher.js';
import { VectorIndex, _resetVectorIndexCachesForTesting } from '../../core/analyzer/vector-index.js';
import { readIndexReceipt } from '../../core/analyzer/analysis-indexes.js';
import { SpecVectorIndex } from '../../core/analyzer/spec-vector-index.js';
import { embeddingIndexKey, hasLancedb, openStoredVectorIndex } from '../../core/analyzer/vector-store.js';
import { CallGraphBuilder, type FunctionNode } from '../../core/analyzer/call-graph.js';
import { detectLanguage, extractSignatures } from '../../core/analyzer/signature-extractor.js';
import { TextLineIndex } from '../../core/analyzer/text-line-index.js';
import { EmbeddingService } from '../../core/analyzer/embedding-service.js';
import { reindexCommand } from './reindex.js';
import { analyzeCommand, runAnalysis } from './analyze.js';

const DIM = 4;
const vector = (text: string) => [text.length % 5 + 1, 1, 2, 3];
function compatibleEmbedder(model = 'embed-model'): EmbeddingService {
  const embedder = new EmbeddingService({ model, baseUrl: 'http://embed.test/v1' });
  vi.spyOn(embedder, 'embedIndexTexts').mockImplementation(async texts =>
    texts.map(text => [{ start: 0, end: text.length, vector: vector(text) }]));
  return embedder;
}
/** Dimension the stubbed `/embeddings` provider answers with. */
let providerDim = DIM;

let root: string;
let analysisDir: string;
const vectorDir = () => join(analysisDir, 'vector-index');
const git = (args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf-8' }).trim();

async function seedAnalysis(): Promise<string> {
  await writeFile(join(root, 'a.ts'), 'export function foo() { return 1; }\n', 'utf-8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  await writeFile(join(analysisDir, 'llm-context.json'), JSON.stringify({
    signatures: [{ path: 'a.ts', language: 'TypeScript', entries: [{ kind: 'function', name: 'foo', signature: 'export function foo()' }] }],
    callGraph: null,
  }), 'utf-8');
  EdgeStore.open(EdgeStore.dbPath(analysisDir)).close();
  return git(['rev-parse', 'HEAD']);
}

async function commitChange(): Promise<void> {
  await writeFile(join(root, 'a.ts'), 'export function foo() { return 1; }\nexport function baz() { return foo(); }\n', 'utf-8');
  git(['add', 'a.ts']);
  git(['commit', '-m', 'add baz']);
}

async function folder(): Promise<Record<string, string>> {
  const state: Record<string, string> = {};
  for (const name of (await readdir(vectorDir())).sort()) {
    state[name] = name.endsWith('.json') ? await readFile(join(vectorDir(), name), 'utf8') : 'dir';
  }
  return state;
}

async function runReindex(args: string[]): Promise<{ exitCode: number; stderr: string }> {
  const prevCwd = process.cwd();
  const prevExit = process.exitCode;
  const err: string[] = [];
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array): boolean => { err.push(String(c)); return true; });
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((): boolean => true);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
  try {
    process.chdir(root);
    process.exitCode = 0;
    await reindexCommand.parseAsync(args, { from: 'user' });
    return { exitCode: Number(process.exitCode ?? 0), stderr: err.join('') };
  } finally {
    errSpy.mockRestore(); outSpy.mockRestore(); logSpy.mockRestore(); errorSpy.mockRestore();
    process.chdir(prevCwd);
    process.exitCode = prevExit;
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ol-reindex-vec-'));
  analysisDir = join(root, '.openlore', 'analysis');
  await mkdir(vectorDir(), { recursive: true });
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  vi.stubEnv('QDRANT_URL', undefined);
  vi.stubEnv('OPENLORE_PINNED_INDEX', undefined);
  vi.stubEnv('EMBEDDER_URL', undefined);
  vi.stubEnv('EMBED_BASE_URL', 'http://embed.test/v1');
  vi.stubEnv('EMBED_MODEL', 'embed-model');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (String(url) !== 'http://embed.test/v1/embeddings') throw new TypeError('fetch failed');
    const { input } = JSON.parse(String(init.body)) as { input: string[] };
    return new Response(JSON.stringify({ data: input.map((text, index) => ({ index, embedding: vector(text).slice(0, providerDim) })) }));
  }));
  providerDim = DIM;
  reindexCommand.setOptionValue('embed', true);
  reindexCommand.setOptionValue('json', false);
  _resetVectorIndexCachesForTesting();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetVectorIndexCachesForTesting();
  await rm(root, { recursive: true, force: true });
});

describe('ordinary analysis recovery', () => {
  const spec = '## Requirements\n### Requirement: Ledger\nThe ledger SHALL support archival.\n';
  const specPath = () => join(root, 'restored-openspec', 'specs', 'ledger', 'spec.md');
  const configPath = () => join(root, '.openlore', 'config.json');

  async function prepare() {
    await seedAnalysis();
    await writeFile(join(root, '.gitignore'), '.openlore/\n');
    await writeFile(configPath(), JSON.stringify({
      version: '1.0.0', projectType: 'nodejs', openspecPath: './restored-openspec',
      analysis: { maxFiles: 100000, includePatterns: [], excludePatterns: [] },
      generation: { provider: 'openai', model: 'unused', domains: 'auto' },
      createdAt: '2026-12-30T00:00:00Z', lastRun: null,
    }));
    git(['add', '.gitignore']);
    git(['commit', '-qm', 'ignore analysis artifacts']);
  }

  async function analyze() {
    const cwd = process.cwd();
    const previousExit = process.exitCode;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      process.chdir(root);
      process.exitCode = 0;
      await analyzeCommand.parseAsync(['--embed'], { from: 'user' });
      expect(Number(process.exitCode)).toBe(0);
    } finally {
      process.chdir(cwd);
      log.mockRestore();
      process.exitCode = previousExit;
    }
  }

  it('recovers a populated zero-vector index without a lag marker at the same HEAD', async () => {
    await prepare();
    const base = git(['rev-parse', 'HEAD']);
    const providerFailure = vi.spyOn(EmbeddingService.prototype, 'embedIndexTexts')
      .mockRejectedValueOnce(new Error('Inconsistent function embedding dimensions.'));
    try { await analyze(); } finally { providerFailure.mockRestore(); }
    const previous = await openStoredVectorIndex(vectorDir(), 'functions');
    expect(previous.identity.dim).toBe(0);
    expect(await previous.backend.loadAll()).toHaveLength(1);
    expect(existsSync(join(analysisDir, 'vector-index-behind.json'))).toBe(false);
    expect((await readIndexReceipt(analysisDir))?.degraded).toEqual([
      expect.objectContaining({ index: 'function', reason: expect.stringContaining('Inconsistent function embedding dimensions.') }),
    ]);
    expect((await runReindex(['--since', base, '--no-embed'])).exitCode).toBe(0);
    reindexCommand.setOptionValue('embed', true);
    const config = await readFile(configPath(), 'utf8');
    await writeFile(configPath(), JSON.stringify({ ...JSON.parse(config), embedding: { provider: 'none' } }));
    expect((await runReindex(['--since', base])).exitCode).toBe(0);
    await writeFile(configPath(), config);
    const retry = await runReindex(['--since', base]);
    expect(retry.exitCode).toBe(1);
    expect(retry.stderr).toContain('Rebuild it with `openlore analyze`.');
    await analyze();
    expect((await openStoredVectorIndex(vectorDir(), 'functions')).identity.dim).toBe(DIM);
    expect((await readIndexReceipt(analysisDir))?.degraded).toEqual([]);
    expect(git(['rev-parse', 'HEAD'])).toBe(base);
  });

  it('keeps keyword search without warning after the last indexable symbol disappears', async () => {
    await prepare();
    await analyze();
    expect((await openStoredVectorIndex(vectorDir(), 'functions')).identity.dim).toBe(DIM);
    git(['rm', 'a.ts']);
    await writeFile(join(root, 'setup.py'), '# onlysetupmarker\nprint("setup")\n');
    git(['add', 'setup.py']);
    git(['commit', '-qm', 'retain setup only']);
    const request = vi.mocked(fetch);
    request.mockClear();
    await analyze();
    const contents = await openStoredVectorIndex(vectorDir(), 'functions');
    expect(contents.identity.dim).toBe(0);
    expect(await contents.backend.loadAll()).toHaveLength(0);
    expect((await readIndexReceipt(analysisDir))?.degraded).toEqual([]);
    expect((await TextLineIndex.searchText(analysisDir, 'onlysetupmarker'))[0].filePath).toBe('setup.py');
    expect((await runReindex(['--since', 'HEAD'])).exitCode).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('recovers documents after the configured authoritative corpus returns', async () => {
    await prepare();
    const docs = join(root, 'restored-openspec', 'specs');
    const domain = join(docs, 'ledger');
    await mkdir(domain, { recursive: true });
    await writeFile(specPath(), spec.replace('archival', 'retrieval'));
    git(['add', 'restored-openspec']);
    git(['commit', '-qm', 'add authoritative specifications']);
    await analyze();
    expect((await readIndexReceipt(analysisDir))?.degraded).toEqual([]);
    await writeFile(specPath(), spec);
    const originalFetch = fetch;
    const provider = vi.fn<typeof fetch>().mockImplementation(originalFetch)
      .mockImplementationOnce(async () => Response.json({ error: 'Credential refused' }, { status: 401 }));
    vi.stubGlobal('fetch', provider);
    expect(await SpecVectorIndex.build(analysisDir, docs, EmbeddingService.fromEnv())).toMatchObject({
      embeddingFailure: expect.stringContaining('401'),
    });
    const keyword = await openStoredVectorIndex(vectorDir(), 'specs');
    expect(keyword.kind).toBe(hasLancedb() ? 'lance' : 'file');
    expect(keyword.identity).toMatchObject({ dim: 0, model: null });
    expect((await SpecVectorIndex.search(analysisDir, 'archival', null))[0]?.record.text).toContain('archival');
    expect(SpecVectorIndex.embeddingsPending(analysisDir)).toBe(true);
    await rm(docs, { recursive: true });
    await SpecVectorIndex.clearPendingEmbeddingsIfMissing(analysisDir, docs);
    expect(JSON.parse(await readFile(join(analysisDir, 'spec-index-meta.json'), 'utf8')).embeddingsPending).toBe('corpus-absent');

    await mkdir(domain, { recursive: true });
    await writeFile(specPath(), spec);
    const base = git(['rev-parse', 'HEAD']);
    const retry = await runReindex(['--since', base]);
    expect(retry.exitCode).toBe(1);
    expect(retry.stderr).toContain('Rebuild it with `openlore analyze`.');
    provider.mockClear();
    await analyze();
    expect((await openStoredVectorIndex(vectorDir(), 'specs')).identity.dim).toBe(DIM);
    expect(SpecVectorIndex.embeddingsPending(analysisDir)).toBe(false);
    expect(provider).toHaveBeenCalledTimes(1);
    const semantic = await SpecVectorIndex.searchWithFreshness(analysisDir, 'archival', EmbeddingService.fromEnv());
    expect(semantic.retrievalMode).toBe('semantic');
    expect(semantic.results[0]?.record.text).toContain('archival');
    expect((await runReindex(['--since', base])).exitCode).toBe(0);
    expect(git(['rev-parse', 'HEAD'])).toBe(base);
  });
});

it.each(['functions', 'specs'] as const)('requests a full semantic refresh with no source changes after an embedding outage in %s', async (failedTable) => {
  await seedAnalysis();
  await writeFile(join(root, '.gitignore'), '.openlore/\n');
  await writeFile(join(root, '.openlore', 'config.json'), JSON.stringify({
    version: '1.0.0', projectType: 'nodejs', openspecPath: './openspec',
    analysis: { maxFiles: 100000, includePatterns: [], excludePatterns: [] },
    generation: { provider: 'openai', model: 'unused', domains: 'auto' },
    createdAt: '2026-12-30T00:00:00Z', lastRun: null,
  }));
  const specs = join(root, 'openspec', 'specs', 'ledger');
  await mkdir(specs, { recursive: true });
  await writeFile(join(specs, 'spec.md'), '## Requirements\n### Requirement: Original ledger\nThe ledger SHALL support oldfield.\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'index inputs']);
  const originalFetch = fetch;
  const previousCwd = process.cwd();
  process.chdir(root);
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  const previousExit = process.exitCode;
  try {
    process.exitCode = 0;
    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });
    expect((await openStoredVectorIndex(vectorDir(), 'functions')).identity.dim).toBe(DIM);
    await writeFile(join(root, 'a.ts'), 'export function revisedLedger() { return "freshline"; }\n');
    await writeFile(join(specs, 'spec.md'), '## Requirements\n### Requirement: Revised ledger\nThe ledger SHALL support newfield.\n');
    git(['add', 'a.ts', 'openspec']);
    git(['commit', '-qm', 'revised inputs']);
    const base = git(['rev-parse', 'HEAD']);
    const request = vi.fn<typeof fetch>()
      .mockImplementation(originalFetch)
      .mockImplementationOnce(failedTable === 'functions'
        ? async () => Response.json({ error: 'Engine is warming up' }, { status: 500 })
        : originalFetch);
    if (failedTable === 'specs') request.mockImplementationOnce(async () => Response.json({ error: 'Engine is warming up' }, { status: 500 }));
    vi.stubGlobal('fetch', request);
    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });
    expect(Number(process.exitCode)).toBe(0);
    expect((await openStoredVectorIndex(vectorDir(), failedTable)).identity.dim).toBe(0);
    vi.stubGlobal('fetch', originalFetch);
    const retry = await runReindex(['--since', base]);
    expect(retry.exitCode).toBe(1);
    expect(retry.stderr).toMatch(/openlore analyze --embed --force/);
    expect((await openStoredVectorIndex(vectorDir(), failedTable === 'functions' ? 'specs' : 'functions')).identity.dim).toBe(DIM);
    expect((await TextLineIndex.searchText(analysisDir, 'freshline'))[0].filePath).toBe('a.ts');
    expect((await SpecVectorIndex.search(analysisDir, 'newfield', null))[0].record.title).toContain('Revised ledger');
    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });
    expect((await openStoredVectorIndex(vectorDir(), failedTable)).identity.dim).toBe(DIM);
    expect((await runReindex(['--since', base])).exitCode).toBe(0);
  } finally {
    process.exitCode = previousExit;
    logs.mockRestore();
    process.chdir(previousCwd);
  }
});

it.each(['missing directory', 'empty directory'])('clears document recovery when the spec corpus is gone (%s)', async (shape) => {
  await seedAnalysis();
  await writeFile(join(root, '.gitignore'), '.openlore/\n');
  await writeFile(join(root, '.openlore', 'config.json'), JSON.stringify({
    version: '1.0.0', projectType: 'nodejs', openspecPath: './openspec',
    analysis: { maxFiles: 100000, includePatterns: [], excludePatterns: [] },
    generation: { provider: 'openai', model: 'unused', domains: 'auto' },
    createdAt: '2026-12-30T00:00:00Z', lastRun: null,
  }));
  const docs = join(root, 'openspec', 'specs');
  const domain = join(docs, 'ledger');
  const spec = join(domain, 'spec.md');
  await mkdir(domain, { recursive: true });
  await writeFile(spec, '## Requirements\n### Requirement: Ledger\nThe ledger SHALL support archival.\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'index inputs']);
  const originalFetch = fetch;
  const request = vi.fn<typeof fetch>().mockImplementation(originalFetch)
    .mockImplementationOnce(originalFetch)
    .mockImplementationOnce(async () => Response.json({ error: 'Engine is warming up' }, { status: 500 }));
  const previousCwd = process.cwd();
  process.chdir(root);
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    vi.stubGlobal('fetch', request);
    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });
    expect(SpecVectorIndex.embeddingsPending(analysisDir)).toBe(true);
    const descriptor = join(vectorDir(), 'specs.index.json');
    const saved = await readFile(descriptor, 'utf8');
    git(['rm', 'openspec/specs/ledger/spec.md']);
    git(['commit', '-qm', 'remove specs']);
    if (shape === 'empty directory') await mkdir(docs, { recursive: true });
    const base = git(['rev-parse', 'HEAD']);
    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });
    expect(SpecVectorIndex.embeddingsPending(analysisDir)).toBe(false);
    expect(await readFile(descriptor, 'utf8')).toBe(saved);
    expect((await runReindex(['--since', base])).exitCode).toBe(0);
  } finally {
    logs.mockRestore();
    process.chdir(previousCwd);
  }
});

it('records the provider error when the watcher rebuilds the full function table', async () => {
  await seedAnalysis();
  const base = git(['rev-parse', 'HEAD']);
  await runAnalysis(root, analysisDir, { maxFiles: 1_000, include: [], exclude: [] });
  const embedder = new EmbeddingService({ baseUrl: 'http://embed.test/v1', model: 'embed-model' });
  const previous = { id: 'a.ts::previous', name: 'previous', filePath: 'a.ts', language: 'TypeScript',
    isAsync: false, signature: 'export function previous()', fanIn: 0, fanOut: 0 } as FunctionNode;
  // The graph describes foo, but the older table has no reusable vector for it.
  await VectorIndex.build(analysisDir, [previous], [], new Set(), new Set(), embedder);
  await writeFile(join(analysisDir, 'reindex-pending.json'), JSON.stringify({
    baseRef: base, dirty: [], searchRebuildRequired: true,
  }));
  const fail = vi.fn(async () => Response.json({ error: 'Engine is warming up' }, { status: 500 }));
  vi.stubGlobal('fetch', fail);
  const result = await runReindex(['--since', base]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toMatch(/500.*warming up/);
  expect((await readIndexReceipt(analysisDir))?.embedFailure?.reason).toContain('500');
  expect(fail).toHaveBeenCalledTimes(1);
});

describe('D2: reindex on an index it cannot update semantically', () => {
  it('ru18 semantic index: exit 1 with the recovery command, index and marker untouched, signatures applied', async () => {
    const base = await seedAnalysis();
    await writeFile(join(vectorDir(), 'functions.records.json'), JSON.stringify({
      id: 'a.ts::foo', name: 'foo', filePath: 'a.ts', className: '', language: 'TypeScript', signature: 'export function foo()',
      docstring: '', fanIn: 0, fanOut: 0, isHub: false, isEntryPoint: false, text: 'foo', vector: [1, 0, 0, 0],
    }) + '\n');
    await writeFile(join(analysisDir, 'vector-index-meta.json'), JSON.stringify({ hasEmbeddings: true, dim: DIM, model: 'embed-model', builtAt: 'x', schemaVersion: 1 }));
    await commitChange();
    const before = await folder();

    const { exitCode, stderr } = await runReindex(['--since', base]);

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/openlore analyze --embed --force/);
    expect(stderr).toContain('[mcp-watcher] vector update refused:');
    expect(await folder()).toEqual(before);
    expect((await openStoredVectorIndex(vectorDir(), 'functions')).identity).toMatchObject({ generation: null, dim: DIM });
    expect(existsSync(join(analysisDir, 'reindex-state.json'))).toBe(false);
    const context = JSON.parse(await readFile(join(analysisDir, 'llm-context.json'), 'utf8'));
    expect(context.signatures.find((s: { path: string }) => s.path === 'a.ts').entries.map((e: { name: string }) => e.name))
      .toEqual(expect.arrayContaining(['foo', 'baz']));
  });

  it('control: an index with a generation of the same model stays semantic and the command exits 0', async () => {
    const base = await seedAnalysis();
    const foo = {
      id: 'a.ts::foo', name: 'foo', filePath: 'a.ts', language: 'TypeScript', isAsync: false,
      signature: 'export function foo()', docstring: '', fanIn: 0, fanOut: 0, startIndex: 0, endIndex: 0,
    } as FunctionNode;
    await VectorIndex.build(analysisDir, [foo], [], new Set(), new Set(), compatibleEmbedder());
    await commitChange();

    const { exitCode } = await runReindex(['--since', base]);

    expect(exitCode).toBe(0);
    const stored = await openStoredVectorIndex(vectorDir(), 'functions');
    expect(stored.identity).toMatchObject({
      dim: DIM, model: 'embed-model', embeddingKey: embeddingIndexKey(EmbeddingService.fromEnv()),
    });
    const rows = await stored.backend.loadAll();
    expect(rows.map(row => row.id)).toEqual(expect.arrayContaining(['a.ts::foo', 'a.ts::baz']));
    expect(rows.every(row => (row.vector as number[]).length === DIM)).toBe(true);
    expect(existsSync(join(analysisDir, 'reindex-state.json'))).toBe(true);
  });
});

describe('D2: reindex refuses up front when the semantic index cannot be kept current', () => {
  const RECOVERY = /openlore analyze --embed --force/;
  const marker = () => existsSync(join(analysisDir, 'reindex-state.json'));

  async function ru18Index(): Promise<void> {
    await writeFile(join(vectorDir(), 'functions.records.json'), JSON.stringify({
      id: 'a.ts::foo', name: 'foo', filePath: 'a.ts', className: '', language: 'TypeScript', signature: 'export function foo()',
      docstring: '', fanIn: 0, fanOut: 0, isHub: false, isEntryPoint: false, text: 'foo', vector: [1, 0, 0, 0],
    }) + '\n');
    await writeFile(join(analysisDir, 'vector-index-meta.json'), JSON.stringify({ hasEmbeddings: true, dim: DIM, model: 'embed-model', builtAt: 'x', schemaVersion: 1 }));
  }

  async function generationIndex(modelName: string): Promise<void> {
    const foo = {
      id: 'a.ts::foo', name: 'foo', filePath: 'a.ts', language: 'TypeScript', isAsync: false,
      signature: 'export function foo()', docstring: '', fanIn: 0, fanOut: 0, startIndex: 0, endIndex: 0,
    } as FunctionNode;
    await VectorIndex.build(analysisDir, [foo], [], new Set(), new Set(), compatibleEmbedder(modelName));
  }

  it('ru18 semantic index, empty delta: exit 1 with the recovery command, marker and index untouched', async () => {
    const base = await seedAnalysis();
    await ru18Index();
    const before = await folder();

    const { exitCode, stderr } = await runReindex(['--since', base]);

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(RECOVERY);
    expect(marker()).toBe(false);
    expect(await folder()).toEqual(before);
  });

  it('ru18 semantic index: a repeated reindex after the refusal still fails', async () => {
    const base = await seedAnalysis();
    await ru18Index();
    await commitChange();

    expect((await runReindex(['--since', base])).exitCode).not.toBe(0);
    const again = await runReindex(['--since', base]);

    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toMatch(RECOVERY);
    expect(marker()).toBe(false);
  });

  it('index with a generation, a different configured model, empty delta: exit 1', async () => {
    const base = await seedAnalysis();
    await generationIndex('model-a');
    vi.stubEnv('EMBED_MODEL', 'model-b');

    const { exitCode, stderr } = await runReindex(['--since', base]);

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(RECOVERY);
    expect(marker()).toBe(false);
  });

  it('index with a generation and vectors, no embedder configured, empty delta: exit 1', async () => {
    const base = await seedAnalysis();
    await generationIndex('embed-model');
    vi.stubEnv('EMBED_BASE_URL', undefined);
    vi.stubEnv('EMBED_MODEL', undefined);

    const { exitCode, stderr } = await runReindex(['--since', base]);

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(RECOVERY);
    expect(marker()).toBe(false);
  });

  it('control: an index with a generation of the same model, empty delta: exit 0 and the marker advances', async () => {
    const base = await seedAnalysis();
    await generationIndex('embed-model');
    const before = (await openStoredVectorIndex(vectorDir(), 'functions')).identity;

    const { exitCode } = await runReindex(['--since', base]);

    expect(exitCode).toBe(0);
    expect(marker()).toBe(true);
    expect((await openStoredVectorIndex(vectorDir(), 'functions')).identity).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('D2: every reindex fails until the vector index has caught up with the graph', () => {
  const RECOVERY = /openlore analyze --embed --force/;
  const marker = () => existsSync(join(analysisDir, 'reindex-state.json'));
  const fooNode = {
    id: 'a.ts::foo', name: 'foo', filePath: 'a.ts', language: 'TypeScript', isAsync: false,
    signature: 'export function foo()', docstring: '', fanIn: 0, fanOut: 0, startIndex: 0, endIndex: 0,
  } as FunctionNode;
  const svc = () => ({ modelName: 'embed-model', embed: vi.fn(async (texts: string[]) => texts.map(vector)) }) as unknown as EmbeddingService;

  it('another vector dimension: the repeated reindex still fails although the graph already has the files', async () => {
    const base = await seedAnalysis();
    await VectorIndex.build(analysisDir, [fooNode], [], new Set(), new Set(), svc());
    await commitChange();
    providerDim = 3;

    expect((await runReindex(['--since', base])).exitCode).not.toBe(0);
    const again = await runReindex(['--since', base]);

    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toMatch(RECOVERY);
    expect(marker()).toBe(false);
  });

  it('the model fixed after a refusal: the repeated reindex still fails, the delta never reached the vectors', async () => {
    const base = await seedAnalysis();
    await VectorIndex.build(analysisDir, [fooNode], [], new Set(), new Set(), svc());
    await commitChange();
    vi.stubEnv('EMBED_MODEL', 'model-b');
    expect((await runReindex(['--since', base])).exitCode).not.toBe(0);

    vi.stubEnv('EMBED_MODEL', 'embed-model');
    const again = await runReindex(['--since', base]);

    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toMatch(RECOVERY);
    expect(marker()).toBe(false);
  });

  it('control: a full build clears it — the next reindex exits 0', async () => {
    const base = await seedAnalysis();
    const embedder = compatibleEmbedder();
    await VectorIndex.build(analysisDir, [fooNode], [], new Set(), new Set(), embedder);
    await commitChange();
    providerDim = 3;
    const refusal = await runReindex(['--since', base]);
    expect(refusal.exitCode).toBe(1);
    expect(refusal.stderr).toContain('vectors that do not match the saved semantic index');
    expect(marker()).toBe(false);
    providerDim = DIM;

    const baz = { ...fooNode, id: 'a.ts::baz', name: 'baz', signature: 'export function baz()' } as FunctionNode;
    await VectorIndex.build(analysisDir, [fooNode, baz], [], new Set(), new Set(), embedder);

    expect((await runReindex(['--since', base])).exitCode).toBe(0);
    expect(marker()).toBe(true);
    const rebuilt = await openStoredVectorIndex(vectorDir(), 'functions');
    expect(rebuilt.identity).toMatchObject({ dim: DIM, embeddingKey: embeddingIndexKey(embedder) });
    expect((await rebuilt.backend.loadAll()).map(row => row.id).sort()).toEqual(['a.ts::baz', 'a.ts::foo']);
  });
});

describe('D2: the reindex outcome text says what happened to the vector index', () => {
  const NOT_CHANGED = /left unchanged|was not updated|did not change it/;
  const node = (filePath: string, name: string) => ({
    id: `${filePath}::${name}`, name, filePath, language: 'TypeScript', isAsync: false,
    signature: `export function ${name}()`, docstring: '', fanIn: 0, fanOut: 0, startIndex: 0, endIndex: 0,
  }) as FunctionNode;
  const svc = () => ({ modelName: 'embed-model', embed: vi.fn(async (texts: string[]) => texts.map(vector)) }) as unknown as EmbeddingService;
  const generation = async () => (await openStoredVectorIndex(vectorDir(), 'functions')).identity.generation;

  /** a.ts::foo and b.ts::bar analysed and indexed with embed-model. */
  async function seedTwoFiles(): Promise<string> {
    await writeFile(join(root, 'a.ts'), 'export function foo() { return 1; }\n', 'utf-8');
    await writeFile(join(root, 'b.ts'), 'export function bar() { return 2; }\n', 'utf-8');
    git(['add', 'a.ts', 'b.ts']);
    git(['commit', '-m', 'init']);
    await writeFile(join(analysisDir, 'llm-context.json'), JSON.stringify({
      signatures: [
        { path: 'a.ts', language: 'TypeScript', entries: [{ kind: 'function', name: 'foo', signature: 'export function foo()' }] },
        { path: 'b.ts', language: 'TypeScript', entries: [{ kind: 'function', name: 'bar', signature: 'export function bar()' }] },
      ],
      callGraph: null,
    }), 'utf-8');
    EdgeStore.open(EdgeStore.dbPath(analysisDir)).close();
    await VectorIndex.build(analysisDir, [node('a.ts', 'foo'), node('b.ts', 'bar')], [], new Set(), new Set(), svc());
    return git(['rev-parse', 'HEAD']);
  }

  it('deletion published, change refused (another model): exit 1, and the text says an update was published', async () => {
    const base = await seedTwoFiles();
    const before = await generation();
    git(['rm', '-q', 'b.ts']);
    await commitChange();
    vi.stubEnv('EMBED_MODEL', 'model-b');

    const { exitCode, stderr } = await runReindex(['--since', base]);

    expect(exitCode).not.toBe(0);
    expect(await generation()).not.toBe(before);
    expect(stderr).toMatch(/published an update/);
    expect(stderr).not.toMatch(NOT_CHANGED);
  });

  it('pure deletion without an embedder: exit 1, the deletion is in the index and the text says so', async () => {
    const base = await seedTwoFiles();
    git(['rm', '-q', 'b.ts']);
    git(['commit', '-q', '-m', 'drop b']);
    vi.stubEnv('EMBED_BASE_URL', undefined);
    vi.stubEnv('EMBED_MODEL', undefined);

    const { exitCode, stderr } = await runReindex(['--since', base]);

    expect(exitCode).not.toBe(0);
    expect((await (await openStoredVectorIndex(vectorDir(), 'functions')).backend.loadAll()).map(row => row.id)).toEqual(['a.ts::foo']);
    expect(stderr).toMatch(/published an update/);
    expect(stderr).not.toMatch(NOT_CHANGED);
  });

  it('nothing published (ru18 index, empty delta): the text says this run did not change it', async () => {
    const base = await seedAnalysis();
    await writeFile(join(vectorDir(), 'functions.records.json'), JSON.stringify({
      id: 'a.ts::foo', name: 'foo', filePath: 'a.ts', className: '', language: 'TypeScript', signature: 'export function foo()',
      docstring: '', fanIn: 0, fanOut: 0, isHub: false, isEntryPoint: false, text: 'foo', vector: [1, 0, 0, 0],
    }) + '\n');
    await writeFile(join(analysisDir, 'vector-index-meta.json'), JSON.stringify({ hasEmbeddings: true, dim: DIM, model: 'embed-model', builtAt: 'x', schemaVersion: 1 }));

    const { exitCode, stderr } = await runReindex(['--since', base]);

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/This run did not change it/);
  });
});

describe('reindex keeps keyword and semantic search in sync', () => {
  const functions = (out = analysisDir) => openStoredVectorIndex(join(out, 'vector-index'), 'functions');
  const lines = (out = analysisDir) => openStoredVectorIndex(join(out, 'text-line-index'), 'text_lines');
  const previous = { 'a.ts': 'export function foo() { return 1; }\n' };

  /** The same function and text producers as analyze, in an independent directory. */
  async function build(out: string, files: Record<string, string>, semantic: boolean) {
    const inputs = Object.entries(files).map(([path, content]) => ({ path, content, language: detectLanguage(path) }));
    const graph = await new CallGraphBuilder().build(inputs);
    const signatures = inputs.map(f => extractSignatures(f.path, f.content));
    const basis = await computePortableFingerprint(root);
    await VectorIndex.build(out, [...graph.nodes.values()], signatures,
      new Set(graph.hubFunctions.map(n => n.id)), new Set(graph.entryPoints.map(n => n.id)),
      semantic ? compatibleEmbedder() : null, new Map(Object.entries(files)), false, basis, graph.edges);
    await TextLineIndex.build(out, inputs.map(f => ({ filePath: f.path, content: f.content })), basis);
  }

  for (const semantic of [false, true]) {
    it(`matches a fresh ${semantic ? 'semantic' : 'BM25'} build after edits, additions, deletions and renames`, async () => {
      let base = await seedAnalysis();
      await build(analysisDir, previous, semantic);
      const expected = join(analysisDir, 'reference');
      const args = semantic ? [] : ['--no-embed'];
      // Pre-warm both search caches to catch stale generations.
      expect(await VectorIndex.search(analysisDir, 'foo', null)).toHaveLength(1);
      expect(await TextLineIndex.searchText(analysisDir, 'foo')).toHaveLength(1);

      const apply = async (files: Record<string, string>) => {
        git(['add', '--', ...Object.keys(files)]);
        git(['commit', '-q', '-m', 'Изменить исходники']);
        const result = await runReindex(['--since', base, ...args]);
        expect(result.exitCode, result.stderr).toBe(0);
        await build(expected, files, semantic);
        for (const table of [functions, lines]) {
          expect((await table()).identity.source_sha256).toEqual((await table(expected)).identity.source_sha256);
        }
        expect((await functions()).identity.dim).toBe(semantic ? DIM : 0);
        base = git(['rev-parse', 'HEAD']);
      };
      const edited = {
        'a.ts': previous['a.ts'] + 'export function addInvoice() { return 42; }\n',
        'b.js': 'export function cancelInvoice() { return 1; }\n',
        'c.mjs': 'export function sendInvoice() { return 2; }\n',
        'd.cjs': 'function printInvoice() { return 3; }\n',
      };
      for (const [name, code] of Object.entries(edited)) await writeFile(join(root, name), code);
      await apply(edited);
      expect((await VectorIndex.search(analysisDir, 'addInvoice', null))[0]?.record.filePath).toBe('a.ts');
      expect((await TextLineIndex.searchText(analysisDir, 'addInvoice'))[0]?.lineNumber).toBe(2);
      const before = (await functions()).identity.generation;
      expect((await runReindex(['--since', base, ...args])).exitCode).toBe(0);
      expect((await functions()).identity.generation).toBe(before);

      git(['rm', '-q', 'a.ts', 'b.js', 'd.cjs']);
      await apply({ 'c.mjs': edited['c.mjs'] });
      // The 3.11 tokenizer can still match sendInvoice through the shared
      // token "invoice". A warmed cache must never return the deleted file.
      expect((await VectorIndex.search(analysisDir, 'addInvoice', null)).map(hit => hit.record.filePath))
        .not.toContain('a.ts');
      expect(await TextLineIndex.searchText(analysisDir, 'addInvoice', { filePath: 'a.ts' })).toHaveLength(0);
      // A rename deletes the last row before adding it back. The second
      // rename also puts the exact same bytes at a previously indexed path.
      git(['mv', 'c.mjs', 'moved.mjs']);
      await apply({ 'moved.mjs': edited['c.mjs'] });
      git(['mv', 'moved.mjs', 'c.mjs']);
      await apply({ 'c.mjs': edited['c.mjs'] });
      expect((await VectorIndex.search(analysisDir, 'sendInvoice', null))[0]?.record.filePath).toBe('c.mjs');
      await writeFile(join(root, 'c.mjs'), '// literalOnly\n');
      git(['commit', '-qam', 'Убрать последнюю функцию']);
      expect((await runReindex(['--since', base, ...args])).exitCode).toBe(0);
      expect(await VectorIndex.search(analysisDir, 'sendInvoice', null)).toHaveLength(0);
      expect(await TextLineIndex.searchText(analysisDir, 'literalOnly')).toHaveLength(1);
      if (!semantic) expect(fetch).not.toHaveBeenCalled();
    });
  }

  it('--no-embed leaves an existing semantic generation intact and reports a refused addition', async () => {
    const base = await seedAnalysis();
    await build(analysisDir, previous, true);
    const before = (await functions()).identity;
    await commitChange();
    const outcome = await runReindex(['--since', base, '--no-embed']);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain('openlore analyze --embed --force');
    expect((await functions()).identity).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(join(analysisDir, 'reindex-state.json'))).toBe(false);
  });

  it('reuses the existing vectors when only literal lines changed with --no-embed', async () => {
    const base = await seedAnalysis();
    await build(analysisDir, previous, true);
    // Arrow rows and NDJSON records have different runtime representations.
    const inputs = async () => (await (await functions()).backend.loadAll())
      .map(row => [row.id, row.text, Array.from(row.vector as ArrayLike<number>)]);
    const before = await inputs();
    await writeFile(join(root, 'a.ts'), previous['a.ts'] + '// literalOnly\n');
    const outcome = await runReindex(['--since', base, '--no-embed']);
    expect(outcome.exitCode, outcome.stderr).toBe(0);
    expect(await inputs()).toEqual(before);
    expect(await TextLineIndex.searchText(analysisDir, 'literalOnly')).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('leaves semantic additions pending in a keyword-only watcher until an embedder is available', async () => {
    const base = await seedAnalysis();
    await build(analysisDir, previous, true);
    const before = (await functions()).identity;
    await commitChange();
    const watcher = new McpWatcher({ rootPath: root, embed: false });
    await watcher.handleChange(join(root, 'a.ts'));
    await watcher.stop();
    expect(fetch).not.toHaveBeenCalled();
    expect((await functions()).identity).toEqual(before);
    expect(existsSync(join(analysisDir, 'vector-index-behind.json'))).toBe(false);
    const retry = await runReindex(['--since', base]);
    expect(retry.exitCode, retry.stderr).toBe(0);
    expect((await functions()).identity.dim).toBe(DIM);
    expect((await (await functions()).backend.loadAll()).map(row => row.name)).toContain('baz');
    expect(await TextLineIndex.searchText(analysisDir, 'baz')).toHaveLength(1);
  });

  it.each([VectorIndex, TextLineIndex])('replays a pending %s update after a watcher restart', async (index) => {
    const base = await seedAnalysis();
    await build(analysisDir, previous, false);
    await commitChange();
    const failure = vi.spyOn(index, 'updateFiles').mockRejectedValueOnce(new Error('watcher interrupted'));
    const watcher = new McpWatcher({ rootPath: root, embed: false });
    try {
      await watcher.handleChange(join(root, 'a.ts'));
      await watcher.stop();
      expect(failure).toHaveBeenCalled();
    } finally {
      failure.mockRestore();
    }
    const retry = await runReindex(['--since', base, '--no-embed']);
    expect(retry.exitCode, retry.stderr).toBe(0);
    expect(await VectorIndex.search(analysisDir, 'baz', null)).toHaveLength(1);
    expect(await TextLineIndex.searchText(analysisDir, 'baz')).toHaveLength(1);
  });

  it('publishes the latest queued edit on stop and never brings back a queued deletion', async () => {
    await seedAnalysis();
    await build(analysisDir, previous, false);
    const watcher = new McpWatcher({ rootPath: root, embed: false, debounceMs: 60_000 });
    const live = watcher as unknown as { handleBatch(paths: string[]): Promise<void> };
    const file = join(root, 'a.ts');
    const other = join(root, 'b.js');
    await writeFile(file, 'export function firstEdit() {}\n');
    await writeFile(other, 'export function toRemove() {}\n');
    await live.handleBatch([file, other]);
    await writeFile(file, 'export function secondEdit() {}\n');
    await live.handleBatch([file]);
    await rm(other);
    await watcher.reindexDelta({ deleted: [other] });
    expect((await (await functions()).backend.loadAll()).map(row => row.name)).toEqual(['secondEdit']);
    await writeFile(file, 'export function finalEdit() {}\n');
    await live.handleBatch([file]);
    await watcher.stop();
    expect((await (await functions()).backend.loadAll()).map(row => row.name)).toEqual(['finalEdit']);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([VectorIndex, TextLineIndex])('replays the file after a transient %s update failure', async (index) => {
    const base = await seedAnalysis();
    await build(analysisDir, previous, false);
    await commitChange();
    const failure = vi.spyOn(index, 'updateFiles').mockRejectedValueOnce(new Error('write interrupted'));
    try {
      const outcome = await runReindex(['--since', base, '--no-embed']);
      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain('write interrupted');
      expect(existsSync(join(analysisDir, 'reindex-state.json'))).toBe(false);
    } finally {
      failure.mockRestore();
    }
    expect((await runReindex(['--since', base, '--no-embed'])).exitCode).toBe(0);
    expect(await VectorIndex.search(analysisDir, 'baz', null)).toHaveLength(1);
    expect(await TextLineIndex.searchText(analysisDir, 'baz')).toHaveLength(1);
  });
});
