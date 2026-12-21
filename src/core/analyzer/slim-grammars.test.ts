import { it, expect, vi } from 'vitest';
import { CallGraphBuilder, serializeCallGraph } from './call-graph.js';

// The packaged CLI is also installed with npm ci --omit=optional.
vi.mock('tree-sitter', () => { throw new Error('no native parser'); });

it('keeps the Kotlin, Dart and Lua graphs together without native dependencies', async () => {
  const g = serializeCallGraph(await new CallGraphBuilder().build([
    { path: 's.lua', language: 'Lua', content: 'local function helper() end\nfunction boot() helper() end' },
    { path: 's.kt', language: 'Kotlin', content: 'fun greet() { println("ok") }' },
    { path: 's.dart', language: 'Dart', content: 'void main() { print("ok"); }' },
    { path: 'again.lua', language: 'Lua', content: 'function greetAgain() end' },
  ]));
  const ids = g.nodes.filter(n => !n.isExternal).map(n => n.id);
  expect(ids).toEqual(expect.arrayContaining([
    's.lua::helper', 's.lua::boot', 's.kt::greet', 's.dart::main', 'again.lua::greetAgain',
  ]));
  expect(g.edges.some(e => e.callerId === 's.lua::boot' && e.calleeId === 's.lua::helper')).toBe(true);
});
