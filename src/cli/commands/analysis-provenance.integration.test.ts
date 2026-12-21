import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

it('ignores inaccessible Git exclusions and changes outside the search scope', async () => {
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
    writeFileSync(join(root, 'vendor/io.ts'), 'export const vendor = 2;');
    writeFileSync(join(root, 'generated/ignore.ts'), 'export const ignore = 2;');
    expect(JSON.parse(cli('reindex', '--no-embed', '--json')).upToDate).toBe(true);
    save();
    // Tests stay outside the graph, but the text index walks them like README.
    writeFileSync(join(root, 'app.test.ts'), 'export const setupRevised = 2;');
    save();
    expect(JSON.parse(cli('reindex', '--no-embed', '--json')).changed).toBe(1);
    expect(await TextLineIndex.searchText(output, 'setupRevised')).toHaveLength(1);
    writeFileSync(join(root, 'app0.ts'), 'export function actualChange() { return 3; }');
    save();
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
  expect(await TextLineIndex.searchText(output, 'privateLocalCanary')).toHaveLength(1);
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  expect(analyze()).toContain('Analysis is up to date');
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
  // The corpus fingerprint covers this text file even though Git ignores it.
  // Deletion must evict the private data before a transfer proof can be issued.
  rmSync(local);
  expect(analyze()).not.toContain('Analysis is up to date');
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

it.each(['attributes', 'autocrlf'])('certifies a clean checkout whose line endings Git converts (%s)', mode => {
  const doc = join(root, 'guide.md');
  if (mode === 'attributes') writeFileSync(join(root, '.gitattributes'), '*.md text eol=crlf\n');
  else git('config', 'core.autocrlf', 'true');
  writeFileSync(doc, 'first line\nsecond line\n');
  save();
  // Check the file out again so Git writes the converted bytes.
  rmSync(doc);
  git('checkout', '--', 'guide.md');
  expect(readFileSync(doc, 'utf8')).toContain('\r\n');
  expect(git('status', '--porcelain')).toBe('');
  analyze('--force');
  expect(json('text-sources.json')).toContain('guide.md');
  expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
});

it('certifies a clean checkout with a materialized submodule', () => {
  const library = mkdtempSync(join(tmpdir(), 'ol-provenance-lib-'));
  try {
    const lib = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: library, stdio: 'pipe' });
    lib('init', '-q', '-b', 'main');
    writeFileSync(join(library, 'NOTES.md'), 'library words\n');
    lib('add', '-A');
    lib('commit', '-qm', 'library');
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'shared');
    save();
    expect(git('status', '--porcelain')).toBe('');
    analyze('--force');
    expect(json('text-sources.json')).toContain('shared/NOTES.md');
    expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
  } finally {
    rmSync(library, { recursive: true, force: true });
  }
});

it('certifies text restored by a reversible Git filter and names a lossy one', () => {
  const rot = "tr 'A-Za-z' 'N-ZA-Mn-za-m'";
  git('config', 'filter.rot.clean', rot);
  git('config', 'filter.rot.smudge', rot);
  git('config', 'filter.strip.clean', "sed '/PRIVATE/d'");
  git('config', 'filter.strip.smudge', 'cat');
  writeFileSync(join(root, '.gitattributes'), 'sealed.txt filter=rot\nnotes.txt filter=strip\n');
  writeFileSync(join(root, 'sealed.txt'), 'plain words\n');
  writeFileSync(join(root, 'notes.txt'), 'shared words\n');
  save();
  expect(analyze('--force')).not.toContain('proof not issued');
  expect(fingerprint().cleanBuildCommit).toBe(git('rev-parse', 'HEAD'));
  // The clean filter hides the local line from git status once the index
  // records the new file size.
  writeFileSync(join(root, 'notes.txt'), 'shared words\nPRIVATE local words\n');
  git('add', 'notes.txt');
  expect(git('status', '--porcelain')).toBe('');
  // Git checks the blob out without the local line; the filter hides the edit.
  expect(analyze('--force')).toMatch(/proof not issued: Git filter for notes\.txt does not reproduce the checked-out file from the commit \(a local edit the filter hides/);
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
});

it('says when a Git filter cannot reproduce a fresh checkout, so receivers run local analysis', () => {
  // The smudge filter appends a line that differs on every checkout; clean drops it.
  git('config', 'filter.stamp.clean', "sed '/^stamp /d'");
  git('config', 'filter.stamp.smudge', 'cat; echo "stamp $$"');
  writeFileSync(join(root, '.gitattributes'), 'notes.txt filter=stamp\n');
  writeFileSync(join(root, 'notes.txt'), 'shared words\n');
  save();
  rmSync(join(root, 'notes.txt'));
  git('checkout', '--', 'notes.txt');
  expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toMatch(/^shared words\nstamp \d+\n$/);
  expect(git('status', '--porcelain', '--ignored=matching')).toBe('!! .openlore/');
  const out = analyze('--force');
  expect(out).not.toContain('differs from the committed file');
  expect(out).toContain('Index transfer proof not issued: Git filter for notes.txt does not reproduce the checked-out file from the commit');
  expect(out).toContain('this repository cannot certify a transfer and receivers run local analysis. Local search is unaffected.');
  expect(fingerprint().cleanBuildCommit).toBeUndefined();
});

it('names the obstacle when a full build cannot issue a transfer proof', () => {
  writeFileSync(join(root, 'scratch.txt'), 'local words\n');
  expect(analyze('--force')).toMatch(/proof not issued: untracked path scratch\.txt in the working tree/);
  rmSync(join(root, 'scratch.txt'));
  expect(analyze('--force')).not.toContain('proof not issued');
});

it('keeps one analysis fresh for CLI and MCP with a configured file limit', async () => {
  const config = join(root, '.openlore/config.json');
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  settings.analysis = { ...settings.analysis, maxFiles: 5000 };
  writeFileSync(config, JSON.stringify(settings));
  analyze('--force');
  const { isCacheFresh } = await import('../../core/services/mcp-handlers/utils.js');
  const { handleAnalyzeCodebase } = await import('../../core/services/mcp-handlers/analysis.js');
  expect(await isCacheFresh(root)).toBe(true);
  expect(await handleAnalyzeCodebase(root, false)).toMatchObject({ cached: true });
  expect(analyze()).toContain('Analysis is up to date');
});

it('reuses a local analysis when openspec is a symbolic link', () => {
  const specs = mkdtempSync(join(tmpdir(), 'ol-provenance-specs-'));
  try {
    mkdirSync(join(specs, 'specs/cart'), { recursive: true });
    writeFileSync(join(specs, 'specs/cart/spec.md'), '# Cart\n\n## Purpose\n\nCount invoiced items.\n');
    rmSync(join(root, 'openspec'), { recursive: true, force: true });
    symlinkSync(specs, join(root, 'openspec'));
    save();
    analyze('--force');
    expect(fingerprint().inputsSha256).toBeUndefined();
    expect(analyze()).toContain('Analysis is up to date');
  } finally {
    rmSync(specs, { recursive: true, force: true });
  }
});
