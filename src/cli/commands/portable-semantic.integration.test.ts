import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { EmbeddingService } from '../../core/analyzer/embedding-service.js';
import { searchWithStatus } from '../../core/analyzer/index-capabilities.js';
import { VectorIndex, _resetVectorIndexCachesForTesting } from '../../core/analyzer/vector-index.js';
import { hasLancedb, openStoredVectorIndex } from '../../core/analyzer/vector-store.js';
import { getDefaultConfig, writeOpenLoreConfig } from '../../core/services/config-manager.js';
import { _resetContextCacheForTesting } from '../../core/services/mcp-handlers/utils.js';
import { analyzeCommand } from './analyze.js';
import { reindexCommand } from './reindex.js';

// Orthogonal fixtures exercise dense retrieval with queries absent from the code.
// No provider, model quality or remote backend is under test.
function fixtureModel(dim = 3): EmbeddingService {
  const model = new EmbeddingService({ model: 'fixture-invoices-v1', baseUrl: '' });
  vi.spyOn(model, 'embed').mockImplementation(async texts => texts.map(text => {
    const vector = /invoiceTotal|receivable/.test(text) ? [1, 0, 0]
      : /invoiceDiscount|rebate/.test(text) ? [0, 1, 0] : [0, 0, 1];
    return vector.slice(0, dim);
  }));
  vi.spyOn(model, 'embedIndexTexts').mockImplementation(async texts => {
    const vectors = await model.embed(texts);
    return texts.map((text, i) => [{ start: 0, end: text.length, vector: vectors[i] }]);
  });
  return model;
}

it('keeps semantic rows and dense results current across relocation, edits, deletion and restoration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ol-portable-semantic-'));
  const producer = join(root, 'original');
  const receiver = join(root, 'новый клон');
  const analysis = (dir: string) => join(dir, '.openlore', 'analysis');
  const table = (dir: string) => openStoredVectorIndex(join(analysis(dir), 'vector-index'), 'functions');
  const git = (cwd: string, ...args: string[]) => execFileSync('git',
    ['-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', ...args], { cwd, stdio: 'pipe' });
  const model = fixtureModel();
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(producer);
  const prevExit = process.exitCode;
  const network = vi.fn().mockRejectedValue(new Error('unexpected network call'));
  vi.stubGlobal('fetch', network);
  vi.stubEnv('QDRANT_URL', undefined);
  vi.stubEnv('OPENLORE_PINNED_INDEX', undefined);
  vi.spyOn(EmbeddingService, 'fromEnv').mockReturnValue(model);

  async function check(dir: string, query: string, expected: string, names: string[]) {
    const stored = await table(dir);
    expect(stored.kind).toBe(hasLancedb() ? 'lance' : 'file');
    expect(stored.identity).toMatchObject({ model: model.modelName, dim: 3 });
    const rows = await stored.backend.loadAll();
    expect(rows.map(row => row.name).sort()).toEqual([...names].sort());
    for (const row of rows) expect(row.vector).toHaveLength(3);
    const { results, index } = await searchWithStatus(status =>
      VectorIndex.search(analysis(dir), query, model, { hybrid: false, status }));
    expect(index?.mode).toBe('semantic');
    expect(results.map(hit => hit.record.name).sort()).toEqual([...names].sort());
    expect(results[0].record.name).toBe(expected);
    expect(results[0].score).toBeCloseTo(0);
    return stored.identity;
  }
  async function update() {
    await reindexCommand.parseAsync([], { from: 'user' });
    expect(process.exitCode).toBe(0);
  }
  try {
    process.exitCode = 0;
    await mkdir(producer);
    git(producer, 'init', '-q');
    await writeFile(join(producer, '.gitignore'), '.openlore/\n');
    await writeFile(join(producer, 'invoice.ts'), 'export function invoiceTotal() { return 25; }\n');
    await writeFile(join(producer, 'delivery.ts'), 'export function shippingFee() { return 5; }\n');
    git(producer, 'add', '.');
    git(producer, 'commit', '-qm', 'Исходные функции');
    await writeOpenLoreConfig(producer, getDefaultConfig('nodejs', './openspec'));
    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });
    expect(process.exitCode).toBe(0);
    const initial = ['invoiceTotal', 'shippingFee'];
    const before = await check(producer, 'receivable', 'invoiceTotal', initial);
    git(root, 'clone', '-q', '--local', producer, receiver);
    await writeOpenLoreConfig(receiver, getDefaultConfig('nodejs', './openspec'));
    await cp(analysis(producer), analysis(receiver), { recursive: true });
    cwd.mockReturnValue(receiver);
    await rename(producer, join(root, 'offline'));
    _resetVectorIndexCachesForTesting();
    expect(await check(receiver, 'receivable', 'invoiceTotal', initial)).toEqual(before);

    const incompatible = await searchWithStatus(status =>
      VectorIndex.search(analysis(receiver), 'receivable', fixtureModel(2), { hybrid: false, status }));
    expect(incompatible.index).toMatchObject({ mode: 'text', reason: { code: 'embedding-mismatch' } });
    expect((await table(receiver)).identity).toEqual(before);

    const file = join(receiver, 'invoice.ts');
    await writeFile(file, 'export function invoiceDiscount() { return 7; }\n');
    await update();
    const edited = await check(receiver, 'rebate', 'invoiceDiscount', ['invoiceDiscount', 'shippingFee']);
    expect(edited.generation).not.toBe(before.generation);
    await rm(file);
    await update();
    await check(receiver, 'delivery', 'shippingFee', ['shippingFee']);
    git(receiver, 'restore', '--source=HEAD', '--', 'invoice.ts');
    await update();
    await check(receiver, 'receivable', 'invoiceTotal', initial);
    expect(network).not.toHaveBeenCalled();
  } finally {
    process.exitCode = prevExit;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    _resetVectorIndexCachesForTesting();
    _resetContextCacheForTesting();
    await rm(root, { recursive: true, force: true });
  }
});
