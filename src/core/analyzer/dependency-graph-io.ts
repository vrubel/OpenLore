/**
 * The analyzer and the import resolver use native absolute file IDs in memory.
 * The artifact uses repository-relative IDs with '/' separators everywhere,
 * including the nested references outside nodes and edges.
 */
import { posix, resolve, sep } from 'node:path';
import type { DependencyGraphResult, DependencyNode, FileCluster } from './dependency-graph.js';

type StoredFile = Omit<DependencyNode['file'], 'absolutePath'> & { absolutePath?: string };
type StoredNode = Omit<DependencyNode, 'file'> & { file: StoredFile };
type StoredGraph = Omit<DependencyGraphResult, 'nodes'> & { nodes: StoredNode[] };

const slashes = (value: string) => value.replace(/\\/g, '/');
type NodePaths = { id?: string; file?: { path?: string; absolutePath?: string } };
const windowsAbsolute = (path?: string) => !!path && /^(?:[a-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/i.test(path);

// A backslash alone is not evidence of Windows. Portable IDs and POSIX file
// names may contain literal backslashes, even alongside a nested path a/b.
function windowsNode(node: NodePaths): boolean {
  return windowsAbsolute(node.file?.absolutePath)
    || (node.id !== node.file?.path && windowsAbsolute(node.id));
}

/** Also used by readers that only need file.path from a partial graph. */
export function dependencyFilePath(node: NodePaths): string | undefined {
  const path = node.file?.path;
  return path && windowsNode(node) ? slashes(path) : path;
}

export class IncompatibleDependencyPathError extends Error {}

function relativeFile(path: string, root: string): string {
  // Old watcher artifacts may only have an ID under the current root. For a
  // graph copied from another machine, file.path is the authoritative key.
  if (sep === '\\' && path.includes('\\')) {
    throw new IncompatibleDependencyPathError('Windows cannot represent a POSIX filename containing a literal backslash. Rename the file before transferring the index.');
  }
  const name = posix.normalize(path);
  const rel = name.startsWith(root) ? name.slice(root.length) : name;
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || rel.startsWith('/') ||
      (sep === '\\' && /^[A-Za-z]:/.test(rel))) {
    throw new Error('Dependency graph contains a non-project file ID. Re-run openlore analyze --force.');
  }
  return rel;
}

function remap(graph: StoredGraph, rootPath: string, local: true): DependencyGraphResult;
function remap(graph: StoredGraph, rootPath: string, local: false): StoredGraph;
function remap(graph: StoredGraph, rootPath: string, local: boolean): StoredGraph {
  const absoluteRoot = resolve(rootPath);
  const root = (sep === '\\' ? slashes(absoluteRoot) : absoluteRoot).replace(/\/?$/, '/');
  const windowsIds = new Set<string>();
  const ids = new Map<string, string>();
  const nodes = new Map<string, StoredNode>();
  // A sparse duplicate written after a move can have no imports at all.
  // Only supersede the previous source when a replacement edge set exists.
  const withImports = new Set((graph.edges ?? []).filter(edge => !edge.httpEdge && !edge.isCallEdge).map(edge => edge.source));
  const superseded = new Set<string>();
  const original = new Map<string, string>();

  for (const node of graph.nodes ?? []) {
    const windows = windowsNode(node);
    const path = node.file?.path || node.id;
    const rel = relativeFile(windows ? slashes(path) : path, root);
    const id = local ? resolve(rootPath, rel) : rel;
    const file = { ...node.file, path: rel };
    if (local) file.absolutePath = id;
    else delete file.absolutePath;
    if (windows && file.directory) file.directory = slashes(file.directory);

    // A pre-portability reindex could append a sparse second node in a new
    // checkout. Keep the analyzed metadata and the latest outgoing imports.
    const previous = nodes.get(id);
    const earlier = original.get(id);
    if (withImports.has(node.id)) {
      if (earlier && earlier !== node.id) superseded.add(earlier);
      original.set(id, node.id);
    }
    const next = previous ?? { ...node, id, file };
    if (windows && next.cluster) next.cluster = { ...next.cluster, name: slashes(next.cluster.name) };
    nodes.set(id, next);
    for (const alias of [node.id, node.file?.absolutePath, node.file?.path, rel]) {
      if (!alias) continue;
      ids.set(alias, id);
      if (windows) {
        windowsIds.add(alias);
        ids.set(slashes(alias), id);
      }
    }
  }

  const ref = (id: string) => ids.get(id) ?? (windowsAbsolute(id) ? ids.get(slashes(id)) : undefined);
  const edges = [];
  for (const edge of graph.edges ?? []) {
    const source = ref(edge.source);
    const target = ref(edge.target);
    if (!source || !target) continue;
    if (superseded.has(edge.source) && !edge.httpEdge && !edge.isCallEdge) continue;
    const next = { ...edge, source, target };
    // URL paths and route patterns are source data, not file IDs.
    const http = edge.httpEdge;
    if (http) {
      next.httpEdge = {
        ...http, callerFile: source, handlerFile: target,
        call: { ...http.call, file: source },
        route: { ...http.route, file: target },
      };
    }
    edges.push(next);
  }

  // References to files removed by a watcher delta must not survive a save.
  const files = (list: string[]) => [...new Set(list.map(ref).filter((id): id is string => !!id))];
  const clusters = (list: FileCluster[]) => list.map(c => ({
    ...c, name: c.files.some(id => windowsIds.has(id)) ? slashes(c.name) : c.name, files: files(c.files),
  })).filter(c => c.files.length);
  const next = { ...graph, nodes: [...nodes.values()], edges };
  if (graph.clusters) next.clusters = clusters(graph.clusters);
  if (graph.structuralClusters) next.structuralClusters = clusters(graph.structuralClusters);
  if (graph.rankings) {
    next.rankings = { ...graph.rankings };
    for (const key of Object.keys(graph.rankings) as (keyof StoredGraph['rankings'])[]) {
      next.rankings[key] = files(graph.rankings[key]);
    }
  }
  // A cycle repeats its starting ID. Never deduplicate or truncate it.
  if (graph.cycles) next.cycles = graph.cycles.filter(c => c.every(ref)).map(c => c.map(id => ref(id)!));
  if (superseded.size) refreshGraphCounts(next);
  return next;
}

/** Encode without mutating the live graph used by generation and verification. */
export function encodeDependencyGraph(graph: StoredGraph, rootPath: string): StoredGraph {
  return remap(graph, rootPath, false);
}

export function hydrateDependencyGraph(graph: StoredGraph, rootPath: string): DependencyGraphResult;
export function hydrateDependencyGraph(graph: StoredGraph | null, rootPath: string): DependencyGraphResult | null;
export function hydrateDependencyGraph(graph: StoredGraph | null, rootPath: string): DependencyGraphResult | null {
  if (!graph) return null;
  // Older API clients also pass summaries (statistics only) through this
  // loader. With no node IDs there is nothing to rebase.
  if (!graph.nodes?.length || graph.nodes.every(n => !n.id)) return graph as DependencyGraphResult;
  return remap(graph, rootPath, true);
}

export function parseDependencyGraph(raw: string, rootPath: string): DependencyGraphResult {
  const graph = JSON.parse(raw) as StoredGraph;
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.edges)) {
    throw new Error('Invalid dependency graph. Re-run openlore analyze --force.');
  }
  return hydrateDependencyGraph(graph, rootPath);
}

