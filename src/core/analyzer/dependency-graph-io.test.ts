import { join, resolve, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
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
      edges: [...legacy.edges, { source: a, target: b, importedNames: ['obsolete'] }],
    }), root);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes[0].metrics.pageRank).toBe(0.6);
    expect(graph.edges).toHaveLength(2);
    expect(graph.edges[1]).toMatchObject({ target: current, isCallEdge: true });
    graph.nodes = graph.nodes.slice(1);
    const stored = encodeDependencyGraph(graph, root);
    expect(stored.edges).toEqual([]);
    expect(stored.cycles).toEqual([]);
    expect(stored.rankings.byImportance).toEqual(['src/svc/rest.py']);
    expect(stored.clusters[0].files).toEqual(['src/svc/rest.py']);
    expect(stored.structuralClusters[0].files).toEqual(['src/svc/rest.py']);
  });

  it('does not turn an invalid relative path into a path outside the receiver', () => {
    const bad = { nodes: [{ id: a, file: { path: '..\\outside.ts' } }], edges: [] };
    expect(() => parseDependencyGraph(JSON.stringify(bad), root)).toThrow(/non-project/);
  });
});
