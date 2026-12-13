import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphSnapshot } from './graph-snapshot.js';
import type { FunctionNode } from '../analyzer/call-graph.js';

let dir: string;
let file: string;
const node: FunctionNode = {
  id: 'a.ts::α', name: 'α', filePath: 'a.ts', language: 'TypeScript',
  isAsync: false, fanIn: 7, fanOut: 1, startIndex: 1, endIndex: 3,
};
beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'ol-graph-'));
  file = join(dir, 'call-graph.jsonl');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('graph artifact without SQLite', () => {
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
    expect(readdirSync(dir)).toEqual(['call-graph.jsonl']);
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
    expect(readdirSync(dir)).toEqual(['call-graph.jsonl']);
    w.close(); other.close();
  });

  it('reads large UTF-8 records and detects both truncation and silent damage; force rebuild recovers', () => {
    const large = 'ёж'.repeat(140000);
    const w = new GraphSnapshot(file, false);
    w.setGraphMeta('large', large);
    w.close();
    const r = new GraphSnapshot(file, true);
    expect(r.getGraphMeta('large')).toEqual(large);
    r.close();
    const bytes = readFileSync(file, 'utf8');
    for (const bad of [bytes.slice(0, -40), bytes.replace('ёж','аб')]) {
      writeFileSync(file, bad);
      expect(() => new GraphSnapshot(file, true)).toThrow(/snapshot/);
    }
    const rebuild = new GraphSnapshot(file, false, true);
    rebuild.transaction(() => { rebuild.clearAll(); rebuild.insertNodes([node]); });
    rebuild.close();
    const check = new GraphSnapshot(file, true);
    expect(check.getAllNodes()).toEqual([node]);
    check.close();
  });
});
