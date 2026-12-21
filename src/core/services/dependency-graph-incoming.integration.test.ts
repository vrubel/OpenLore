import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAnalysis } from '../../cli/commands/analyze.js';
import { ImportExportParser } from '../analyzer/import-parser.js';
import type { DependencyEdge } from '../analyzer/dependency-graph.js';
import { EdgeStore } from './edge-store.js';
import { McpWatcher } from './mcp-watcher.js';

const dirs: string[] = [];
const out = (root: string) => join(root, '.openlore', 'analysis');
const graphFile = (root: string) => join(out(root), 'dependency-graph.json');
const library = 'export function calculate() { return 42; }\n';
const main = "import { calculate } from './lib';\nexport function run() { return calculate(); }\n";
const analyze = (root: string) => runAnalysis(root, out(root), { maxFiles: 100, include: [], exclude: [] });

async function createRoot() {
  const root = await mkdtemp(join(tmpdir(), 'ol-restore-import-'));
  dirs.push(root);
  return root;
}

async function update(root: string, changed: string[], deleted: string[] = []) {
  // Each invocation starts from the saved artifacts in the receiving checkout.
  const watcher = new McpWatcher({ rootPath: root, embed: false });
  await watcher.reindexDelta({
    changed: changed.map(file => join(root, file)),
    deleted: deleted.map(file => join(root, file)),
  });
}

