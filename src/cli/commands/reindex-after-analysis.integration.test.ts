import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextLineIndex } from '../../core/analyzer/text-line-index.js';
import { openStoredVectorIndex } from '../../core/analyzer/vector-store.js';
import { VectorIndex } from '../../core/analyzer/vector-index.js';
import { analyzeCommand, runAnalysis } from './analyze.js';

let root: string, output: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
const cli = (...args: string[]) => execFileSync(process.execPath, [
  '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../index.ts', import.meta.url)), ...args,
], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
const update = () => JSON.parse(cli('reindex', '--no-embed', '--json'));
const graphOnly = () => runAnalysis(root, output, { maxFiles: 1000, include: [], exclude: [] });
const edit = (name: string) => {
  writeFileSync(join(root, 'sample.ts'), 'export function ' + name + '() { return 2; }\n');
  git('add', 'sample.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', name);
};
const checkSearch = async (name: string) => {
  const { backend } = await openStoredVectorIndex(join(output, 'vector-index'), 'functions');
  expect((await backend.loadAll()).map(row => row.name)).toEqual([name]);
  const hits = await TextLineIndex.searchText(output, name, { filePath: 'sample.ts' });
  expect(hits.map(hit => hit.text)).toEqual(['export function ' + name + '() { return 2; }']);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ol-index-anchor-'));
  output = join(root, '.openlore', 'analysis');
  vi.stubEnv('HOME', root);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['EMBED_BASE_URL', 'EMBED_MODEL', 'QDRANT_URL']) vi.stubEnv(key, '');
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, '.gitignore'), '.openlore/\n');
  edit('oldSymbol');
  cli('init', '--force');
  cli('analyze', '--force', '--no-embed');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([true, false])('refreshes both search tables after graph-only analysis (prior marker %s)', async marker => {
  if (marker) {
    await graphOnly();
    expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
    expect(update()).toMatchObject({ upToDate: true });
  }
  edit('bazQux');
  await graphOnly();
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  await checkSearch('bazQux');
  expect(update()).toMatchObject({ upToDate: true });
});

it.each(['functions', 'lines'])('retains pending work when publishing %s fails after repeated analyses', async table => {
  edit('bazQux');
  await graphOnly();
  await graphOnly();
  const original = process.cwd();
  const exitCode = process.exitCode;
  try {
    process.chdir(root);
    const publish = table === 'functions' ? vi.spyOn(VectorIndex, 'build') : vi.spyOn(TextLineIndex, 'build');
    publish.mockRejectedValueOnce(new Error('storage unavailable'));
    await analyzeCommand.parseAsync(['--force', '--no-embed'], { from: 'user' });
    expect(publish).toHaveBeenCalledOnce();
  } finally {
    process.chdir(original);
    process.exitCode = exitCode;
  }
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  await checkSearch('bazQux');
});

it('repairs a partially published delta reverted before a graph-only rebuild', async () => {
  writeFileSync(join(output, 'dependency-graph.json'), '{');
  writeFileSync(join(root, 'sample.ts'), 'export function transientDraft() { return 1; }\n');
  expect(update).toThrow();
  expect(await TextLineIndex.searchText(output, 'transientDraft')).toHaveLength(1);
  git('restore', 'sample.ts');
  await graphOnly();
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  await checkSearch('oldSymbol');
  expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
});

it('retires the last function when a successful full build has no symbols', async () => {
  writeFileSync(join(root, 'sample.ts'), '// No symbols\n');
  cli('analyze', '--force', '--no-embed');
  const { backend } = await openStoredVectorIndex(join(output, 'vector-index'), 'functions');
  expect(await backend.loadAll()).toEqual([]);
  expect(existsSync(join(output, 'reindex-pending.json'))).toBe(false);
});
