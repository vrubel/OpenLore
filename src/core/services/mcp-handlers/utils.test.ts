/**
 * Tests for MCP handler shared utilities:
 *   - validateDirectory
 *   - sanitizeMcpError
 *   - readCachedContext
 *   - isCacheFresh
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { openSync, ftruncateSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { vi } from 'vitest';
import { MAX_STRING_LENGTH } from '../../analyzer/artifact-json.js';
import {
  validateDirectory,
  sanitizeMcpError,
  safeJoin,
  readCachedContext,
  _resetContextCacheForTesting,
  isCacheFresh,
  computeProjectFingerprint,
  writeAnalysisFingerprint,
  transferInputsDigest,
  loadMappingIndex,
  clearMappingCache,
  specsForFile,
  functionsForDomain,
} from './utils.js';
import { EdgeStore } from '../edge-store.js';
import { logger } from '../../../utils/logger.js';
import {
  OPENLORE_DIR,
  OPENLORE_ANALYSIS_SUBDIR,
  ARTIFACT_LLM_CONTEXT,
  ARTIFACT_FINGERPRINT,
} from '../../../constants.js';

// ============================================================================
// validateDirectory
// ============================================================================

describe('validateDirectory', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-utils-test-'));
  });

  it('resolves and returns the absolute path for an existing directory', async () => {
    const result = await validateDirectory(tmpDir);
    expect(result).toBe(tmpDir);
  });

  it('throws when the path does not exist', async () => {
    await expect(validateDirectory(join(tmpDir, 'nonexistent'))).rejects.toThrow('Directory not found');
  });

  it('throws when the path is a file, not a directory', async () => {
    const filePath = join(tmpDir, 'file.txt');
    await writeFile(filePath, 'hello', 'utf-8');
    await expect(validateDirectory(filePath)).rejects.toThrow('Not a directory');
  });

  it('throws when directory parameter is empty string', async () => {
    await expect(validateDirectory('')).rejects.toThrow('directory parameter is required');
  });

  it('resolves a relative path to absolute', async () => {
    // Use process.cwd() which is definitely a valid directory
    const result = await validateDirectory('.');
    expect(result).toBe(process.cwd());
  });
});

// ============================================================================
// validateDirectory Logging
// ============================================================================

describe('validateDirectory logging', () => {
  let tmpDir: string;
  let debugSpy: ReturnType<typeof vi.spyOn>;
  let successSpy: ReturnType<typeof vi.spyOn>;
  let warningSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-utils-logging-test-'));
    debugSpy = vi.spyOn(logger, 'debug');
    successSpy = vi.spyOn(logger, 'success');
    warningSpy = vi.spyOn(logger, 'warning');
    errorSpy = vi.spyOn(logger, 'error');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs debug message on function entry', async () => {
    await validateDirectory(tmpDir);
    expect(debugSpy).toHaveBeenCalledWith(`Validating directory: ${tmpDir}`);
  });

  it('logs debug message for resolved path', async () => {
    await validateDirectory(tmpDir);
    expect(debugSpy).toHaveBeenCalledWith(`Resolved directory path: ${tmpDir}`);
  });

  it('logs success message on successful validation', async () => {
    await validateDirectory(tmpDir);
    expect(successSpy).toHaveBeenCalledWith(`Successfully validated directory: ${tmpDir}`);
  });

  it('logs warning message on invalid input', async () => {
    await expect(validateDirectory('')).rejects.toThrow('directory parameter is required');
    expect(warningSpy).toHaveBeenCalledWith(expect.stringContaining('directory parameter is required'));
  });

  it('logs error message when directory not found', async () => {
    await expect(validateDirectory(join(tmpDir, 'nonexistent'))).rejects.toThrow('Directory not found');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Directory not found'));
  });

  it('logs error message when path is not a directory', async () => {
    const filePath = join(tmpDir, 'file.txt');
    await writeFile(filePath, 'hello', 'utf-8');
    await expect(validateDirectory(filePath)).rejects.toThrow('Not a directory');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Not a directory'));
  });
});

// ============================================================================
// sanitizeMcpError
// ============================================================================

describe('sanitizeMcpError', () => {
  it('redacts Anthropic API keys (sk-ant-...)', () => {
    const msg = 'Failed: sk-ant-api03-AbCdEfGhIjKlMnOpQrSt-extra12345';
    expect(sanitizeMcpError(new Error(msg))).toContain('[REDACTED]');
    expect(sanitizeMcpError(new Error(msg))).not.toContain('sk-ant-api03-AbCdEfGhIjKlMnOpQrSt');
  });

  it('redacts OpenAI API keys (sk-...)', () => {
    const msg = 'Request failed: sk-ABCDE12345FGHIJ67890klmno';
    expect(sanitizeMcpError(new Error(msg))).toContain('[REDACTED]');
    expect(sanitizeMcpError(new Error(msg))).not.toContain('sk-ABCDE12345FGHIJ67890klmno');
  });

  it('redacts Bearer tokens', () => {
    const msg = 'Unauthorized: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abc';
    expect(sanitizeMcpError(new Error(msg))).toContain('Bearer [REDACTED]');
  });

  it('redacts api_key values', () => {
    const msg = 'Error: api_key=supersecretkey123';
    expect(sanitizeMcpError(new Error(msg))).toContain('[REDACTED]');
  });

  it('does NOT redact short strings that look like keys but are too short', () => {
    // sk-ant- keys need 10+ chars after the prefix
    const msg = 'sk-ant-abc';
    const result = sanitizeMcpError(new Error(msg));
    // Short key should not trigger redaction (length < 10 after prefix)
    expect(result).not.toContain('[REDACTED]');
  });

  it('accepts plain string errors', () => {
    const result = sanitizeMcpError('plain error message');
    expect(result).toBe('plain error message');
  });

  it('accepts non-Error objects', () => {
    const result = sanitizeMcpError({ toString: () => 'object error' });
    expect(result).toContain('object error');
  });

  it('leaves messages without secrets unchanged', () => {
    const msg = 'Something went wrong with the pipeline';
    expect(sanitizeMcpError(new Error(msg))).toBe(msg);
  });
});

// ============================================================================
// safeJoin
// ============================================================================

describe('safeJoin', () => {
  it('resolves a relative path within the project root', () => {
    const result = safeJoin('/projects/myapp', 'src/auth.ts');
    expect(result).toBe('/projects/myapp/src/auth.ts');
  });

  it('throws on path traversal via ../', () => {
    expect(() => safeJoin('/projects/myapp', '../../etc/passwd')).toThrow('Path traversal blocked');
  });

  it('throws on absolute path outside project root', () => {
    expect(() => safeJoin('/projects/myapp', '/etc/passwd')).toThrow('Path traversal blocked');
  });

  it('allows nested paths within project root', () => {
    const result = safeJoin('/projects/myapp', 'src/core/services/mcp-handlers/utils.ts');
    expect(result).toBe('/projects/myapp/src/core/services/mcp-handlers/utils.ts');
  });

  it('blocks traversal that starts within root but escapes', () => {
    expect(() => safeJoin('/projects/myapp', 'src/../../other/file.ts')).toThrow('Path traversal blocked');
  });
});

// ============================================================================
// readCachedContext
// ============================================================================

describe('readCachedContext', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-cache-test-'));
  });

  it('returns null when llm-context.json does not exist', async () => {
    const result = await readCachedContext(tmpDir);
    expect(result).toBeNull();
  });

  it('returns null when llm-context.json is malformed', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), 'not-json', 'utf-8');
    const result = await readCachedContext(tmpDir);
    expect(result).toBeNull();
  });

  it('rejects an artifact longer than the runtime string ceiling, without reading it', async () => {
    // The old 512 MiB cap sat 24 bytes ABOVE the longest string V8 can hold, so a
    // file in that window passed the size check and then blew up inside readFile
    // after ~1.3 s and ~590 MB RSS. A sparse file reproduces the window at zero
    // disk cost: apparent size only, no blocks allocated.
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const fd = openSync(join(dir, ARTIFACT_LLM_CONTEXT), 'w');
    ftruncateSync(fd, MAX_STRING_LENGTH + 12);  // inside the old cap, over the ceiling
    closeSync(fd);

    _resetContextCacheForTesting();
    const started = Date.now();
    expect(await readCachedContext(tmpDir)).toBeNull();
    // Decided from stat alone — no half-gigabyte read attempt behind it.
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('returns parsed LLMContext when file is valid', async () => {
    const ctx = {
      phase1_survey: { purpose: 'survey', files: [], estimatedTokens: 0 },
      phase2_deep: { purpose: 'deep', files: [], totalTokens: 0 },
      phase3_validation: { purpose: 'validation', files: [], totalTokens: 0 },
    };
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    const result = await readCachedContext(tmpDir);
    expect(result).toMatchObject({ phase1_survey: { purpose: 'survey' } });
  });

  it('attaches EdgeStore when call-graph.db is present', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = { phase1_survey: { purpose: '', files: [], totalTokens: 0 }, phase2_deep: { purpose: '', files: [], totalTokens: 0 }, phase3_validation: { purpose: '', files: [], totalTokens: 0 } };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    // Create an EdgeStore (schema init happens in constructor)
    EdgeStore.open(EdgeStore.dbPath(dir)).close();

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.edgeStore).toBeDefined();
    // Clean up
    _resetContextCacheForTesting();
  });

  it('edgeStore is absent when call-graph.db does not exist', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = { phase1_survey: { purpose: '', files: [], totalTokens: 0 }, phase2_deep: { purpose: '', files: [], totalTokens: 0 }, phase3_validation: { purpose: '', files: [], totalTokens: 0 } };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    // No call-graph.db created

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.edgeStore).toBeUndefined();
  });

  it('refuses to attach an EMPTY edge store when the JSON has production nodes (schema-bump guard)', async () => {
    // Reproduces the upgrade footgun: the JSON analysis still has graph nodes, but the
    // edge store DB was wiped by a SCHEMA_VERSION bump. Serving the empty store would
    // give silent empty results from analyze_impact/get_subgraph/get_change_coupling;
    // instead it must be withheld so those tools say "re-run analyze_codebase".
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = {
      phase1_survey: { purpose: '', files: [], totalTokens: 0 },
      phase2_deep: { purpose: '', files: [], totalTokens: 0 },
      phase3_validation: { purpose: '', files: [], totalTokens: 0 },
      callGraph: {
        nodes: [{ id: 'src/a.ts::foo', name: 'foo', filePath: 'src/a.ts', isExternal: false, isTest: false }],
        edges: [], classes: [], inheritanceEdges: [], hubFunctions: [], entryPoints: [], layerViolations: [],
        stats: { totalNodes: 1, totalEdges: 0, avgFanIn: 0, avgFanOut: 0 },
      },
    };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    EdgeStore.open(EdgeStore.dbPath(dir)).close(); // empty (current-version) store

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.edgeStore).toBeUndefined(); // withheld: empty store + JSON has prod nodes
  });

  it('normalizes missing callGraph nodes/edges to [] so graph handlers degrade, not throw', async () => {
    // A truncated/hand-edited artifact with `callGraph: {}` passes the handlers'
    // `!ctx.callGraph` guard and then throws on `cg.nodes.map(...)`. Normalize the
    // missing arrays to [] (preserving any other fields) so handlers return empty
    // rather than crashing.
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = {
      phase1_survey: { purpose: '', files: [], totalTokens: 0 },
      phase2_deep: { purpose: '', files: [], totalTokens: 0 },
      phase3_validation: { purpose: '', files: [], totalTokens: 0 },
      signatures: [{ path: 'a.ts', language: 'TypeScript', signatures: [] }],
      // Minimal callGraph carrying only entryPoints (a shape architecture-overview
      // reads) and NO nodes/edges arrays.
      callGraph: { entryPoints: [{ name: 'main' }] },
    };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.callGraph).toBeDefined();             // graph preserved (not dropped)
    expect(Array.isArray(result!.callGraph!.nodes)).toBe(true);  // missing nodes → []
    expect(result!.callGraph!.nodes).toHaveLength(0);
    expect(Array.isArray(result!.callGraph!.edges)).toBe(true);  // missing edges → []
    expect((result!.callGraph as { entryPoints?: unknown[] }).entryPoints).toHaveLength(1); // other fields kept
    expect(result!.signatures).toHaveLength(1);
  });

  it('drops a callGraph that is not even an object (scalar/array)', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = {
      phase1_survey: { purpose: '', files: [], totalTokens: 0 },
      phase2_deep: { purpose: '', files: [], totalTokens: 0 },
      phase3_validation: { purpose: '', files: [], totalTokens: 0 },
      callGraph: 'corrupt-scalar',
    };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.callGraph).toBeUndefined();
  });
});

// ============================================================================
// isCacheFresh
// ============================================================================

describe('isCacheFresh', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-freshness-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('binds offline reuse to effective analysis options and the checked out OpenSpec bytes', async () => {
    const settings = ['nodejs', './openspec', 100000, [], []];
    const a = join(tmpDir, 'a'), b = join(tmpDir, 'новое место');
    const file = join('openspec', 'specs', 'billing', 'spec.md');
    for (const root of [a, b]) {
      await mkdir(join(root, 'openspec', 'specs', 'billing'), { recursive: true });
      await writeFile(join(root, file), '# Test\n');
    }
    const digest = await transferInputsDigest(a, settings);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await transferInputsDigest(b, settings)).toEqual(digest);
    expect(await transferInputsDigest(b, ['nodejs', './openspec', 2, [], []])).not.toEqual(digest);
    await writeFile(join(b, file), 'version https://git-lfs.github.com/spec/v1\n');
    expect(await transferInputsDigest(b, settings)).not.toEqual(digest);
  });

  it('returns false when llm-context.json does not exist', async () => {
    const result = await isCacheFresh(tmpDir);
    expect(result).toBe(false);
  });

  it('rebuilds legacy, unknown, incomplete and corrupt fingerprints even with a new context', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), '{}', 'utf-8');
    expect(await isCacheFresh(tmpDir)).toBe(false);
    const hash = await computeProjectFingerprint(tmpDir);
    expect(hash).toBe('81aab6e71a9ea3a9c5dee8c9c8d6a69755f7cfc3099f555925556fa3ac9d919d');
    for (const raw of ['{', JSON.stringify({ hash }), JSON.stringify({ algorithm: 'unknown', hash })]) {
      await writeFile(join(dir, ARTIFACT_FINGERPRINT), raw);
      expect(await isCacheFresh(tmpDir)).toBe(false);
    }
    await writeAnalysisFingerprint(tmpDir, dir, 0, null);
    expect(await isCacheFresh(tmpDir)).toBe(false);
    await writeAnalysisFingerprint(tmpDir, dir, 0, hash);
    expect(await isCacheFresh(tmpDir)).toBe(true);
  });

  it('keeps the search metadata readable on large trees and checks the catch-up records separately', async () => {
    const { publishedAnalysisFingerprint } = await import('../../analyzer/vector-store.js');
    const { analysisBase } = await import('../../drift/reindex-state.js');
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const hash = 'c'.repeat(64);
    const sourceStamps = Array.from({ length: 3100 }, (_, i) => String(i).padStart(44, 'x'));
    await writeAnalysisFingerprint(tmpDir, dir, 3100, { hash, sourceStamps });
    expect(publishedAnalysisFingerprint(dir)).toBe(hash);
    expect((await analysisBase(dir)).sourceStamps).toEqual(sourceStamps);
    await writeFile(join(dir, 'source-stamps.json'), '{}');
    await expect(analysisBase(dir)).rejects.toThrow(/analyze --force/);
    expect(publishedAnalysisFingerprint(dir)).toBe(hash);
  });

  it('keeps a stable byte-level digest across roots and timestamps, independent of locale', async () => {
    const root = join(tmpDir, 'from');
    const moved = join(tmpDir, 'to');
    const output = join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(output, { recursive: true });
    await mkdir(join(root, 'под каталог'));
    await writeFile(join(root, 'под каталог', 'ёж.py'), Buffer.from([0xff, 0x0a]));
    await writeFile(join(root, 'a.js'), 'two');
    await writeFile(join(root, 'Z.ts'), 'one');
    // Portable format fixture shared with the external snapshot reader.
    const hash = await computeProjectFingerprint(root);
    expect(hash).toBe('3d8e30a4140613eb2cb041361283c2c91dfbfa2309db1c29bb69b09bbe2bc3e1');
    await writeAnalysisFingerprint(root, output, 3, hash);
    await rename(root, moved);
    const file = join(moved, 'a.js');
    const then = new Date('2001-01-01T00:00:00Z');
    await utimes(file, then, then);
    expect(await isCacheFresh(moved)).toBe(true);

    await writeFile(file, 'ten'); // same byte count, same mtime
    await utimes(file, then, then);
    expect(await isCacheFresh(moved)).toBe(false);
    await writeFile(file, 'two');
    expect(await isCacheFresh(moved)).toBe(true);
    await rename(file, join(moved, 'b.js'));
    expect(await isCacheFresh(moved)).toBe(false);
  });

  it('checks a custom output against its own analysis, independently of the default one', async () => {
    const dir = join(tmpDir, 'custom');
    await mkdir(dir);
    await writeAnalysisFingerprint(tmpDir, dir, 0, await computeProjectFingerprint(tmpDir));
    expect(await isCacheFresh(tmpDir, dir)).toBe(true);
    expect(await isCacheFresh(tmpDir)).toBe(false);
    expect(await isCacheFresh(join(tmpDir, 'absent'), dir)).toBe(false);
  });

  it('rebuilds a legacy analysis via MCP and keeps a reindex delta distinct from a full analysis', async () => {
    const { handleAnalyzeCodebase } = await import('./analysis.js');
    const { McpWatcher } = await import('../mcp-watcher.js');
    const { addRepo, evaluateRepoState } = await import('../../federation/registry.js');
    const root = join(tmpDir, 'repo');
    const home = join(tmpDir, 'home');
    const output = join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    const source = join(root, 'app.ts');
    await mkdir(output, { recursive: true });
    await mkdir(home);
    await writeFile(source, 'export function one() { return 1; }\n');
    await writeFile(join(output, ARTIFACT_LLM_CONTEXT), '{}');
    await writeFile(join(output, ARTIFACT_FINGERPRINT), JSON.stringify({ hash: '0'.repeat(64) }));
    const watcher = new McpWatcher({ rootPath: root, outputPath: output, embed: false });
    try {
      expect((await handleAnalyzeCodebase(root, false)).stats).toBeDefined();
      const { entry } = addRepo(home, root);
      expect(entry.fingerprint).toBe(await computeProjectFingerprint(root));
      expect(evaluateRepoState(entry)).toBe('indexed');
      expect((await handleAnalyzeCodebase(root, false)).cached).toBe(true);

      await writeFile(source, 'export function two() { return 2; }\n');
      await watcher.reindexDelta({ changed: [source] });
      expect(await isCacheFresh(root)).toBe(false);
      expect((await handleAnalyzeCodebase(root, false)).stats).toBeDefined();
      expect(await isCacheFresh(root)).toBe(true);
      expect(evaluateRepoState(entry)).toBe('stale');
      expect(evaluateRepoState(addRepo(home, root).entry)).toBe('indexed');
    } finally {
      await watcher.stop();
      _resetContextCacheForTesting();
    }
  }, 30_000);

  it('stays fresh when only OpenLore-managed dirs (.openlore-live-cache) churn', async () => {
    // Regression: the fingerprint must exclude OpenLore's own scratch/fixture
    // caches. Refreshing a cloned fixture must not flap the content hash, or
    // isCacheFresh forces a needless re-analysis every time the live-data tools run.
    const userSrc = join(tmpDir, 'src');
    await mkdir(userSrc, { recursive: true });
    await writeFile(join(userSrc, 'app.ts'), 'export const x = 1;\n', 'utf-8');
    const analysisDir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(analysisDir, { recursive: true });
    await writeFile(join(analysisDir, ARTIFACT_LLM_CONTEXT), '{}', 'utf-8');

    // Pin the fingerprint as analyze would, then refresh a live-cache fixture.
    const before = await computeProjectFingerprint(tmpDir);
    await writeAnalysisFingerprint(tmpDir, analysisDir, 1, before);
    const liveCache = join(tmpDir, '.openlore-live-cache', 'go-pkg-errors@abc');
    await mkdir(liveCache, { recursive: true });
    await writeFile(join(liveCache, 'errors.go'), 'package errors\nfunc New() {}\n', 'utf-8');

    expect(await computeProjectFingerprint(tmpDir)).toBe(before);
    expect(await isCacheFresh(tmpDir)).toBe(true);

    // Sanity: a real user-source change DOES flap the hash AND invalidate the cache —
    // the exclusion suppresses only OpenLore's own churn, never the user's edits.
    await writeFile(join(userSrc, 'app.ts'), 'export const x = 2;\nexport const y = 3;\n', 'utf-8');
    expect(await computeProjectFingerprint(tmpDir)).not.toBe(before);
    expect(await isCacheFresh(tmpDir)).toBe(false);
  });
});

// ============================================================================
// loadMappingIndex
// ============================================================================

describe('loadMappingIndex', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-mapping-test-'));
  });

  it('returns null when mapping.json does not exist', async () => {
    const result = await loadMappingIndex(tmpDir);
    expect(result).toBeNull();
  });

  it('returns indexed MappingIndex when mapping.json is valid', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    const mappingData = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
            { name: '*', file: 'src/auth.ts', line: 0, kind: 'wildcard', confidence: 'low' },
          ],
        },
      ],
    };
    await writeFile(join(dir, 'mapping.json'), JSON.stringify(mappingData), 'utf-8');

    const result = await loadMappingIndex(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.entries).toHaveLength(1);
    expect(result!.byDomain.has('auth')).toBe(true);
    expect(result!.byFile.has('src/auth.ts')).toBe(true);
  });

  it('returns null when mapping.json is malformed JSON', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mapping.json'), 'not valid json', 'utf-8');
    const result = await loadMappingIndex(tmpDir);
    expect(result).toBeNull();
  });

  it('caches results and returns cached value on subsequent calls', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    const mappingData = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir, 'mapping.json'), JSON.stringify(mappingData), 'utf-8');

    // First call - should read from disk
    const result1 = await loadMappingIndex(tmpDir);
    expect(result1).not.toBeNull();
    
    // Second call - should return cached result
    const result2 = await loadMappingIndex(tmpDir);
    expect(result2).not.toBeNull();
    
    // Both results should be the same object (cached)
    expect(result2).toBe(result1);
  });

  it('caches different directories separately', async () => {
    const dir1 = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir1, { recursive: true });
    const mappingData1 = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir1, 'mapping.json'), JSON.stringify(mappingData1), 'utf-8');

    const dir2 = join(tmpDir, 'other', '.openlore', 'analysis');
    await mkdir(dir2, { recursive: true });
    const mappingData2 = {
      mappings: [
        {
          requirement: 'Payment processing',
          domain: 'payments',
          specFile: 'openspec/specs/payments/spec.md',
          functions: [
            { name: 'processPayment', file: 'src/payments.ts', line: 20, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir2, 'mapping.json'), JSON.stringify(mappingData2), 'utf-8');

    // Load both indices
    const result1 = await loadMappingIndex(tmpDir);
    const result2 = await loadMappingIndex(join(tmpDir, 'other'));
    
    expect(result1).not.toBeNull();
    expect(result2).not.toBeNull();
    
    // Results should be different objects (different directories)
    expect(result2).not.toBe(result1);
    
    // But each should be cached for their respective directory
    const result1Cached = await loadMappingIndex(tmpDir);
    const result2Cached = await loadMappingIndex(join(tmpDir, 'other'));
    
    expect(result1Cached).toBe(result1);
    expect(result2Cached).toBe(result2);
  });
});

// ============================================================================
// clearMappingCache
// ============================================================================

describe('clearMappingCache', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-cache-clear-test-'));
  });

  it('clears the mapping cache', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    const mappingData = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir, 'mapping.json'), JSON.stringify(mappingData), 'utf-8');

    // Load and cache the index
    const result1 = await loadMappingIndex(tmpDir);
    expect(result1).not.toBeNull();
    
    // Verify it's cached
    const result2 = await loadMappingIndex(tmpDir);
    expect(result2).toBe(result1);
    
    // Clear the cache
    clearMappingCache();
    
    // Next call should not return the cached result
    const result3 = await loadMappingIndex(tmpDir);
    expect(result3).not.toBe(result1);
    expect(result3).not.toBeNull(); // Should still load from disk
  });
});

// ============================================================================
// specsForFile / functionsForDomain
// ============================================================================

describe('specsForFile', () => {
  it('returns empty array when file has no mapping entries', () => {
    const index = { byFile: new Map(), byDomain: new Map(), entries: [] };
    expect(specsForFile(index, 'src/foo.ts')).toEqual([]);
  });

  it('returns spec entries for a file', () => {
    const entry = {
      requirement: 'Login',
      service: '',
      domain: 'auth',
      specFile: 'openspec/specs/auth/spec.md',
      functions: [],
    };
    const byFile = new Map([['src/auth.ts', [entry]]]);
    const index = { byFile, byDomain: new Map(), entries: [entry] };
    const specs = specsForFile(index, 'src/auth.ts');
    expect(specs).toHaveLength(1);
    expect(specs[0].domain).toBe('auth');
    expect(specs[0].requirement).toBe('Login');
  });

  it('deduplicates entries with same domain+requirement', () => {
    const entry = { requirement: 'Login', service: '', domain: 'auth', specFile: 'auth.md', functions: [] };
    const byFile = new Map([['src/auth.ts', [entry, entry]]]);
    const index = { byFile, byDomain: new Map(), entries: [entry] };
    const specs = specsForFile(index, 'src/auth.ts');
    expect(specs).toHaveLength(1);
  });
});

describe('functionsForDomain', () => {
  it('returns empty array when domain has no entries', () => {
    const index = { byFile: new Map(), byDomain: new Map(), entries: [] };
    expect(functionsForDomain(index, 'unknown')).toEqual([]);
  });

  it('returns functions for a domain, skipping wildcard entries', () => {
    const entry = {
      requirement: 'Auth flow',
      service: '',
      domain: 'auth',
      specFile: 'auth.md',
      functions: [
        { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
        { name: '*', file: 'src/auth.ts', line: 0, kind: 'wildcard', confidence: 'low' },
      ],
    };
    const byDomain = new Map([['auth', [entry]]]);
    const index = { byFile: new Map(), byDomain, entries: [entry] };
    const fns = functionsForDomain(index, 'auth');
    expect(fns).toHaveLength(1);
    expect(fns[0].name).toBe('login');
    expect(fns[0].requirement).toBe('Auth flow');
  });
});