/** Cheap counts for a patched graph. PageRank and clustering remain full-build work. */
export function refreshGraphCounts(graph: StoredGraph): void {
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    outgoing.set(node.id, new Set());
    incoming.set(node.id, new Set());
  }
  let httpEdgeCount = 0;
  let importEdgeCount = 0;
  let totalDegree = 0;
  for (const edge of graph.edges) {
    outgoing.get(edge.source)?.add(edge.target);
    incoming.get(edge.target)?.add(edge.source);
    if (edge.httpEdge) httpEdgeCount++;
    else if (!edge.isCallEdge) importEdgeCount++;
  }
  for (const node of graph.nodes) {
    const outDegree = outgoing.get(node.id)!.size;
    const inDegree = incoming.get(node.id)!.size;
    node.metrics = { ...node.metrics, outDegree, inDegree };
    totalDegree += inDegree + outDegree;
  }
  if (!graph.statistics) return;
  const nodeCount = graph.nodes.length;
  const edgeCount = graph.edges.length;
  graph.statistics = {
    ...graph.statistics, nodeCount, edgeCount, httpEdgeCount,
    importEdgeCount,
    avgDegree: nodeCount ? totalDegree / nodeCount : 0,
    density: nodeCount > 1 ? edgeCount / (nodeCount * (nodeCount - 1)) : 0,
    clusterCount: graph.clusters?.length ?? 0,
    structuralClusterCount: graph.structuralClusters?.length ?? 0,
    cycleCount: graph.cycles?.length ?? 0,
  };
}
