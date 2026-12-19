import { afterEach, beforeEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PENDING_FILE, REINDEX_STATE_FILE, rememberDelta, writeState } from './reindex-state.js';

let root: string, output: string;
const commit = 'a'.repeat(40);
const pending = () => join(output, PENDING_FILE);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ol-reindex-state-'));
  output = join(root, '.openlore', 'analysis');
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, 'fingerprint.json'), JSON.stringify({ commit, computedAt: 'analysis-1' }));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('keeps paths a watcher recorded while reindex was running', async () => {
  // reindex records its own delta first, then a watcher adds another edit.
  await rememberDelta(root, output, [join(root, 'a.ts')]);
  await rememberDelta(root, output, [join(root, 'b.ts')]);
  await writeState(output, REINDEX_STATE_FILE, { baseRef: commit, analysis: 'analysis-1', incremental: true }, ['a.ts']);
  expect(JSON.parse(readFileSync(pending(), 'utf8'))).toMatchObject({ dirty: ['b.ts'], analysis: 'analysis-1' });
  await writeState(output, REINDEX_STATE_FILE, { baseRef: commit, analysis: 'analysis-1', incremental: true }, ['b.ts']);
  expect(existsSync(pending())).toBe(false);
});

it('carries rebuild flags when a watcher records another path', async () => {
  writeFileSync(pending(), JSON.stringify({
    baseRef: commit, analysis: 'analysis-1', searchRebuildRequired: true, ignoreRulesSha256: 'f'.repeat(64),
  }));
  await rememberDelta(root, output, [join(root, 'c.ts')]);
  expect(JSON.parse(readFileSync(pending(), 'utf8'))).toMatchObject({
    dirty: ['c.ts'], searchRebuildRequired: true, ignoreRulesSha256: 'f'.repeat(64),
  });
});
