import { mkdir, mkdtemp, readdir, rm, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openloreAnalyze } from './analyze.js';
import { openloreRun } from './run.js';

describe('openloreRun dry run', () => {
  let rootPath: string | undefined;

  afterEach(async () => {
    if (rootPath) await rm(rootPath, { recursive: true, force: true });
  });

  it('leaves a fresh project tree byte-for-byte unchanged', async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'openlore-run-dry-'));
    const before = await readdir(rootPath, { recursive: true });

    const result = await openloreRun({ rootPath, dryRun: true });

    const after = await readdir(rootPath, { recursive: true });
    expect(result).toMatchObject({
      dryRun: true,
      plan: { init: true, analyze: true, generate: true },
      generation: { dryRun: true },
    });
    expect(before).toEqual([]);
    expect(after).toEqual(before);
  });

  it('decides reuse by source and settings regardless of artifact age, without republishing', async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'ol-run-cache-'));
    const output = join(rootPath, '.openlore', 'analysis');
    await mkdir(join(rootPath, '.openlore'));
    await writeFile(join(rootPath, '.openlore/config.json'), JSON.stringify({
      version: '1.0.0', projectType: 'nodejs', openspecPath: './openspec',
      analysis: { maxFiles: 77, includePatterns: [], excludePatterns: [] },
      generation: { provider: 'openai', model: 'gpt-4', domains: 'auto' },
      createdAt: new Date().toISOString(), lastRun: null,
    }));
    const source = join(rootPath, 'app.ts');
    await writeFile(source, 'export function one() { return 1; }');
    await openloreAnalyze({ rootPath });
    const proof = join(output, 'fingerprint.json');
    const before = await readFile(proof, 'utf8');
    const preview = (options = {}) => openloreRun({ rootPath, dryRun: true, ...options });
    const structure = join(output, 'repo-structure.json');
    await utimes(structure, 1, 1);
    expect(await preview()).toMatchObject({ plan: { analyze: false } });
    for (const override of [{ force: true }, { reanalyze: true }, { maxFiles: 1 }]) {
      expect(await preview(override)).toMatchObject({ plan: { analyze: true } });
    }
    await utimes(structure, new Date(), new Date());
    await writeFile(source, 'export function two() { return 2; }');
    expect(await preview()).toMatchObject({ plan: { analyze: true } });
    expect(await readFile(proof, 'utf8')).toBe(before);
  });
});
