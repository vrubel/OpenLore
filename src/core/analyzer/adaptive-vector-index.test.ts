import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeQdrant } from './__tests__/fake-qdrant.test.helper.js';
import type { FunctionNode } from './call-graph.js';
import type { Embedder, EmbeddingPart } from './embedding-service.js';
import { SpecVectorIndex } from './spec-vector-index.js';
import { VectorIndex, _resetVectorIndexCachesForTesting } from './vector-index.js';
import { openStoredVectorIndex, type IndexTable } from './vector-store.js';

const common = 'общий материал '.repeat(80);

function vector(text: string): number[] {
  if (text.includes('старыйхвост')) return [0, 0, 1, 0];
  if (text.includes('новыйхвост')) return [0, 0, 0, 1];
  if (text.includes('короткийсосед')) return [0, 1, 0, 0];
  return [1, 0, 0, 0];
}

function embedder(budget = '48'): Embedder {
  return {
    modelName: 'fixture-model',
    indexEmbeddingKey: budget,
    embed: async texts => texts.map(vector),
    embedIndexTexts: vi.fn(async texts => texts.map((text: string) => {
      if (text.includes('lexicalfallback')) return [];
      const parts: EmbeddingPart[] = [];
      for (let start = 0; start < text.length;) {
        // Keep test markers together by ending each section at a space, like a provider token boundary.
        const provisional = Math.min(text.length, start + Number(budget));
        const boundary = provisional === text.length ? provisional : text.lastIndexOf(' ', provisional) + 1;
        const end = boundary > start ? boundary : provisional;
        parts.push({ start, end, vector: vector(text.slice(start, end)) });
        start = end;
      }
      return parts;
    })),
  };
}

function symbol(file: string, name: string, docstring: string): FunctionNode {
  return {
    id: file + '::' + name, filePath: file, name, docstring, language: 'TypeScript',
    isAsync: false, signature: 'function ' + name + '()', fanIn: 0, fanOut: 0, startIndex: 0, endIndex: 0,
  } as FunctionNode;
}

let root: string;
let qdrant: FakeQdrant;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ol-parts-'));
  qdrant = new FakeQdrant();
  vi.stubEnv('QDRANT_URL', qdrant.url);
  vi.stubEnv('OPENLORE_PINNED_INDEX', '');
  vi.stubGlobal('fetch', qdrant.fetch);
  _resetVectorIndexCachesForTesting();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetVectorIndexCachesForTesting();
  await rm(root, { recursive: true, force: true });
});

const db = () => join(root, 'vector-index');
const stored = (table: IndexTable) => openStoredVectorIndex(db(), table);

