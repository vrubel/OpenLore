import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextLineIndex } from '../../core/analyzer/text-line-index.js';

let root: string, output: string;
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
const cli = (...args: string[]) => execFileSync(process.execPath, [
  '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../index.ts', import.meta.url)), ...args,
], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
const analyze = (...args: string[]) => cli('analyze', '--no-embed', ...args);
const json = (file: string) => JSON.parse(readFileSync(join(output, file), 'utf8'));
const fingerprint = () => json('fingerprint.json');
const save = () => { git('add', '-A'); git('commit', '-qm', 'Тестовый снимок'); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ol-provenance-'));
  output = join(root, '.openlore', 'analysis');
  vi.stubEnv('HOME', root);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['EMBED_BASE_URL', 'EMBED_MODEL', 'QDRANT_URL']) vi.stubEnv(key, '');
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, '.gitignore'), '.openlore/\npgdata/\ngenerated/\n');
  for (let n = 0; n < 6; n++) writeFileSync(join(root, 'app' + n + '.ts'), 'export function score' + n + '() { return 2; }\n');
  cli('init', '--force');
  save();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('certifies only clean, complete CLI builds, binding the exact spec generation', () => {
  const spec = join(root, 'openspec/specs/cart/spec.md');
  mkdirSync(join(root, 'openspec/specs/cart'), { recursive: true });
  writeFileSync(spec, '# Cart\n\n## Purpose\n\nCount invoiced items.\n');
  save();
  analyze('--force');
  expect(fingerprint()).toMatchObject({ cleanBuildCommit: git('rev-parse', 'HEAD'),
    specGeneration: json('vector-index/specs.index.json').generation });
  const note = join(root, 'notes.txt');
  writeFileSync(note, 'untracked FAKE-CANARY-001');
  analyze('--force');
  rmSync(note);
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  writeFileSync(spec, '# Cart\n');
  save();
  expect(analyze()).not.toContain('Analysis is up to date');
  expect(fingerprint()).toMatchObject({ cleanBuildCommit: git('rev-parse', 'HEAD'), specGeneration: null });
  rmSync(spec);
  save();
  analyze('--force');
  expect(fingerprint()).toMatchObject({ cleanBuildCommit: git('rev-parse', 'HEAD'), specGeneration: null });
});

it('rebuilds a truncated analysis without requiring --force and honours changed settings', () => {
  analyze('--force', '--max-files', '3');
  expect(fingerprint().fileCount).toBeLessThanOrEqual(3);
  expect(fingerprint().truncated).toBe(true);
  expect(fingerprint().inputsSha256).toBeUndefined();
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  expect(analyze()).not.toContain('Analysis is up to date');
  expect(fingerprint().fileCount).toBeGreaterThanOrEqual(6);
  expect(fingerprint().truncated).toBe(false);
  expect(analyze()).toContain('Analysis is up to date');
  expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
  expect(analyze('--max-files', '700')).not.toContain('Analysis is up to date');
});

it('ignores inaccessible Git exclusions and changes outside the search scope', () => {
  const ignored = join(root, 'pgdata');
  mkdirSync(ignored);
  mkdirSync(join(root, 'generated'));
  mkdirSync(join(root, 'vendor'));
  writeFileSync(join(root, 'app.test.ts'), 'export const setup = 1;');
  writeFileSync(join(root, 'vendor/io.ts'), 'export const vendor = 1;');
  writeFileSync(join(root, 'generated/ignore.ts'), 'export const ignore = 1;');
  save();
  chmodSync(ignored, 0);
  try {
    analyze('--force');
    expect(fingerprint().hash).toBeTruthy();
    expect(analyze()).toContain('Analysis is up to date');
    writeFileSync(join(root, 'app.test.ts'), 'export const setup = 2;');
    writeFileSync(join(root, 'vendor/io.ts'), 'export const vendor = 2;');
    writeFileSync(join(root, 'generated/ignore.ts'), 'export const ignore = 2;');
    expect(JSON.parse(cli('reindex', '--no-embed', '--json')).upToDate).toBe(true);
    writeFileSync(join(root, 'app0.ts'), 'export function actualChange() { return 3; }');
    expect(JSON.parse(cli('reindex', '--no-embed', '--json')).changed).toBe(1);
  } finally {
    chmodSync(ignored, 0o700);
  }
});

