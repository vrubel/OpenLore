import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextLineIndex, TEXT_INDEX_MAX_FILE_BYTES } from '../../core/analyzer/text-line-index.js';
import { openStoredVectorIndex } from '../../core/analyzer/vector-store.js';
import { VectorIndex } from '../../core/analyzer/vector-index.js';
import { analyzeCommand, runAnalysis } from './analyze.js';
import { openloreAnalyze } from '../../api/analyze.js';
import { EdgeStore } from '../../core/services/edge-store.js';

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
  writeFileSync(join(root, 'README.md'), '# obsoletequartz\n');
  git('add', 'README.md', '.gitignore');
  edit('oldSymbol');
  cli('init', '--force');
  cli('analyze', '--force', '--no-embed');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([true, false])('refreshes README text without adding it to the graph (graph-only API %s)', async graphBuild => {
  const readme = join(root, 'README.md');
  const search = (term: string) => TextLineIndex.searchText(output, term, { filePath: 'README.md' });
  expect(await search('obsoletequartz')).toHaveLength(1);
  writeFileSync(readme, '# currentjasper\n');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'README');
  const pending = join(output, 'reindex-pending.json');
  if (graphBuild) {
    await openloreAnalyze({ rootPath: root, force: true });
    expect(JSON.parse(readFileSync(pending, 'utf8')).dirty).toContain('README.md');
  }
  expect(await search('obsoletequartz')).toHaveLength(1);
  const context = join(output, 'llm-context.json');
  const before = readFileSync(context, 'utf8');
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  expect(await search('obsoletequartz')).toHaveLength(0);
  expect(await search('currentjasper')).toHaveLength(1);
  expect(readFileSync(context, 'utf8')).toBe(before);
  const graph = EdgeStore.open(EdgeStore.dbPath(output));
  try { expect(graph.getNodesForFile('README.md')).toEqual([]); } finally { graph.close(); }
  expect(existsSync(pending)).toBe(false);
  expect(update()).toMatchObject({ upToDate: true });
  await checkSearch('oldSymbol');
});

it('requires a full rebuild when root ignore rules hide or reveal an unchanged README', async () => {
  const search = () => TextLineIndex.searchText(output, 'obsoletequartz', { filePath: 'README.md' });
  const marker = join(output, 'reindex-state.json');
  const rules = join(root, '.gitignore');
  expect(update()).toMatchObject({ upToDate: true });
  const before = readFileSync(marker, 'utf8');
  writeFileSync(rules, '.openlore/\nREADME.md\n');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qam', 'hide README');
  expect(update).toThrow(/openlore analyze --force/);
  expect(readFileSync(marker, 'utf8')).toBe(before);
  // The incoming search index may predate the rule digest. Its Git delta
  // still proves that the rules changed, even if README was untouched.
  const fingerprint = join(output, 'fingerprint.json');
  const prior = JSON.parse(readFileSync(fingerprint, 'utf8'));
  delete prior.ignoreRulesSha256;
  writeFileSync(fingerprint, JSON.stringify(prior));
  expect(update).toThrow(/openlore analyze --force/);
  await graphOnly();
  expect(update).toThrow(/openlore analyze --force/);
  cli('analyze', '--force', '--no-embed');
  expect(await search()).toHaveLength(0);

  writeFileSync(rules, '.openlore/\n');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qam', 'show README');
  await openloreAnalyze({ rootPath: root, force: true });
  const pending = join(output, 'reindex-pending.json');
  const retained = readFileSync(pending, 'utf8');
  expect(update).toThrow(/openlore analyze --force/);
  expect(readFileSync(pending, 'utf8')).toBe(retained);
  cli('analyze', '--force', '--no-embed');
  expect(await search()).toHaveLength(1);
  expect(update()).toMatchObject({ upToDate: true });
});

it('keeps a deleted README pending across a rule change and accepts freshly built local ignore rules', async () => {
  const rules = join(root, '.openlore-ignore');
  writeFileSync(rules, 'README.md\n');
  git('rm', '-q', 'README.md');
  git('add', '.openlore-ignore');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'hide and delete README');
  expect(update).toThrow(/openlore analyze --force/);
  expect(existsSync(join(output, 'reindex-state.json'))).toBe(false);
  writeFileSync(rules, '.openlore-ignore\nREADME.md\n');
  cli('analyze', '--force', '--no-embed');
  expect(await TextLineIndex.searchText(output, 'obsoletequartz')).toHaveLength(0);
  expect(update()).toMatchObject({ upToDate: true });
  git('update-index', '--assume-unchanged', '.openlore-ignore');
  writeFileSync(rules, '.openlore-ignore\n');
  expect(git('status', '--porcelain', '--', '.openlore-ignore').length).toBe(0);
  expect(update).toThrow(/openlore analyze --force/);
});

it('replays text-only worktree edits, removals and size limits alongside source changes', async () => {
  const readme = join(root, 'README.md');
  const search = (term: string) => TextLineIndex.searchText(output, term);
  writeFileSync(join(root, '.openlore-ignore'), 'skip.md\n');
  git('add', '.openlore-ignore');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'exclude skip.md');
  writeFileSync(readme, '# transientopal\n');
  cli('analyze', '--force', '--no-embed');
  expect(await search('transientopal')).toHaveLength(1);
  git('restore', 'README.md');
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  expect(await search('transientopal')).toHaveLength(0);
  expect(await search('obsoletequartz')).toHaveLength(1);

  writeFileSync(readme, 'oversizedtopaz' + ' '.repeat(TEXT_INDEX_MAX_FILE_BYTES));
  expect(update()).toMatchObject({ changed: 1, deleted: 0 });
  expect(await search('obsoletequartz')).toHaveLength(0);
  expect(await search('oversizedtopaz')).toHaveLength(0);

  git('restore', 'README.md');
  writeFileSync(join(root, 'skip.md'), 'skipzircon\n');
  writeFileSync(join(root, 'extra.txt'), 'onlycitrine\n');
  edit('newSymbol');
  update();
  expect(await search('skipzircon')).toHaveLength(0);
  expect(await search('onlycitrine')).toHaveLength(1);
  expect(await search('obsoletequartz')).toHaveLength(1);
  await checkSearch('newSymbol');
  rmSync(readme);
  rmSync(join(root, 'extra.txt'));
  expect(update()).toMatchObject({ deleted: 2 });
  expect(await search('obsoletequartz')).toHaveLength(0);
  expect(await search('onlycitrine')).toHaveLength(0);
  await checkSearch('newSymbol');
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