describe('adaptive semantic generations', () => {
  it('returns the original function for any part, saves keyword-only input and replaces changed points', async () => {
    const svc = embedder();
    const long = symbol('src/long.ts', 'long', common + 'старыйхвост');
    const short = symbol('src/s.ts', 'short', 'короткийсосед');
    const skipped = symbol('src/k.ts', 'keyword', 'lexicalfallback');
    const result = await VectorIndex.build(root, [long, short, skipped], [], new Set(), new Set(), svc);
    expect(result).toMatchObject({ total: 3, hasEmbeddings: true });
    const first = await stored('functions');
    expect((await first.backend.loadAll()).map(row => row.id)).toEqual(expect.arrayContaining([long.id, short.id, skipped.id]));
    expect(await first.backend.loadAll()).toHaveLength(3);
    const rows = await first.backend.loadAll({ includeParts: true });
    const chunks = rows.filter(row => row.id === long.id);
    expect(chunks.length).toBeGreaterThan(20);
    const firstChunk = chunks.find(row => row.partStart === 0);
    expect(firstChunk?.text).toContain(common + 'старыйхвост');
    expect(chunks.filter(row => row.text !== '')).toHaveLength(1);
    expect(chunks.filter(row => row.docstring !== '')).toHaveLength(1);
    const ranges = chunks.map(row => [row.partStart, row.partEnd]).sort(([a], [b]) => Number(a) - Number(b));
    expect(ranges[0][0]).toBe(0);
    expect(ranges.at(-1)?.[1]).toBe((firstChunk?.text as string).length);
    expect(ranges.slice(1).every(([start], index) => start === ranges[index][1])).toBe(true);
    expect(rows.filter(row => row.id === skipped.id).map(row => row.vector)).toEqual([null]);

    const tail = await VectorIndex.search(root, 'старыйхвост', svc, { hybrid: false, limit: 1 });
    expect(tail.map(hit => hit.record.id)).toEqual([long.id]);
    expect(tail[0].record.text).toContain(common + 'старыйхвост');
    expect(tail[0].record.docstring).toBe(long.docstring);
    expect(qdrant.callsTo('POST', '/points')).toHaveLength(1);

    const broadened = await VectorIndex.search(root, 'общий', svc, { hybrid: false, limit: 2 });
    expect(new Set(broadened.map(hit => hit.record.id))).toEqual(new Set([long.id, short.id]));
    expect(qdrant.callsTo('POST', '/points/search').some(call => (call.body.limit ?? 0) > 20)).toBe(true);
    expect((await VectorIndex.search(root, 'lexicalfallback', null, { limit: 1 }))[0].record.id).toBe(skipped.id);

    const changed = symbol('src/long.ts', 'long', 'короткое теперь новыйхвост');
    const updated = await VectorIndex.updateFiles(root, [changed], new Set(['src/long.ts']), [], new Set(), new Set(), svc);
    expect(updated).toMatchObject({ embedded: 1, total: 3, hasEmbeddings: true });
    const next = await stored('functions');
    const nextRows = await next.backend.loadAll({ includeParts: true });
    expect(next.identity.generation).not.toBe(first.identity.generation);
    expect(nextRows.filter(row => row.id === changed.id).length).toBeLessThan(chunks.length);
    expect(nextRows.some(row => (row.text as string).includes('старыйхвост'))).toBe(false);
    expect(nextRows.find(row => row.id === short.id)).toEqual(rows.find(row => row.id === short.id));
    expect((await VectorIndex.search(root, 'новыйхвост', svc, { hybrid: false, limit: 1 }))[0].record.id).toBe(changed.id);
    expect(await VectorIndex.incrementalUpdateBlocker(root, embedder('64'))).toMatchObject({ reason: 'model-differs' });
  });

  it('finds a Russian spec section and ADR by their parts and publishes a clean replacement', async () => {
    const svc = embedder();
    const specs = join(root, 'sources');
    const adrDir = join(root, 'decisions');
    await mkdir(join(specs, 'billing'), { recursive: true });
    await mkdir(adrDir);
    const spec = join(specs, 'billing', 'spec.md');
    const adr = join(adrDir, 'adr-0001.md');
    const firstSpec = '# Счета\n\n## Requirements\n\n### Requirement: Длинная запись\n' + common + 'старыйхвост\n\n'
      + '### Requirement: Сосед\nкороткийсосед\n\n### Requirement: Отказ\nlexicalfallback\n';
    await writeFile(spec, firstSpec);
    await writeFile(adr, '# ADR-0001: Решение\n\n' + common + 'новыйхвост\n');
    const result = await SpecVectorIndex.build(root, specs, svc, undefined, adrDir);
    expect(result).toMatchObject({ recordCount: 4, hasEmbeddings: true });
    const initial = await stored('specs');
    const tail = await SpecVectorIndex.search(root, 'старыйхвост', svc, { domain: 'billing', limit: 1 });
    expect(tail[0].record.text).toContain(common + 'старыйхвост');
    const decision = await SpecVectorIndex.search(root, 'новыйхвост', svc, { domain: 'decisions', limit: 1 });
    expect(decision.map(hit => hit.record.id)).toEqual(['decisions.adr-0001']);
    expect(decision[0].record.text).toContain(common + 'новыйхвост');
    const widen = await SpecVectorIndex.search(root, 'общий', svc, { domain: 'billing', limit: 2 });
    expect(widen.map(hit => hit.record.title)).toEqual(['Requirement: Длинная запись', 'Requirement: Сосед']);
    expect((await SpecVectorIndex.search(root, 'lexicalfallback', svc, { limit: 1 }))[0].scoreKind).toBe('bm25');

    await writeFile(spec, firstSpec.replace(common + 'старыйхвост', 'новыйхвост'));
    const updated = await SpecVectorIndex.build(root, specs, svc, undefined, adrDir);
    expect(updated.recordCount).toBe(4);
    const next = await stored('specs');
    expect(next.identity.generation).not.toBe(initial.identity.generation);
    expect((await next.backend.loadAll()).some(row => (row.text as string).includes('старыйхвост'))).toBe(false);
    expect((await SpecVectorIndex.search(root, 'новыйхвост', svc, { domain: 'billing', limit: 1 }))[0].record.id)
      .toBe(tail[0].record.id);

    await SpecVectorIndex.build(root, specs, embedder('64'), undefined, adrDir);
    expect((await stored('specs')).identity.embeddingKey).not.toBe(next.identity.embeddingKey);
  });
  it('returns the full record from the standalone index when a secondary part matches', async () => {
    vi.stubEnv('QDRANT_URL', '');
    const svc = embedder();
    const long = symbol('src/long.ts', 'long', common + 'старыйхвост');
    const short = symbol('src/s.ts', 'short', 'короткийсосед');
    await VectorIndex.build(root, [long, short], [], new Set(), new Set(), svc);
    const index = await stored('functions');
    expect(index.kind).not.toBe('qdrant');
    const result = await VectorIndex.search(root, 'старыйхвост', svc, { hybrid: false, limit: 2 });
    expect(result.map(hit => hit.record.id)).toEqual([long.id, short.id]);
    expect(result[0].record.docstring).toBe(long.docstring);
  });

});
