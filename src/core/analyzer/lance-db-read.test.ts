import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureRootAllowlist, _resetRootAllowlistForTesting } from '../services/mcp-handlers/root-allowlist.js';
import type { FunctionNode } from './call-graph.js';
import { connectIndexDb } from './lance-db.js';
import { SpecVectorIndex } from './spec-vector-index.js';
import { TextLineIndex, _resetTextLineIndexCachesForTesting } from './text-line-index.js';
import { VectorIndex, _resetVectorIndexCachesForTesting } from './vector-index.js';
import { hasLancedb } from './vector-store.js';

describe.skipIf(!hasLancedb())('LanceDB in read-only repositories', () => {
  let root: string;
  let out: string;

  beforeEach(async () => {
    vi.stubEnv('QDRANT_URL', '');
    vi.stubEnv('OPENLORE_PINNED_INDEX', '');
    root = await mkdtemp(join(tmpdir(), 'ol-lance-read-'));
    out = join(root, '.openlore', 'analysis');
    await mkdir(out, { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    _resetRootAllowlistForTesting();
    _resetVectorIndexCachesForTesting();
    _resetTextLineIndexCachesForTesting();
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    { mode: 'read-only', portable: true },
    { mode: 'pinned', portable: true },
    { mode: 'read-only', portable: false },
    { mode: 'pinned', portable: false },
  ])('queries functions, specs and text without creating a cache ($mode, portable=$portable)', async ({ mode, portable }) => {
    const specs = join(root, 'openspec', 'specs');
    await mkdir(join(specs, 'billing'), { recursive: true });
    await writeFile(join(specs, 'billing', 'spec.md'), '# Billing\n\n## Purpose\n\nRun invoicing.\n');
    const basis = portable ? 'c'.repeat(64) : null;
    const embedder = portable ? { modelName: 'local', embed: async (texts: string[]) => texts.map(() => [1, 2, 3, 4]) } : null;
    const node = {
      id: 'billing.ts::invoicing', name: 'invoicing', filePath: 'billing.ts', language: 'TypeScript',
      fanIn: 1, fanOut: 0, startIndex: 0, endIndex: 0,
    } as FunctionNode;
    await VectorIndex.build(out, [node], [], new Set(), new Set(), embedder, undefined, false, basis);
    await SpecVectorIndex.build(out, specs, embedder, undefined, undefined, basis);
    await TextLineIndex.build(out, [{ filePath: node.filePath, content: 'export function invoicing() {}' }], basis);
    const corpus = join(out, 'vector-index', 'bm25-corpus.json');
    await rm(corpus, { force: true });
    const before = (await readdir(out, { recursive: true })).sort();
    if (mode === 'pinned') vi.stubEnv('OPENLORE_PINNED_INDEX', '1');
    else configureRootAllowlist({ readRoots: [root], writeRoots: [] });

    expect((await VectorIndex.search(out, 'invoicing', embedder))[0]?.record.name).toBe(node.name);
    expect(await SpecVectorIndex.search(out, 'invoicing', embedder)).toHaveLength(1);
    expect(await TextLineIndex.hasFile(out, node.filePath)).toBe(true);
    expect(await TextLineIndex.searchText(out, 'invoicing')).toHaveLength(1);
    expect(existsSync(corpus)).toBe(false);
    await expect(VectorIndex.build(out, [node], [], new Set(), new Set(), null)).rejects.toThrow();
    await expect(SpecVectorIndex.build(out, specs, null)).rejects.toThrow();
    await expect(TextLineIndex.build(out, [], basis)).rejects.toThrow();
    expect((await readdir(out, { recursive: true })).sort()).toEqual(before);
  });

  it('leaves a missing directory absent', async () => {
    const db = join(out, 'no-index');
    await expect(connectIndexDb(db, 'read')).rejects.toThrow();
    expect(existsSync(db)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses links inside existing tables even within a readable root', async () => {
    const db = join(out, 'vector-index');
    const table = join(db, 'functions.lance');
    await mkdir(table, { recursive: true });
    await symlink(root, join(table, 'data'));
    configureRootAllowlist({ readRoots: [root], writeRoots: [] });
    await expect(connectIndexDb(db, 'read')).rejects.toThrow(/Path escape blocked/);
  });
});