it('updates accessible files without certifying a partially unreadable tree', () => {
  analyze('--force');
  const local = join(root, 'local');
  mkdirSync(local);
  chmodSync(local, 0);
  try {
    writeFileSync(join(root, 'app0.ts'), 'export function usable() { return 3; }');
    expect(JSON.parse(cli('reindex', '--no-embed', '--json')).changed).toBe(1);
  } finally {
    chmodSync(local, 0o700);
  }
});

it('withholds transfer proof for a local Git exclusion that the text index still reads', async () => {
  // FileWalker knows the root .gitignore, but not a personal .git/info/exclude.
  writeFileSync(join(root, '.git/info/exclude'), 'local-note.txt\n');
  const local = join(root, 'local-note.txt');
  writeFileSync(local, 'privateLocalCanary');
  expect(git('status', '--porcelain')).toBe('');
  analyze('--force');
  rmSync(local);
  expect(await TextLineIndex.searchText(output, 'privateLocalCanary')).toHaveLength(1);
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  expect(analyze()).toContain('Analysis is up to date');
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  analyze('--force');
  expect(await TextLineIndex.searchText(output, 'privateLocalCanary')).toHaveLength(0);
  expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
});

it('checks the same effective settings when switching between API, CLI and MCP', async () => {
  const { openloreAnalyze } = await import('../../api/analyze.js');
  const { isCacheFresh } = await import('../../core/services/mcp-handlers/utils.js');
  analyze('--force');
  const full = fingerprint();
  expect(await isCacheFresh(root)).toBe(true);
  await openloreAnalyze({ rootPath: root });
  expect(fingerprint()).toEqual(full);
  const limited = await openloreAnalyze({ rootPath: root, maxFiles: 3 });
  expect(limited.repoMap.summary.analyzedFiles).toBe(3);
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  expect(await isCacheFresh(root)).toBe(false);
  const config = join(root, '.openlore/config.json');
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  settings.analysis.excludePatterns.push('app0.ts');
  writeFileSync(config, JSON.stringify(settings));
  const rebuilt = await openloreAnalyze({ rootPath: root });
  expect(rebuilt.repoMap.allFiles.map(file => file.path)).not.toContain('app0.ts');
  expect(await isCacheFresh(root)).toBe(true);
  expect(analyze()).toContain('Analysis is up to date');
  settings.analysis.excludePatterns = [];
  writeFileSync(config, JSON.stringify(settings));
  expect(await isCacheFresh(root)).toBe(false);
  expect(analyze()).not.toContain('Analysis is up to date');
});

it('certifies the bytes indexed for README even when Git hides local edits', () => {
  const file = join(root, 'README.md');
  writeFileSync(file, 'shared words\n');
  save();
  analyze('--force');
  expect(json('text-sources.json')).toContain('README.md');
  expect(fingerprint().textGeneration).toBe(json('text-line-index/text_lines.index.json').generation);
  expect(fingerprint().textInputsSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
  git('update-index', '--assume-unchanged', 'README.md');
  writeFileSync(file, 'only on this machine\n');
  expect(git('status', '--porcelain')).toBe('');
  analyze('--force');
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  expect(TextLineIndex.exists(output)).toBe(true);
  rmSync(file);
  expect(git('status', '--porcelain')).toBe('');
  analyze('--force');
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  writeFileSync(file, Buffer.alloc(2_000_001, 0x61));
  expect(git('status', '--porcelain')).toBe('');
  analyze('--force');
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  writeFileSync(file, 'shared words\n');
  analyze('--force');
  expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
});

it('binds the size cutoff for a tracked text file without indexing its lines', () => {
  writeFileSync(join(root, 'bulk.md'), 'abcde\n'.repeat(340_000));
  save();
  analyze('--force');
  expect(json('text-sources.json')).toContain('bulk.md');
  expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
  expect(TextLineIndex.exists(output)).toBe(true);
});
