import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphSnapshot } from './graph-snapshot.js';
import { legacyGraphKey, savedGraphKey } from './graph-identity.js';
import { postgresGraphs } from './graph-postgres.js';
import type { FunctionNode } from '../analyzer/call-graph.js';

let dir: string;
let file: string;
const node: FunctionNode = {
  id: 'a.ts::α', name: 'α', filePath: 'a.ts', language: 'TypeScript',
  isAsync: false, fanIn: 7, fanOut: 1, startIndex: 1, endIndex: 3,
};
beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'ol-graph-'));
  file = join(dir, 'call-graph.pg');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.runIf(process.env.PDLC_TRANSPORT === 'distributed')('PostgreSQL graph without SQLite', () => {
  it('publishes the whole transaction; a second open handle sees committed changes only', () => {
    const w = new GraphSnapshot(file, false);
    const r = new GraphSnapshot(file, true);
    w.transaction(() => {
      w.insertNodes([node], new Set([node.id]));
      expect(() => w.transaction(() => { w.clearAll(); throw new Error('partial'); })).toThrow('partial');
      expect(w.countNodes()).toBe(1);
      expect(r.countNodes()).toBe(0);
    });
    expect(r.getNode(node.id)).toEqual(node);
    expect(r.fileStats(['a.ts'])).toEqual([{file_path: 'a.ts', is_hub: 1, fan_in: 7}]);
    expect(() => r.clearAll()).toThrow();
    expect(readdirSync(dir)).toEqual(['.graph-id']);
    w.close(); r.close();
  });

  it('does not replace a fresher graph from another process', () => {
    const w = new GraphSnapshot(file, false);
    const other = new GraphSnapshot(file, false);
    expect(() => w.transaction(() => {
      w.setFileHash('a.ts', 'stale');
      other.setFileHash('a.ts', 'fresh');
    })).toThrow(/changed/);
    expect(w.getFileHash('a.ts')).toBe('fresh');
    expect(readdirSync(dir)).toEqual(['.graph-id']);
    w.close(); other.close();
  });

  it('follows the same workspace across mounts without reusing its graph at the old path', () => {
    const old = join(dir, 'old'), next = join(dir, 'next');
    mkdirSync(old);
    const w = new GraphSnapshot(join(old, 'call-graph.pg'), false);
    w.insertNodes([node]);
    w.close();
    renameSync(old, next);
    const r = new GraphSnapshot(join(next, 'call-graph.pg'), true);
    expect(r.getNode(node.id)).toEqual(node);
    r.close();
    mkdirSync(old);
    const other = new GraphSnapshot(join(old, 'call-graph.pg'), false);
    expect(other.countNodes()).toBe(0);
    other.close();
  });

  it.runIf(process.env.OPENLORE_PG_URL)('keeps the previous generation when binding an ru23 index', async () => {
    const graph = postgresGraphs(process.env.OPENLORE_PG_URL!);
    const key = legacyGraphKey(dir);
    try { await graph.run({ key, op: 'write', tables: {} }); }
    finally { await graph.close(); }
    const r = new GraphSnapshot(file, true);
    expect(savedGraphKey(dir)).toBe(key);
    expect(r.countNodes()).toBe(0);
    r.close();
  });

  it('rolls back a failed write and preserves large Unicode records', () => {
    const large = 'ёж'.repeat(140000) + '\0';
    const w = new GraphSnapshot(file, false);
    w.setGraphMeta('large', large);
    // Fails inside the PostgreSQL transaction, after replacing the head.
    expect(() => w.setGraphMeta('invalid', 1n)).toThrow(/PostgreSQL/);
    const r = new GraphSnapshot(file, true);
    expect(r.getGraphMeta('large')).toEqual(large);
    expect(r.getGraphMeta('invalid')).toBeNull();
    w.close(); r.close();
  });

  it('does not open a graph from another workspace or a legacy file', () => {
    const sibling = join(dir, 'other');
    mkdirSync(sibling);
    const other = join(sibling, 'call-graph.pg');
    const w = new GraphSnapshot(file, false);
    w.insertNodes([node]);
    writeFileSync(join(sibling, 'call-graph.jsonl'), 'old file');
    expect(() => new GraphSnapshot(other, true)).toThrow(/Missing/);
    const v = new GraphSnapshot(other, false);
    expect(v.countNodes()).toBe(0);
    expect(w.countNodes()).toBe(1);
    v.close(); w.close();
  });
});
