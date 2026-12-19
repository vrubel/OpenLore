/**
 * Every writer of the text-line index must store a file under the same path
 * form, or a later update cannot replace the lines of an earlier one. The full
 * analysis, per-file updates and deletions use the native relative path, which
 * has "\" separators on Windows. Emulate that separator on any OS: on POSIX a
 * backslash is part of a file name, so the name below reads as the Windows path
 * docs\guide.md.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('node:path', async importOriginal => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual, default: { ...actual, sep: '\\' }, sep: '\\' };
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TextLineIndex } from '../analyzer/text-line-index.js';
import { McpWatcher } from './mcp-watcher.js';

let root: string, output: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ol-text-paths-'));
  output = join(root, '.openlore', 'analysis');
  mkdirSync(output, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('rebuilds the text index under the path form that later updates replace', async () => {
  const name = 'docs\\guide.md';
  const file = join(root, name);
  const hits = async (term: string) => (await TextLineIndex.searchText(output, term)).map(hit => hit.filePath);
  mkdirSync(dirname(file), { recursive: true }); // a real directory on Windows
  writeFileSync(file, 'oldwordalpha\n');
  // The full analysis writes the walker's relative path.
  await TextLineIndex.build(output, [{ filePath: name, content: 'oldwordalpha\n' }], null);
  const watcher = new McpWatcher({ rootPath: root, outputPath: output, embed: false });
  await watcher.reindexDelta({ rebuild: { text: true } });
  expect(await hits('oldwordalpha')).toEqual([name]);

  writeFileSync(file, 'newwordbeta\n');
  await watcher.reindexDelta({ changed: [file], textOnly: new Set([file]) });
  expect(await hits('oldwordalpha')).toEqual([]);
  expect(await hits('newwordbeta')).toEqual([name]);

  rmSync(file);
  await watcher.reindexDelta({ deleted: [file], textOnly: new Set([file]) });
  expect(await hits('newwordbeta')).toEqual([]);
});
