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

async function links(root: string) {
  const data = JSON.parse(await readFile(graphFile(root), 'utf8'));
  const imports = data.edges.filter((e: DependencyEdge) => e.source === 'main.ts');
  const store = EdgeStore.open(EdgeStore.dbPath(out(root)));
  try {
    return { imports, calls: store.getEdgesForFile('main.ts').outgoing };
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
    // A graph from before this change has edges, but no reverse lookup hints.
    const legacy = JSON.parse(await readFile(graphFile(first), 'utf8'));
    for (const n of legacy.nodes) delete n.importStems;
    await writeFile(graphFile(first), JSON.stringify(legacy));
    await rm(join(first, 'lib.ts'));
    await update(first, [], ['lib.ts']);
    const removed = await links(first);
    expect(removed.imports).toEqual([]);
    expect(removed.calls.some(e => e.calleeId.startsWith('lib.ts::'))).toBe(false);

    const second = await createRoot();
    await cp(first, second, { recursive: true });
    await writeFile(join(second, 'lib.ts'), library);
    const parse = vi.spyOn(ImportExportParser.prototype, 'parseFile');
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
    const parse = vi.spyOn(ImportExportParser.prototype, 'parseFile');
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
    await writeFile(join(root, 'lib.ts'), library);
    await update(root, ['lib.ts']);
    const actual = await links(root);
    expect(actual.imports).toEqual(expected.imports);
    expect(actual.calls).toHaveLength(2);
    expect(actual.calls).toEqual(expect.arrayContaining(expected.calls));
  });
});