async function links(root: string, file = 'main.ts') {
  const data = JSON.parse(await readFile(graphFile(root), 'utf8'));
  const imports = data.edges.filter((e: DependencyEdge) => e.source === file);
  const store = EdgeStore.open(EdgeStore.dbPath(out(root)));
  try {
    return { imports, calls: store.getEdgesForFile(file).outgoing };
  } finally {
    store.close();
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('incoming edges in a portable delta', () => {
  it('restores an untouched importer and its calls after deletion and relocation', async () => {
    const source = await createRoot();
    await writeFile(join(source, 'main.ts'), main);
    await writeFile(join(source, 'lib.ts'), library);
    await writeFile(join(source, 'unrelated.ts'), 'export function other() {}\n');
    await analyze(source);
    const expected = await links(source);
    expect(expected.imports).toMatchObject([{ target: 'lib.ts' }]);
    expect(expected.calls).toMatchObject([{ calleeId: 'lib.ts::calculate' }]);

    const first = await createRoot();
    await cp(source, first, { recursive: true });
    // The existing importer predates the hints, the other file has already been scanned.
    const legacy = JSON.parse(await readFile(graphFile(first), 'utf8'));
    for (const n of legacy.nodes) if (n.id === 'main.ts') delete n.importStems;
    await writeFile(graphFile(first), JSON.stringify(legacy));
    await rm(join(first, 'lib.ts'));
    await update(first, [], ['lib.ts']);
    const removed = await links(first);
    expect(removed.imports).toEqual([]);
    expect(removed.calls.some(e => e.calleeId.startsWith('lib.ts::'))).toBe(false);

    const second = await createRoot();
    await cp(first, second, { recursive: true });
    await writeFile(join(second, 'lib.ts'), library);
    const parse = vi.spyOn(ImportExportParser.prototype, 'parseContent');
    await update(second, ['lib.ts']);
    expect(parse).not.toHaveBeenCalledWith(join(second, 'unrelated.ts'));
    expect(await links(second)).toEqual(expected);
    const raw = await readFile(graphFile(second), 'utf8');
    for (const root of [source, first, second]) expect(raw).not.toContain(root);
  });

  it('resolves a previously absent import, follows a move to index.ts and drops a superseded import', async () => {
    const root = await createRoot();
    await writeFile(join(root, 'main.ts'), main);
    await analyze(root);
    await writeFile(join(root, 'lib.ts'), library);
    await update(root, ['lib.ts']);
    expect(await links(root)).toMatchObject({
      imports: [{ target: 'lib.ts' }], calls: [{ calleeId: 'lib.ts::calculate' }],
    });

    await mkdir(join(root, 'lib'));
    await rename(join(root, 'lib.ts'), join(root, 'lib', 'index.ts'));
    await update(root, ['lib/index.ts'], ['lib.ts']);
    const clean = await createRoot();
    await cp(join(root, 'lib'), join(clean, 'lib'), { recursive: true });
    await writeFile(join(clean, 'main.ts'), main);
    await analyze(clean);
    expect(await links(root)).toEqual(await links(clean));

    await rm(join(root, 'lib', 'index.ts'));
    await update(root, [], ['lib/index.ts']);
    await writeFile(join(root, 'main.ts'), 'export function run() { return 1; }\n');
    await update(root, ['main.ts']);
    await writeFile(join(root, 'lib.ts'), library);
    await update(root, ['lib.ts']);
    expect(await links(root)).toEqual({ imports: [], calls: [] });
  });

  it('never follows a symlink replacing a saved importer in the receiving checkout', async () => {
    const source = await createRoot();
    await writeFile(join(source, 'main.ts'), main);
    await analyze(source);
    const root = await createRoot();
    await cp(join(source, '.openlore'), join(root, '.openlore'), { recursive: true });
    await symlink(join(source, 'main.ts'), join(root, 'main.ts'));
    await writeFile(join(root, 'lib.ts'), library);
    const parse = vi.spyOn(ImportExportParser.prototype, 'parseContent');
    await update(root, ['lib.ts']);
    expect(parse).not.toHaveBeenCalledWith(join(root, 'main.ts'));
    expect((await links(root)).imports).toEqual([]);
  });

  it('keeps an unrelated outgoing call when only one of two imports is restored', async () => {
    const root = await createRoot();
    await writeFile(join(root, 'main.ts'), "import { keep } from './keep';\n" +
      main.replace('return calculate()', 'return calculate() + keep()'));
    await writeFile(join(root, 'lib.ts'), library);
    await writeFile(join(root, 'keep.ts'), 'export function keep() { return 7; }\n');
    await analyze(root);
    const expected = await links(root);
    await rm(join(root, 'lib.ts'));
    await update(root, [], ['lib.ts']);
    expect((await links(root)).calls).toMatchObject([{ calleeId: 'keep.ts::keep' }]);
    // A second export with the same name cannot steal the adjacent call.
    await writeFile(join(root, 'lib.ts'), library + 'export function keep() { return 1; }\n');
    await update(root, ['lib.ts']);
    const actual = await links(root);
    expect(actual.imports).toEqual(expected.imports);
    expect(actual.calls).toHaveLength(2);
    expect(actual.calls).toEqual(expect.arrayContaining(expected.calls));
  });

  it('migrates a legacy graph with no previous target only once', async () => {
    const root = await createRoot();
    await writeFile(join(root, 'main.ts'), main);
    await writeFile(join(root, 'empty.ts'), 'export const value = 1;\n');
    await analyze(root);
    const legacy = JSON.parse(await readFile(graphFile(root), 'utf8'));
    for (const n of legacy.nodes) delete n.importStems;
    await writeFile(graphFile(root), JSON.stringify(legacy));
    await writeFile(join(root, 'lib.ts'), library);
    await update(root, ['lib.ts']);
    expect(await links(root)).toMatchObject({
      imports: [{ target: 'lib.ts' }], calls: [{ calleeId: 'lib.ts::calculate' }],
    });
    const parse = vi.spyOn(ImportExportParser.prototype, 'parseContent');
    await writeFile(join(root, 'other.ts'), 'export const n = 1;\n');
    await update(root, ['other.ts']);
    expect(parse.mock.calls.map(([file]) => file)).toEqual([join(root, 'other.ts')]);
  });

  it('resolves an index module under a directory containing a dot', async () => {
    const root = await createRoot();
    await writeFile(join(root, 'main.ts'), main.replace('./lib', './api.v2'));
    await analyze(root);
    const graph = JSON.parse(await readFile(graphFile(root), 'utf8'));
    expect(graph.nodes.find((n: { id: string }) => n.id === 'main.ts').importStems)
      .toEqual(expect.arrayContaining(['api', 'api.v2']));
    await mkdir(join(root, 'api.v2'));
    await writeFile(join(root, 'api.v2', 'index.ts'), library);
    await update(root, ['api.v2/index.ts']);
    expect(await links(root)).toMatchObject({
      imports: [{ target: 'api.v2/index.ts' }], calls: [{ calleeId: 'api.v2/index.ts::calculate' }],
    });
  });

  it('restores a Go call in the same package without an import after a move', async () => {
    const source = await createRoot();
    const lib = 'package main\nfunc calculate() int { return 42 }\n';
    await writeFile(join(source, 'main.go'), 'package main\nfunc run() int { return calculate() }\n');
    await writeFile(join(source, 'lib.go'), lib);
    await analyze(source);
    const expected = await links(source, 'main.go');
    expect(expected.calls).toMatchObject([{ calleeId: 'lib.go::calculate' }]);
    await rm(join(source, 'lib.go'));
    await update(source, [], ['lib.go']);
    expect((await links(source, 'main.go')).calls).toEqual([]);
    const root = await createRoot();
    await cp(source, root, { recursive: true });
    await writeFile(join(root, 'lib.go'), lib);
    await update(root, ['lib.go']);
    expect(await links(root, 'main.go')).toEqual(expected);

    // An incomplete restoration is followed by an edit, not another add.
    for (const interim of [lib.replace('package main', 'package other'), lib.replace('calculate', 'different')]) {
      const checkout = await createRoot();
      await cp(source, checkout, { recursive: true });
      await writeFile(join(checkout, 'lib.go'), interim);
      await update(checkout, ['lib.go']);
      expect((await links(checkout, 'main.go')).calls).toEqual([]);
      expect(await readFile(graphFile(checkout), 'utf8')).toContain('missingGoCalls');
      await writeFile(join(checkout, 'lib.go'), lib);
      await update(checkout, ['lib.go']);
      expect(await links(checkout, 'main.go')).toEqual(expected);
      expect(await readFile(graphFile(checkout), 'utf8')).not.toContain('missingGoCalls');
    }
  });
});
