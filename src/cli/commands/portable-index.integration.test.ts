import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCacheFresh } from '../../core/services/mcp-handlers/utils.js';

// Separate CLI processes, a fresh Git clone and no access to the original
// absolute directory. The consumer gets only the completed analysis directory.
it('navigates and updates a relocated index like a clean build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'portable-analysis-'));
  const original = join(root, 'producer');
  const receiver = join(root, 'Новый путь');
  const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1', EMBED_BASE_URL: '', EMBED_MODEL: '', QDRANT_URL: '' };
  const cli = fileURLToPath(new URL('../index.ts', import.meta.url));
  const run = (cwd: string, ...args: string[]) => execFileSync(process.execPath,
    ['--import', import.meta.resolve('tsx'), cli, ...args], { cwd, encoding: 'utf8', env, stdio: 'pipe' });
  const git = (cwd: string, ...args: string[]) => execFileSync('git',
    ['-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', ...args], { cwd, env, stdio: 'pipe' });
  const graph = () => {
    const data = readFileSync(join(receiver, '.openlore/analysis/dependency-graph.json'), 'utf8');
    expect(data).not.toContain('producer');
    expect(data).not.toContain('Новый путь');
    return JSON.parse(data).nodes.map((node: { id: string }) => node.id).sort();
  };
  const results = (cwd: string, task: string) => JSON.parse(run(cwd, 'orient', '--json', '--task', task))
    .relevantFunctions.map((f: { name: string; filePath: string }) => f.filePath + ':' + f.name);
  // Incremental writes invalidate the mined vocabulary until the next full
  // analysis. Compare the same lexical retrieval mode across both builds.
  const initialize = (cwd: string) => {
    run(cwd, 'init', '--force');
    const path = join(cwd, '.openlore/config.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...config, retrieval: { vocabularyExpansion: false } }));
  };
  const analyze = (cwd: string) => run(cwd, 'analyze', '--force', '--no-embed');
  const update = () => JSON.parse(run(receiver, 'reindex', '--no-embed', '--json'));
  try {
    mkdirSync(original);
    git(original, 'init', '-q', '-b', 'main');
    writeFileSync(join(original, 'package.json'), '{"name":"transfer-demo","type":"module"}\n');
    writeFileSync(join(original, 'entry.ts'), "import { invoiceTotal } from './billing';\nexport const preview = () => invoiceTotal(2);\n");
    writeFileSync(join(original, 'billing.ts'), 'export function invoiceTotal(x: number) { return x * 5; }\n');
    writeFileSync(join(original, '.gitignore'), '.openlore/\n');
    git(original, 'add', '.');
    git(original, 'commit', '-qm', 'Исходное состояние');
    initialize(original);
    analyze(original);
    const before = results(original, 'invoiceTotal');
    expect(before).toContain('billing.ts:invoiceTotal');
    git(root, 'clone', '-q', '--no-local', original, receiver);
    initialize(receiver);
    cpSync(join(original, '.openlore/analysis'), join(receiver, '.openlore/analysis'), { recursive: true });
    renameSync(original, join(root, 'offline'));
    utimesSync(join(receiver, 'entry.ts'), 1000, 1000);
    expect(await isCacheFresh(receiver)).toBe(true);
    expect(results(receiver, 'invoiceTotal')).toEqual(before);
    // Git treats this checkout as clean even with different bytes.
    git(receiver, 'config', 'core.autocrlf', 'true');
    const entry = join(receiver, 'entry.ts');
    rmSync(entry);
    git(receiver, 'checkout-index', '-u', '--', 'entry.ts');
    expect(readFileSync(entry, 'utf8')).toContain('\r\n');
    expect(git(receiver, 'status', '--porcelain', '--', 'entry.ts').toString()).toBe('');
    // Git does not report the file, so the first update finds it by its bytes
    // and re-indexes it instead of refusing.
    expect(update()).toMatchObject({ changed: 1, deleted: 0 });
    expect(results(receiver, 'invoiceTotal')).toEqual(before);
    writeFileSync(join(receiver, 'local.ts'), 'export const local = 1;\n');
    expect(update()).toMatchObject({ changed: 1, deleted: 0 });
    rmSync(join(receiver, 'local.ts'));
    git(receiver, 'config', 'core.autocrlf', 'false');
    rmSync(entry);
    git(receiver, 'checkout-index', '-u', '--', 'entry.ts');
    expect(update()).toMatchObject({ changed: 0, deleted: 1 });
    expect(update()).toMatchObject({ changed: 0, deleted: 0, upToDate: true });
    const ids = graph();
    writeFileSync(join(receiver, 'billing.ts'), 'export function invoiceDiscount(x: number) { return x * 3; }\n');
    expect(await isCacheFresh(receiver)).toBe(false);
    expect(update()).toMatchObject({ changed: 1, deleted: 0 });
    expect(graph()).toEqual(ids);
    const hit = results(receiver, 'invoiceDiscount');
    expect(hit).toContain('billing.ts:invoiceDiscount');
    expect(results(receiver, 'invoiceTotal')).not.toContain('billing.ts:invoiceTotal');
    git(receiver, 'mv', 'billing.ts', 'prices.ts');
    expect(update()).toMatchObject({ changed: 1, deleted: 1 });
    const renamed = results(receiver, 'invoiceDiscount');
    expect(renamed).toContain('prices.ts:invoiceDiscount');
    expect(renamed).not.toContain('billing.ts:invoiceDiscount');
    const movedIds = graph();
    for (const marker of ['reindex-pending.json', 'reindex-state.json']) {
      writeFileSync(join(receiver, '.openlore/analysis', marker), '{');
    }
    expect(update).toThrow(/analyze --force/);
    analyze(receiver);
    expect(await isCacheFresh(receiver)).toBe(true);
    expect(results(receiver, 'invoiceDiscount')).toEqual(renamed);
    expect(graph()).toEqual(movedIds);
    git(receiver, 'reset', '--hard', 'HEAD');
    update();
    expect(results(receiver, 'invoiceTotal')).toContain('billing.ts:invoiceTotal');
    expect(graph()).toEqual(ids);
    expect(await isCacheFresh(receiver)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
