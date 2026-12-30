/**
 * D3 (PDLC-2785): when publishing the semantic index fails, `analyze` must say
 * so — not report an embedding failure. Real VectorIndex and vector store, a
 * real EmbeddingService from the environment, a fake Qdrant that rejects the
 * point upload and a real temporary analysis directory.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeQdrant } from '../../core/analyzer/__tests__/fake-qdrant.test.helper.js';

import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { analyzeCommand } from './analyze.js';
import { EmbeddingService } from '../../core/analyzer/embedding-service.js';
import { SpecVectorIndex } from '../../core/analyzer/spec-vector-index.js';
import { TextLineIndex } from '../../core/analyzer/text-line-index.js';
import { VectorIndex } from '../../core/analyzer/vector-index.js';
import { openStoredVectorIndex, publishedAnalysisFingerprint } from '../../core/analyzer/vector-store.js';

const FAKE_CONFIG = {
  version: '1.0.0', projectType: 'nodejs' as const, openspecPath: './openspec',
  analysis: { maxFiles: 100000, includePatterns: [], excludePatterns: [] },
  generation: { provider: 'openai' as const, model: 'gpt-4', domains: 'auto' as const },
  createdAt: new Date().toISOString(), lastRun: null,
};

describe('analyze --embed: a failed index publication is reported as a publication failure', () => {
  let root: string;
  let qdrant: FakeQdrant;
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleError: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ol-analyze-publish-'));
    qdrant = new FakeQdrant();
    qdrant.fallback = async (url, init) => {
      // OpenAI-compatible /embeddings: one 4-dim vector per input.
      if (url.pathname !== '/v1/embeddings') throw new TypeError('fetch failed');
      const { input } = JSON.parse(String(init.body)) as { input: string[] };
      return new Response(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0.5, 0.25, index + 1] })) }));
    };
    // Qdrant accepts the new collection but rejects the point upload.
    qdrant.intercept = call => call.method === 'PUT' && call.suffix === '/points'
      ? new Response('{"status":{"error":"service unavailable"}}', { status: 503 })
      : undefined;
    vi.stubGlobal('fetch', qdrant.fetch);
    vi.stubEnv('QDRANT_URL', qdrant.url);
    vi.stubEnv('EMBED_BASE_URL', 'http://embed.test/v1');
    vi.stubEnv('EMBED_MODEL', 'embed-model');
    vi.stubEnv('EMBEDDER_URL', '');
    vi.stubEnv('OPENLORE_PINNED_INDEX', '');
    await mkdir(join(root, '.openlore'));
    await writeFile(join(root, '.openlore', 'config.json'), JSON.stringify(FAKE_CONFIG));
    await writeFile(join(root, 'a.ts'), 'export function hello() { return "hello world"; }\n');
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root);
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    analyzeCommand.setOptionValue('embed', true);
  });

  afterEach(async () => {
    cwdSpy.mockRestore();
    consoleSpy.mockRestore();
    consoleError.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    process.exitCode = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it('names the publication, not the embedding, and still builds the keyword index', async () => {
    await analyzeCommand.parseAsync(['--embed'], { from: 'user' });

    const printed = consoleSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(qdrant.callsTo('PUT', '/points').length).toBeGreaterThan(0);
    expect(printed).not.toMatch(/Embedding failed/);
    expect(printed).toMatch(/Publishing the semantic search index failed/);
    expect(printed).toMatch(/Built keyword \(BM25\) search index/);
  });

  it.each([429, 500, 401, 'connection reset', 'invalid JSON in HTTP 200'])('continues analysis after embedding failure %s with a current searchable index', async (status) => {
    qdrant.intercept = undefined;
    const specs = join(root, 'openspec', 'specs', 'ledger');
    await mkdir(specs, { recursive: true });
    await writeFile(join(specs, 'spec.md'), '## Requirements\n### Requirement: Initial ledger\nThe ledger SHALL support oldguarantee.\n');
    const stableSpecs = join(root, 'openspec', 'specs', 'history');
    await mkdir(stableSpecs, { recursive: true });
    await writeFile(join(stableSpecs, 'spec.md'), '## Requirements\n### Requirement: Stable history\nHistory SHALL retain fixedarchive.\n');
    await writeFile(join(root, 'keep.ts'), 'export function stableAnchor() { return "stablemarker"; }\n');
    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });
    expect(process.exitCode).toBeUndefined();

    const output = join(root, '.openlore', 'analysis');
    const db = join(output, 'vector-index');
    const basis = publishedAnalysisFingerprint(output);
    const descriptor = join(db, 'functions.index.json');
    const previous = JSON.parse(await readFile(descriptor, 'utf8'));
    expect(previous.backend).toBe('qdrant');
    expect(previous.analysis_fingerprint).toBe(basis);
    const healthy = qdrant.fallback;
    const refuse = vi.fn(async () => {
      if (status === 'invalid JSON in HTTP 200') return new Response('not JSON');
      if (typeof status === 'string') throw new TypeError(status);
      return Response.json({ error: 'Model server temporarily unavailable' }, { status });
    });
    qdrant.fallback = refuse;
    await writeFile(join(root, 'a.ts'), 'export function revisedLedger() { return "newledgerphrase"; }\n');
    await writeFile(join(specs, 'spec.md'), '## Requirements\n### Requirement: Revised ledger\nThe ledger SHALL support newguarantee.\n');
    consoleSpy.mockClear();

    await analyzeCommand.parseAsync(['--embed', '--force'], { from: 'user' });

    const printed = consoleSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(printed).toMatch(new RegExp(`vectors not refreshed.*${status}`, 'i'));
    expect(printed).toMatch(/Re-run openlore analyze/i);
    const currentBasis = publishedAnalysisFingerprint(output);
    expect(currentBasis).not.toBe(basis);
    expect(process.exitCode).toBeUndefined();
    expect(refuse).toHaveBeenCalledTimes(2);
    vi.stubEnv('OPENLORE_PINNED_INDEX', '1');

    const changed = await VectorIndex.search(output, 'revisedLedger', null);
    const stable = await VectorIndex.search(output, 'stableAnchor', null);
    expect(changed[0].record.name).toBe('revisedLedger');
    expect(stable[0].record.name).toBe('stableAnchor');
    expect(changed[0].scoreKind).toBe('bm25');
    expect(await VectorIndex.search(output, 'hello', null)).toHaveLength(0);
    expect((await TextLineIndex.searchText(output, 'newledgerphrase'))[0].filePath).toBe('a.ts');
    expect((await TextLineIndex.searchText(output, 'stablemarker'))[0].filePath).toBe('keep.ts');
    expect(await TextLineIndex.searchText(output, 'hello world')).toHaveLength(0);
    expect((await SpecVectorIndex.search(output, 'newguarantee', null))[0].record.title).toContain('Revised ledger');
    expect((await SpecVectorIndex.search(output, 'fixedarchive', null))[0].record.title).toContain('Stable history');
    expect(await SpecVectorIndex.search(output, 'oldguarantee', null)).toHaveLength(0);

    const partial = await openStoredVectorIndex(db, 'functions');
    const rows = await partial.backend.loadAll({ includeParts: true });
    expect(rows.some(row => row.name === 'stableAnchor' && row.vector && row.keywordOnly !== true)).toBe(true);
    expect(rows.some(row => row.name === 'revisedLedger' && (!row.vector || row.keywordOnly === true))).toBe(true);
    expect(partial.identity.hasKeywordOnlyRows).toBe(true);
    const documents = await openStoredVectorIndex(db, 'specs');
    expect(documents.identity.hasKeywordOnlyRows).toBe(true);
    expect((await documents.backend.loadAll()).some(row => String(row.text).includes('fixedarchive') && row.vector)).toBe(true);
    expect(JSON.parse(await readFile(descriptor, 'utf8')).analysis_fingerprint).toBe(currentBasis);
    for (const path of [join(db, 'specs.index.json'), join(output, 'text-line-index', 'text_lines.index.json')]) {
      expect(JSON.parse(await readFile(path, 'utf8')).analysis_fingerprint).toBe(currentBasis);
    }

    qdrant.fallback = healthy;
    vi.stubEnv('OPENLORE_PINNED_INDEX', '');
    await analyzeCommand.parseAsync(['--embed'], { from: 'user' });
    expect(process.exitCode).toBeUndefined();
    vi.stubEnv('OPENLORE_PINNED_INDEX', '1');
    const rebuilt = await openStoredVectorIndex(db, 'functions');
    expect(rebuilt.identity.hasKeywordOnlyRows).toBeUndefined();
    const embedder = new EmbeddingService({ baseUrl: 'http://embed.test/v1', model: 'embed-model' });
    expect((await VectorIndex.search(output, 'revisedLedger', embedder)).some(result =>
      result.record.name === 'revisedLedger' && result.scoreKind !== 'bm25')).toBe(true);
    expect((await SpecVectorIndex.search(output, 'newguarantee', embedder))[0].scoreKind).not.toBe('bm25');
  });
});
