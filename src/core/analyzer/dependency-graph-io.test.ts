import { join, resolve, sep, win32 } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { encodeDependencyGraph, parseDependencyGraph } from './dependency-graph-io.js';

describe('portable dependency graph', () => {
  const root = resolve('recipient');
  const old = 'D:\\builds\\checkout';
  const a = win32.join(old, 'src', 'ui', 'api.ts');
  const b = win32.join(old, 'src', 'svc', 'rest.py');
  const legacy = {
    nodes: [a, b].map(id => ({
      id,
      file: { path: win32.relative(old, id), absolutePath: id, directory: win32.dirname(win32.relative(old, id)) },
      metrics: { pageRank: 0.6 }, cluster: { name: 'src\\ui' },
    })),
    edges: [{
      source: a, target: b,
      httpEdge: {
        callerFile: a, handlerFile: b, path: '/items',
        call: { file: a, url: '/api/items' }, route: { file: b, path: '/api/items' },
      },
    }, { source: b, target: a, isCallEdge: true }],
    clusters: [{ name: 'src\\ui', files: [a, b] }],
    structuralClusters: [{ name: 'src\\ui', files: [a, b] }],
    cycles: [[a, b, a]],
    rankings: { byImportance: [a, b], leafNodes: [b] },
    statistics: { nodeCount: 2, edgeCount: 2 },
  };

  it('rebinds Windows node IDs, HTTP references and all derived lists to the receiving checkout', () => {
    const graph = parseDependencyGraph(JSON.stringify(legacy), root);
    const localA = join(root, 'src', 'ui', 'api.ts');
    const localB = join(root, 'src', 'svc', 'rest.py');
    expect(graph.nodes[0]).toMatchObject({
      id: localA, file: { absolutePath: localA, directory: 'src/ui', path: 'src/ui/api.ts' },
    });
    expect(graph.edges[0]).toMatchObject({
      source: localA, target: localB,
      httpEdge: {
        callerFile: localA, handlerFile: localB,
        call: { file: localA, url: '/api/items' }, route: { file: localB, path: '/api/items' },
      },
    });

    const snapshot = JSON.stringify(graph);
    const stored = encodeDependencyGraph(graph, root);
    expect(JSON.stringify(graph)).toBe(snapshot);
    expect(JSON.stringify(stored)).not.toMatch(/absolutePath|builds|recipient|\\/);
    const paths = ['src/ui/api.ts', 'src/svc/rest.py'];
    expect(stored.nodes.map(n => n.id)).toEqual(paths);
    expect(stored.edges[0].httpEdge).toMatchObject({
      callerFile: paths[0], handlerFile: paths[1],
      call: { file: paths[0], url: '/api/items' }, route: { file: paths[1], path: '/api/items' },
    });
    expect(stored.clusters[0].files).toEqual(paths);
    expect(stored.structuralClusters[0].files).toEqual(paths);
    expect(stored.rankings.byImportance).toEqual(paths);
    expect(stored.cycles).toEqual([[...paths, paths[0]]]);
    expect(parseDependencyGraph(JSON.stringify(stored), root)).toEqual(graph);
  });

  it('repairs a previous mixed-root delta and drops deleted references on the next write', () => {
    const current = join(root, 'src', 'ui', 'api.ts');
    const graph = parseDependencyGraph(JSON.stringify({
      ...legacy,
      nodes: [...legacy.nodes, { id: current, file: { path: 'src/ui/api.ts', absolutePath: current } }],
      edges: [...legacy.edges, { source: a, target: b, importedNames: ['obsolete'] },
        { source: current, target: b, importedNames: ['replacement'] }],
    }), root);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes[0].metrics.pageRank).toBe(0.6);
    expect(graph.edges).toHaveLength(3);
    expect(graph.edges[2]).toMatchObject({ source: current, importedNames: ['replacement'] });
    expect(graph.edges[1]).toMatchObject({ target: current, isCallEdge: true });
    graph.nodes = graph.nodes.slice(1);
    const stored = encodeDependencyGraph(graph, root);
    expect(stored.edges).toEqual([]);
    expect(stored.cycles).toEqual([]);
    expect(stored.rankings.byImportance).toEqual(['src/svc/rest.py']);
    expect(stored.clusters[0].files).toEqual(['src/svc/rest.py']);
    expect(stored.structuralClusters[0].files).toEqual(['src/svc/rest.py']);
  });

  it('preserves imports when the newer node in another checkout has no edges', () => {
    const current = join(root, 'src', 'ui', 'api.ts');
    const graph = parseDependencyGraph(JSON.stringify({
      ...legacy,
      nodes: [...legacy.nodes, { id: current, file: { path: 'src/ui/api.ts', absolutePath: current } }],
      edges: [{ source: a, target: b, importedNames: ['invoice'] }],
    }), root);
    expect(graph.edges).toEqual([{ source: current, target: join(root, 'src/svc/rest.py'), importedNames: ['invoice'] }]);
  });

  it.skipIf(sep === '\\')('keeps POSIX backslashes distinct from separators through encode and rebase', () => {
    const names = ['src/a/b.ts', 'src/a\\b.ts', 'src/a\\b/file.ts', 'a:file.ts'];
    const source = resolve('original\\checkout');
    const ids = names.map(name => join(source, name));
    const graph = parseDependencyGraph(JSON.stringify({
      nodes: ids.map((id, i) => ({
        id, file: { path: names[i], absolutePath: id, directory: names[i].slice(0, names[i].lastIndexOf('/')) },
      })),
      edges: [{ source: ids[0], target: ids[1] }, { source: ids[1], target: ids[2] }],
      clusters: [{ name: 'src/a\\b', files: [ids[2]] }],
      cycles: [[ids[0], ids[1], ids[0]]], rankings: { byImportance: ids },
    }), source);
    const stored = encodeDependencyGraph(graph, source);
    expect(stored.nodes.map(n => n.id)).toEqual(names);
    expect(stored.nodes.map(n => n.file.path)).toEqual(names);
    expect(stored.nodes[2].file.directory).toEqual('src/a\\b');
    expect(stored.clusters[0]).toEqual({ name: 'src/a\\b', files: [names[2]] });
    expect(stored.rankings.byImportance).toEqual(names);
    expect(stored.cycles).toEqual([[names[0], names[1], names[0]]]);
    const copy = parseDependencyGraph(JSON.stringify(stored), root);
    const moved = names.map(name => join(root, name));
    expect(copy.nodes.map(n => n.file.absolutePath)).toEqual(moved);
    expect(copy.edges).toEqual([{ source: moved[0], target: moved[1] }, { source: moved[1], target: moved[2] }]);
    expect(encodeDependencyGraph(copy, root)).toEqual(stored);
  });

  it('recognizes a Windows UNC root in either the node ID or the old absolutePath', () => {
    const unc = '\\\\host\\share\\project\\src\\nested\\one.ts';
    const graph = parseDependencyGraph(JSON.stringify({
      nodes: [
        { id: unc, file: { path: 'src\\nested\\one.ts' } },
        { id: 'n2', file: { absolutePath: a, path: 'src\\ui\\api.ts' } },
      ],
      edges: [{ source: unc, target: 'n2' }],
    }), root);
    expect(graph.nodes.map(n => n.file.path)).toEqual(['src/nested/one.ts', 'src/ui/api.ts']);
    expect(graph.edges[0]).toEqual({ source: graph.nodes[0].id, target: graph.nodes[1].id });
  });

  it('refuses a literal POSIX backslash on Windows before two distinct IDs can collapse', async () => {
    vi.resetModules();
    vi.doMock('node:path', () => ({ ...win32, sep: '\\' }));
    try {
      const codec = await import('./dependency-graph-io.js');
      const raw = JSON.stringify({
        nodes: ['src/a/b.ts', 'src/a\\b.ts'].map(id => ({ id, file: { path: id } })),
        edges: [],
      });
      expect(() => codec.parseDependencyGraph(raw, old)).toThrow(/Windows.*literal backslash/);
      expect(codec.parseDependencyGraph(JSON.stringify(legacy), old).nodes[0].id).toBe(a);
    } finally {
      vi.doUnmock('node:path');
      vi.resetModules();
    }
  });

  it('does not turn an invalid relative path into a path outside the receiver', () => {
    const bad = { nodes: [{ id: a, file: { path: '..\\outside.ts' } }], edges: [] };
    expect(() => parseDependencyGraph(JSON.stringify(bad), root)).toThrow(/non-project/);
  });
});
