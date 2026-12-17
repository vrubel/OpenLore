/**
 * E2E — the dependency graph stays live through the REAL loop:
 *   runAnalysis (real producer)  →  McpWatcher edit (real chokidar + fs)
 *   →  get_file_dependencies (real consumer handler) reflects the change.
 *
 * Unlike the watcher integration tests (which seed dependency-graph.json by hand
 * and assert the JSON directly), this drives the actual analyze pipeline to
 * produce the graph and reads it back through the MCP tool an agent would call,
 * closing the producer→watcher→consumer loop for both a code import and an HTML
 * asset reference.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAnalysis } from '../../cli/commands/analyze.js';
import { McpWatcher } from './mcp-watcher.js';
import { handleGetFileDependencies } from './mcp-handlers/graph.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface DepResult { imports?: Array<{ filePath: string }>; error?: string }
const importTargets = (r: unknown): string[] =>
  ((r as DepResult).imports ?? []).map((i) => i.filePath);

describe('E2E: dependency graph stays live in watch mode', () => {
  const watchers: McpWatcher[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const w of watchers) await w.stop();
    watchers.length = 0;
    for (const d of dirs) await rm(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it('rebases a copied index before an edit, rename and add in a single reindex delta', async () => {
    const source = await mkdtemp(join(tmpdir(), 'ol-graph-source-'));
    const root = await mkdtemp(join(tmpdir(), 'ol-graph-receiver-'));
    dirs.push(source, root);
    const out = join('.openlore', 'analysis');
    const artifact = join(out, 'dependency-graph.json');
    await mkdir(join(source, 'src'));
    await writeFile(join(source, 'src', 'a.ts'), "import { b } from './b';\nexport const a = b;\n");
    await writeFile(join(source, 'src', 'b.ts'), 'export const b = 1;\n');
    await writeFile(join(source, 'src', 'keep.ts'), "import { a } from './a';\nexport const keep = a;\n");
    await runAnalysis(source, join(source, out), { maxFiles: 100, include: [], exclude: [] });

    const original = await readFile(join(source, artifact), 'utf-8');
    expect(original).not.toContain(source);
    expect(original).not.toContain('absolutePath');
    await cp(source, root, { recursive: true });
    expect(importTargets(await handleGetFileDependencies(root, 'src\\a.ts'))).toEqual(['src/b.ts']);
    expect(await readFile(join(root, artifact), 'utf-8')).toBe(original);

    const a = join(root, 'src', 'a.ts');
    const b = join(root, 'src', 'b.ts');
    const moved = join(root, 'src', 'moved.ts');
    const added = join(root, 'src', 'added.ts');
    await rename(b, moved);
    await writeFile(a, "import { b } from './moved';\nexport const a = b;\n");
    await writeFile(moved, "import { value } from './added';\nexport const b = value;\n");
    await writeFile(added, 'export const value = 42;\n');
    const watcher = new McpWatcher({ rootPath: root, outputPath: join(root, out), embed: false });
    await watcher.reindexDelta({ changed: [a, moved, added], deleted: [b] });

    const updated = await readFile(join(root, artifact), 'utf-8');
    expect(updated).not.toContain(source);
    expect(updated).not.toContain(root);
    expect(updated).not.toContain('absolutePath');
    expect(updated).not.toContain('src/b.ts');
    const data = JSON.parse(updated);
    expect(data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([
      'src/a.ts', 'src/added.ts', 'src/keep.ts', 'src/moved.ts',
    ]);
    expect(data.statistics).toMatchObject({ nodeCount: 4, edgeCount: 3 });
    expect(importTargets(await handleGetFileDependencies(root, a))).toEqual(['src/moved.ts']);
    expect(importTargets(await handleGetFileDependencies(root, 'src/moved.ts'))).toEqual(['src/added.ts']);
    expect(importTargets(await handleGetFileDependencies(root, 'src/keep.ts'))).toEqual(['src/a.ts']);
    expect(await readFile(join(source, artifact), 'utf-8')).toBe(original);
  }, 30_000);

  it('reflects a re-pointed import through analyze → watch → get_file_dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ol-depwatch-e2e-'));
    dirs.push(root);
    const out = join(root, '.openlore', 'analysis');

    await writeFile(join(root, 'a.ts'), "import { x } from './b';\nexport const y = x;\n", 'utf-8');
    await writeFile(join(root, 'b.ts'), 'export const x = 1;\n', 'utf-8');
    await writeFile(join(root, 'c.ts'), 'export const x = 2;\n', 'utf-8');

    // Real producer: build the actual dependency-graph.json.
    await runAnalysis(root, out, { maxFiles: 100, include: [], exclude: [] });

    // Sanity through the real consumer: a.ts imports b.ts.
    const before = await handleGetFileDependencies(root, 'a.ts', 'imports');
    expect(importTargets(before).some((p) => p.endsWith('b.ts'))).toBe(true);

    // Real watcher: re-point the import to ./c.
    const watcher = new McpWatcher({ rootPath: root, outputPath: out, debounceMs: 100 });
    watchers.push(watcher);
    await watcher.start();
    await writeFile(join(root, 'a.ts'), "import { x } from './c';\nexport const y = x;\n", 'utf-8');
    await wait(600);

    // Consumer now reflects the edit — no re-analyze.
    const after = await handleGetFileDependencies(root, 'a.ts', 'imports');
    const targets = importTargets(after);
    expect(targets.some((p) => p.endsWith('c.ts')), 'a.ts should now import c.ts').toBe(true);
    expect(targets.some((p) => p.endsWith('b.ts')), 'a.ts should no longer import b.ts').toBe(false);
  }, 30_000);

  it('reflects a file deletion through analyze → watch → get_file_dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ol-delwatch-e2e-'));
    dirs.push(root);
    const out = join(root, '.openlore', 'analysis');
    await writeFile(join(root, 'a.ts'), "import { x } from './b';\nexport const y = x;\n", 'utf-8');
    await writeFile(join(root, 'b.ts'), 'export const x = 1;\n', 'utf-8');
    await runAnalysis(root, out, { maxFiles: 100, include: [], exclude: [] });

    // Sanity: b.ts is imported-by a.ts.
    const before = await handleGetFileDependencies(root, 'b.ts', 'importedBy') as { importedBy?: Array<{ filePath: string }> };
    expect((before.importedBy ?? []).some((i) => i.filePath.endsWith('a.ts'))).toBe(true);

    const watcher = new McpWatcher({ rootPath: root, outputPath: out, debounceMs: 100 });
    watchers.push(watcher);
    await watcher.start();
    await rm(join(root, 'a.ts')); // fires unlink
    await wait(600);

    // a.ts is gone everywhere: no longer an importer of b.ts, and its own node is gone.
    const after = await handleGetFileDependencies(root, 'b.ts', 'importedBy') as { importedBy?: Array<{ filePath: string }> };
    expect((after.importedBy ?? []).some((i) => i.filePath.endsWith('a.ts')), 'a.ts should no longer import b.ts').toBe(false);
    const gone = await handleGetFileDependencies(root, 'a.ts', 'imports') as { error?: string };
    expect(gone.error, 'a.ts node should be removed from the graph').toBeDefined();
  }, 30_000);

  it('reflects a newly created file through watch → get_file_dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ol-addwatch-e2e-'));
    dirs.push(root);
    const out = join(root, '.openlore', 'analysis');
    await writeFile(join(root, 'b.ts'), 'export const x = 1;\n', 'utf-8');
    await runAnalysis(root, out, { maxFiles: 100, include: [], exclude: [] });

    const watcher = new McpWatcher({ rootPath: root, outputPath: out, debounceMs: 100 });
    watchers.push(watcher);
    await watcher.start();
    // Create a brand-new file importing the existing one.
    await writeFile(join(root, 'a.ts'), "import { x } from './b';\nexport const y = x;\n", 'utf-8');
    await wait(600);

    const r = await handleGetFileDependencies(root, 'a.ts', 'imports');
    expect(importTargets(r).some((p) => p.endsWith('b.ts')), 'new a.ts should import b.ts').toBe(true);
  }, 30_000);

  it('reflects an HTML <script src> re-point live', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ol-htmlwatch-e2e-'));
    dirs.push(root);
    const out = join(root, '.openlore', 'analysis');

    await writeFile(join(root, 'index.html'), '<html><body><script src="old.js"></script></body></html>\n', 'utf-8');
    await writeFile(join(root, 'old.js'), 'console.log(1);\n', 'utf-8');
    await writeFile(join(root, 'app.js'), 'console.log(2);\n', 'utf-8');

    await runAnalysis(root, out, { maxFiles: 100, include: [], exclude: [] });
    const before = await handleGetFileDependencies(root, 'index.html', 'imports');
    expect(importTargets(before).some((p) => p.endsWith('old.js'))).toBe(true);

    const watcher = new McpWatcher({ rootPath: root, outputPath: out, debounceMs: 100 });
    watchers.push(watcher);
    await watcher.start();
    await writeFile(join(root, 'index.html'), '<html><body><script src="app.js"></script></body></html>\n', 'utf-8');
    await wait(600);

    const after = await handleGetFileDependencies(root, 'index.html', 'imports');
    const targets = importTargets(after);
    expect(targets.some((p) => p.endsWith('app.js')), 'index.html should now reference app.js').toBe(true);
    expect(targets.some((p) => p.endsWith('old.js')), 'index.html should no longer reference old.js').toBe(false);
  }, 30_000);
});
