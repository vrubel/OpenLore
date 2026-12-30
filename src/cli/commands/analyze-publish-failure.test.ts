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

  it('keeps the earlier semantic index when the provider returns an ordinary 500', async () => {
    qdrant.intercept = undefined;
    await analyzeCommand.parseAsync(['--embed'], { from: 'user' });

    const output = join(root, '.openlore', 'analysis');
    const metadata = join(output, 'vector-index-meta.json');
    const published = await readFile(metadata, 'utf8');
    expect(JSON.parse(published).hasEmbeddings).toBe(true);
    const collections = [...qdrant.collections.keys()];
    expect(collections.length).toBeGreaterThan(0);
    const writes = qdrant.callsTo('PUT', '/points').length;

    // Change the embedding provider settings while retaining the same source generation.
    const config = { ...FAKE_CONFIG, embedding: { baseUrl: 'http://127.0.0.1/v1', model: 'new-model' } };
    await writeFile(join(root, '.openlore', 'config.json'), JSON.stringify(config));
    vi.stubEnv('EMBED_MODEL', 'new-model');
    const refuse = vi.fn(async () => Response.json({ error: 'Model server temporarily unavailable' }, { status: 500 }));
    qdrant.fallback = refuse;
    consoleSpy.mockClear();

    await analyzeCommand.parseAsync(['--embed'], { from: 'user' });

    const printed = consoleSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(printed).toMatch(/Analysis is up to date/);
    expect(consoleError.mock.calls.flat().join(' ')).toMatch(/Analysis failed: Embedding API error 500/);
    expect(process.exitCode).toBe(1);
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(await readFile(metadata, 'utf8')).toBe(published);
    expect(qdrant.callsTo('PUT', '/points')).toHaveLength(writes);
    expect([...qdrant.collections.keys()]).toEqual(collections);
  });
});
