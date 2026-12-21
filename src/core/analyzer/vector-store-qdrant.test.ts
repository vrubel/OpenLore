/**
 * Публикация и чтение поколений поискового индекса в Qdrant — на поддельном
 * Qdrant (`__tests__/fake-qdrant.test.helper.ts`), без сети.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeQdrant } from './__tests__/fake-qdrant.test.helper.js';
import { VectorIndex, _resetVectorIndexCachesForTesting } from './vector-index.js';
import { openStoredVectorIndex, publishVectorIndex, type VectorRecord } from './vector-store.js';
import { extractSignatures } from './signature-extractor.js';
import type { FunctionNode } from './call-graph.js';
import type { EmbeddingService } from './embedding-service.js';

const DIM = 4;

function vectorFor(text: string): number[] {
  let h = 0;
  for (const char of text) h = (h * 31 + char.charCodeAt(0)) >>> 0;
  return Array.from({ length: DIM }, (_, i) => ((h >> (i * 4)) & 15) / 15 + 0.01);
}

function embedder(modelName = 'embed-model'): EmbeddingService {
  return {
    modelName,
    embed: vi.fn(async (texts: string[]) => texts.map(vectorFor)),
  } as unknown as EmbeddingService;
}

function node(filePath: string, name: string): FunctionNode {
  return {
    id: `${filePath}::${name}`, name, filePath, language: 'TypeScript', isAsync: false,
    signature: `function ${name}()`, docstring: '', fanIn: 0, fanOut: 0, startIndex: 0, endIndex: 0,
  } as FunctionNode;
}

// `export const User` + `export type User` — the signature extractor yields two
// entries with one name, so both synthetic candidates get the id `src/user.ts::User`.
const USER_SOURCE = 'export const User = { a: 1 } as const;\nexport type User = typeof User;\nexport function createUser() { return User; }\n';

let qdrant: FakeQdrant;
let outputDir: string;

beforeEach(async () => {
  qdrant = new FakeQdrant();
  vi.stubEnv('QDRANT_URL', qdrant.url);
  vi.stubEnv('OPENLORE_PINNED_INDEX', '');
  vi.stubGlobal('fetch', qdrant.fetch);
  outputDir = await mkdtemp(join(tmpdir(), 'ol-qdrant-'));
  _resetVectorIndexCachesForTesting();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetVectorIndexCachesForTesting();
  await rm(outputDir, { recursive: true, force: true });
});

const dbPath = () => join(outputDir, 'vector-index');

describe('D3: one record per id before a Qdrant publication', () => {
  it('build() publishes a file whose signatures repeat one name (const + type)', async () => {
    const signatures = [extractSignatures('src/user.ts', USER_SOURCE)];
    expect(signatures[0].entries.filter(entry => entry.name === 'User')).toHaveLength(2);

    const result = await VectorIndex.build(
      outputDir, [node('src/user.ts', 'createUser')], signatures, new Set(), new Set(), embedder(),
    );
    expect(result.hasEmbeddings).toBe(true);

    const stored = await openStoredVectorIndex(dbPath(), 'functions');
    expect(stored.kind).toBe('qdrant');
    const rows = await stored.backend.loadAll();
    const ids = rows.map(row => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('src/user.ts::User');
  });

  it('updateFiles() publishes a changed file whose signatures repeat one name', async () => {
    const svc = embedder();
    await VectorIndex.build(outputDir, [node('src/other.ts', 'other')], [], new Set(), new Set(), svc);

    const result = await VectorIndex.updateFiles(
      outputDir, [node('src/user.ts', 'createUser')], new Set(['src/user.ts']),
      [extractSignatures('src/user.ts', USER_SOURCE)], new Set(), new Set(), svc,
    );
    expect(result.hasEmbeddings).toBe(true);

    const stored = await openStoredVectorIndex(dbPath(), 'functions');
    expect(stored.kind).toBe('qdrant');
    const ids = (await stored.backend.loadAll()).map(row => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['src/other.ts::other', 'src/user.ts::createUser', 'src/user.ts::User']));
  });

  it('publishVectorIndex() stores an exact repeat once; count and digest agree with Qdrant', async () => {
    const records: VectorRecord[] = [
      { id: 'a', text: 'a', vector: [1, 0, 0, 0] },
      { id: 'b', text: 'b', vector: [0, 1, 0, 0] },
      { id: 'a', text: 'a', vector: [1, 0, 0, 0] },
    ];
    await publishVectorIndex(dbPath(), 'functions', records, 'embed-model', null);

    const rows = await (await openStoredVectorIndex(dbPath(), 'functions')).backend.loadAll();
    expect(rows.map(row => row.id).sort()).toEqual(['a', 'b']);
  });

  it('publishVectorIndex() refuses two different records with one id instead of dropping one', async () => {
    const records: VectorRecord[] = [
      { id: 'a', text: 'first a', vector: [1, 0, 0, 0] },
      { id: 'a', text: 'second a', vector: [0, 0, 1, 0] },
    ];
    await expect(publishVectorIndex(dbPath(), 'functions', records, 'embed-model', null)).rejects.toThrow(/share the id "a"/);
    expect(qdrant.collections.size).toBe(0);
  });
});

describe('D5: a failed publication removes its own unpublished Qdrant collection', () => {
  const records = (label: string): VectorRecord[] => [
    { id: 'a', text: label + ' a', vector: [1, 0, 0, 0] },
    { id: 'b', text: label + ' b', vector: [0, 1, 0, 0] },
  ];
  const published = async () => {
    const { readFile } = await import('node:fs/promises');
    const descriptor = JSON.parse(await readFile(join(dbPath(), 'functions.index.json'), 'utf8'));
    return 'openlore_functions_' + String(descriptor.generation).replaceAll('-', '');
  };
  const failing = (method: string, suffix: string, status: number) => (call: { method: string; suffix: string }) =>
    call.method === method && call.suffix === suffix
      ? new Response('{"status":{"error":"unavailable"}}', { status })
      : undefined;

  it('deletes the new collection when its point upload fails; the published generation stays', async () => {
    await publishVectorIndex(dbPath(), 'functions', records('first'), 'embed-model', null);
    const first = await published();

    qdrant.intercept = failing('PUT', '/points', 503);
    await expect(publishVectorIndex(dbPath(), 'functions', records('second'), 'embed-model', null)).rejects.toThrow(/HTTP 503/);

    expect([...qdrant.collections.keys()]).toEqual([first]);
    expect(await published()).toBe(first);
    qdrant.intercept = undefined;
    const rows = await (await openStoredVectorIndex(dbPath(), 'functions')).backend.loadAll();
    expect(rows.map(row => row.text).sort()).toEqual(['first a', 'first b']);
  });

  it('deletes its own collection when Qdrant created it but the confirmation was lost', async () => {
    await publishVectorIndex(dbPath(), 'functions', records('first'), 'embed-model', null);
    const first = await published();

    // The server creates the collection, the client sees a gateway timeout.
    qdrant.intercept = (call, answer) => call.method === 'PUT' && call.suffix === ''
      ? (answer(), new Response('{"status":{"error":"gateway timeout"}}', { status: 504 }))
      : undefined;
    await expect(publishVectorIndex(dbPath(), 'functions', records('second'), 'embed-model', null)).rejects.toThrow(/HTTP 504/);

    expect([...qdrant.collections.keys()]).toEqual([first]);
    expect(await published()).toBe(first);
  });

  it('a create refused outright leaves only the published generation, intact', async () => {
    await publishVectorIndex(dbPath(), 'functions', records('first'), 'embed-model', null);
    const first = await published();

    qdrant.intercept = failing('PUT', '', 503);
    await expect(publishVectorIndex(dbPath(), 'functions', records('second'), 'embed-model', null)).rejects.toThrow(/HTTP 503/);

    expect(qdrant.callsTo('DELETE', '').map(call => call.collection)).not.toContain(first);
    expect([...qdrant.collections.keys()]).toEqual([first]);
    qdrant.intercept = undefined;
    const rows = await (await openStoredVectorIndex(dbPath(), 'functions')).backend.loadAll();
    expect(rows.map(row => row.text).sort()).toEqual(['first a', 'first b']);
  });

  it('keeps the original publication error when the cleanup itself fails', async () => {
    const upload = failing('PUT', '/points', 503);
    const cleanup = failing('DELETE', '', 500);
    qdrant.intercept = call => upload(call) ?? cleanup(call);

    const failure = publishVectorIndex(dbPath(), 'functions', records('only'), 'embed-model', null);
    await expect(failure).rejects.toThrow(/HTTP 503/);
    await expect(failure).rejects.not.toThrow(/HTTP 500/);
  });
});

describe('D16: a legacy Qdrant index (ru18 marker, no generation) is cached while unchanged', () => {
  const point = (name: string, vector: number[]) => ({
    id: 'pid-' + name, vector,
    payload: { id: `src/${name}.ts::${name}`, name, filePath: `src/${name}.ts`, language: 'TypeScript', text: `${name} handler`, fanIn: 0, fanOut: 0 },
  });
  const fullScans = () => qdrant.callsTo('POST', '/points/scroll').filter(call => call.body.with_vector === true).length;
  const names = async (query: string) =>
    (await VectorIndex.search(outputDir, query, null, { limit: 5 })).map(result => result.record.name);
  let legacy: ReturnType<FakeQdrant['seed']>;
  let marker: string;

  beforeEach(async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { createHash } = await import('node:crypto');
    await mkdir(dbPath(), { recursive: true });
    const name = 'openlore_functions_' + createHash('sha1').update(dbPath()).digest('hex').slice(0, 12);
    marker = join(dbPath(), '.qdrant-functions');
    await writeFile(marker, name + '\n');
    await writeFile(join(outputDir, 'vector-index-meta.json'), JSON.stringify({
      hasEmbeddings: true, dim: DIM, model: 'embed-model', builtAt: '2026-01-01T00:00:00.000Z', schemaVersion: 1,
    }));
    legacy = qdrant.seed(name, DIM, [point('alpha', [1, 0, 0, 0]), point('beta', [0, 1, 0, 0])]);
  });

  it('loads the collection once for repeated searches', async () => {
    expect((await openStoredVectorIndex(dbPath(), 'functions')).identity.generation).toBeNull();
    expect(await names('alpha')).toEqual(['alpha']);
    expect(await names('beta')).toEqual(['beta']);
    expect(fullScans()).toBe(1);
  });

  it('reloads when the collection point count changes', async () => {
    expect(await names('alpha')).toEqual(['alpha']);
    legacy.points.set('pid-gamma', point('gamma', [0, 0, 1, 0]));
    expect(await names('gamma')).toEqual(['gamma']);
    expect(fullScans()).toBe(2);
  });

  it('reloads when an older OpenLore rewrites the marker after a rebuild', async () => {
    const { utimes } = await import('node:fs/promises');
    expect(await names('alpha')).toEqual(['alpha']);
    legacy.points.set('pid-alpha', { ...point('alpha', [1, 0, 0, 0]), payload: { ...point('alpha', [1, 0, 0, 0]).payload, text: 'alpha renamed' } });
    await utimes(marker, new Date('2026-02-02T00:00:00Z'), new Date('2026-02-02T00:00:00Z'));
    expect(await names('renamed')).toEqual(['alpha']);
    expect(fullScans()).toBe(2);
  });
});

it('finds a matching row beyond the first dense window in a filtered search', async () => {
  const records = [
    { id: 'one', text: 'nearest', language: 'JavaScript', vector: [1, 0] },
    { id: 'two', text: 'other', language: 'TypeScript', vector: [0, 1] },
  ];
  await publishVectorIndex(dbPath(), 'functions', records, 'embed-model', null);
  const { backend } = await openStoredVectorIndex(dbPath(), 'functions');
  const hits = await backend.searchDense([1, 0], 1, null, row => row.language === 'TypeScript');
  expect(hits.map(hit => hit.id)).toEqual(['two']);
});
