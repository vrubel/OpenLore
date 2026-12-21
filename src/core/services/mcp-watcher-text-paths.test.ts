/**
 * Use the walker's repository key throughout a rebuild and later updates.
 * A backslash separates directories on Windows and belongs to the name on POSIX.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { toRepositoryPath } from '../analyzer/file-walker.js';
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
  const key = toRepositoryPath(name);
  const hits = async (term: string) => (await TextLineIndex.searchText(output, term)).map(hit => hit.filePath);
  mkdirSync(dirname(file), { recursive: true }); // a real directory on Windows
  writeFileSync(file, 'oldwordalpha\n');
  // The full analysis writes the walker's repository path.
  await TextLineIndex.build(output, [{ filePath: key, content: 'oldwordalpha\n' }], null);
  const watcher = new McpWatcher({ rootPath: root, outputPath: output, embed: false });
  await watcher.reindexDelta({ rebuild: { text: true } });
  expect(await hits('oldwordalpha')).toEqual([key]);

  writeFileSync(file, 'newwordbeta\n');
  await watcher.reindexDelta({ changed: [file], textOnly: new Set([file]) });
  expect(await hits('oldwordalpha')).toEqual([]);
  expect(await hits('newwordbeta')).toEqual([key]);

  rmSync(file);
  await watcher.reindexDelta({ deleted: [file], textOnly: new Set([file]) });
  expect(await hits('newwordbeta')).toEqual([]);
});
