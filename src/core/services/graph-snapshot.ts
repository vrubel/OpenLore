import type { EdgeStore } from './edge-store.js';
import type { FunctionNode, CallEdge, ClassNode, InheritanceEdge, SerializedCallGraph } from '../analyzer/call-graph.js';
import type { FunctionCfg } from '../analyzer/cfg.js';
import type { DecisionNode, DecisionAffectsEdge } from '../decisions/project.js';
import type { FileProvenance } from '../provenance/git-provenance.js';
import type { FileChangeCoupling, ChangeCouplingResult } from '../provenance/change-coupling.js';
import { generation, publishSnapshot, readSnapshot } from './graph-snapshot-io.js';

type Ranked = { node: FunctionNode; hub: boolean; entry: boolean; ord: number; hubOrd: number | null; entryOrd: number | null };
type Link = { edge: CallEdge; test: boolean };
type Overlay = { functionId: string; filePath: string; cfg: FunctionCfg };
type Tables = {
  nodes: Ranked[];
  edges: Link[];
  classes: ClassNode[];
  inheritance: InheritanceEdge[];
  overlays: Overlay[];
  decisions: DecisionNode[];
  affects: DecisionAffectsEdge[];
  provenance: FileProvenance[];
  coupling: FileChangeCoupling[];
  hashes: [string, string][];
  meta: [string, unknown][];
};

function empty(): Tables {
  return { nodes: [], edges: [], classes: [], inheritance: [], overlays: [], decisions: [],
    affects: [], provenance: [], coupling: [], hashes: [], meta: [] };
}

const internal = (r: Ranked) => !r.node.isTest && !r.node.isExternal;
const fileOf = (id: string) => id.split('::', 1)[0];
const byId = (a: DecisionNode, b: DecisionNode) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const unique = (values: string[]) => [...new Set(values)];
function matches(files: string[], path: string) {
  const b = path.replace(/^\/+/, '');
  return files.some(f => {
    const a = f.replace(/^\/+/, '');
    return a && (a === b || a.endsWith('/' + b) || b.endsWith('/' + a));
  });
}

function merged<T>(old: T[], next: T[], key: (r: T) => string) {
  const items = new Map(old.map(r => [key(r), r]));
  for (const row of next) items.set(key(row), row);
  return [...items.values()];
}

export class GraphSnapshot implements EdgeStore {
  readonly wasReset = false;
  readonly readOnlyUnusable = false;
  private version?: string;
  private tables = empty();
  private depth = 0;
  private closed = false;
  private index?: { nodes: Ranked[]; ids: Map<string, Ranked> };
  constructor(private readonly path: string, private readonly readonlyMode: boolean, rebuild = false) {
    // A full analysis is also the recovery path for an unreadable old index.
    // Leave the previous generation visible right up to the first successful commit.
    if (rebuild && !readonlyMode) {
      this.version = generation(path);
      return;
    }
    this.refresh();
    // EdgeStore.open(...).close() establishes a valid, empty index for reindex.
    if (!this.version && !this.readonlyMode) this.version = publishSnapshot(path, undefined, this.tables);
  }

  private refresh() {
    if (this.closed) throw new Error('Graph snapshot closed');
    if (this.depth) return;
    const current = generation(this.path);
    if (!current && (this.readonlyMode || this.version)) throw new Error('Missing graph snapshot');
    if (current === this.version) return;
    const tables = empty();
    this.version = readSnapshot(this.path, (key, value) => {
      if (!Object.hasOwn(tables, key)) throw new Error('Unknown graph table');
      (tables[key as keyof Tables] as unknown[]).push(value);
    });
    this.tables = tables;
  }
  private get data() {
    this.refresh();
    return this.tables;
  }
  private get nodes() {
    const { nodes } = this.data;
    if (this.index?.nodes !== nodes) this.index = { nodes, ids: new Map(nodes.map(r => [r.node.id, r])) };
    return this.index.ids;
  }

  // Writers replace arrays, never mutate rows in a published generation. A
  // shallow copy therefore suffices even for rollback of a nested transaction.
  transaction(fn: () => void) {
    if (this.readonlyMode) throw new Error('Read-only graph snapshot');
    this.refresh();
    const previous = this.tables;
    this.tables = { ...previous };
    this.depth++;
    try {
      fn();
      if (this.depth === 1) this.version = publishSnapshot(this.path, this.version, this.tables);
    } catch (error) {
      this.tables = previous;
      throw error;
    } finally { this.depth--; }
  }
  private change(fn: (tables: Tables) => void) {
    if (this.depth) fn(this.tables);
    else this.transaction(() => fn(this.tables));
  }
  clearAll() { this.change(t => Object.assign(t, empty())); }
  close() { this.closed = true; this.tables = empty(); this.index = undefined; }

  getCallerFiles(file: string) {
    return unique(this.links(e => fileOf(e.calleeId) === file).map(e => fileOf(e.callerId)));
  }
  private links(keep: (e: CallEdge) => boolean) {
    return this.data.edges.filter(r => !r.test && keep(r.edge)).map(r => r.edge);
  }
  getEdgesForFile(file: string) {
    return { outgoing: this.links(e => fileOf(e.callerId) === file), incoming: this.links(e => fileOf(e.calleeId) === file) };
  }
  getCallees(id: string) { return this.links(e => e.callerId === id); }
  getCallers(id: string) { return this.links(e => e.calleeId === id); }
  getExternalConsumers(name: string) { return this.links(e => e.confidence === 'external' && e.calleeName === name); }
  getExternalReferenceNames() { return unique(this.links(e => e.confidence === 'external').map(e => e.calleeName)); }
  getCalleesForIds(ids: string[]) {
    const wanted = new Set(ids);
    return this.links(e => wanted.has(e.callerId));
  }
  getCallersForIds(ids: string[]) {
    const wanted = new Set(ids);
    return this.links(e => wanted.has(e.calleeId));
  }
  deleteEdgesForFile(file: string) {
    this.change(t => { t.edges = t.edges.filter(r => r.test || (fileOf(r.edge.callerId) !== file && fileOf(r.edge.calleeId) !== file)); });
  }
  deleteOutgoingEdgesForFile(file: string) {
    this.change(t => { t.edges = t.edges.filter(r => r.test || fileOf(r.edge.callerId) !== file); });
  }
  insertEdges(edges: CallEdge[], isTest?: (e: CallEdge) => boolean) {
    this.change(t => { t.edges = t.edges.concat(edges.map(edge => ({ edge, test: !!isTest?.(edge) }))); });
  }
  insertInheritanceEdges(edges: InheritanceEdge[]) {
    this.change(t => { t.inheritance = t.inheritance.concat(edges); });
  }
  getNode(id: string) {
    const n = this.nodes.get(id)?.node;
    return n && !n.isTest ? n : null;
  }
  getNodesForFile(file: string) {
    return this.data.nodes.filter(r => !r.node.isTest && r.node.filePath === file).map(r => r.node);
  }
  getNodeByStableId(id: string) {
    const rows = this.data.nodes.filter(r => internal(r) && r.node.stableId === id);
    return rows.length === 1 ? rows[0].node : null;
  }
  getAllInternalNodes() { return this.data.nodes.filter(internal).map(r => r.node); }
  searchNodes(pattern: string, limit = 50) {
    const term = pattern.toLowerCase();
    return this.getAllInternalNodes().filter(n => n.name.toLowerCase().includes(term)).slice(0, limit);
  }
  getHubs(limit = 25) {
    return this.data.nodes.filter(r => internal(r) && r.hub).map(r => r.node).sort((a,b) => b.fanIn - a.fanIn).slice(0, limit);
  }
  getEntryPoints(limit = 50) {
    return this.data.nodes.filter(r => internal(r) && r.entry).map(r => r.node).sort((a,b) => b.fanOut - a.fanOut).slice(0, limit);
  }
  countNodes() { return this.data.nodes.filter(internal).length; }
  fileStats(files: string[]) {
    const wanted = new Set(files);
    return this.data.nodes.filter(r => internal(r) && wanted.has(r.node.filePath))
      .map(r => ({ file_path: r.node.filePath, is_hub: Number(r.hub), fan_in: r.node.fanIn }));
  }
  sourceRootRows() { return unique(this.getAllInternalNodes().map(n => n.filePath)).map(file_path => ({ file_path })); }
  deleteNodesForFile(file: string) {
    this.change(t => { t.nodes = t.nodes.filter(r => r.node.filePath !== file); });
  }
  replaceFileNodes(file: string, nodes: FunctionNode[]) {
    this.transaction(() => {
      const prev = new Map(this.data.nodes.filter(r => r.node.filePath === file).map(r => [r.node.id, r]));
      this.deleteNodesForFile(file);
      let ord = this.data.nodes.reduce((m,r) => Math.max(m,r.ord), 0);
      const ranked = (key: 'hubOrd' | 'entryOrd') => new Set([...prev.values()].filter(r => r[key] !== null).map(r => r.node.id));
      this.insertNodes(nodes, ranked('hubOrd'), ranked('entryOrd'), {
        nodeOrd: id => prev.get(id)?.ord ?? ++ord,
        hubOrd: id => prev.get(id)?.hubOrd ?? null,
        entryOrd: id => prev.get(id)?.entryOrd ?? null,
      });
    });
  }
  insertNodes(nodes: FunctionNode[], hubs?: Set<string>, entries?: Set<string>, order?: Parameters<EdgeStore['insertNodes']>[3]) {
    this.change(t => {
      let ord = t.nodes.reduce((m,r) => Math.max(m,r.ord), 0);
      const rows = nodes.map(node => ({
        node, hub: !!hubs?.has(node.id), entry: !!entries?.has(node.id), ord: order?.nodeOrd?.(node.id) ?? ++ord,
        hubOrd: order?.hubOrd?.(node.id) ?? null, entryOrd: order?.entryOrd?.(node.id) ?? null,
      }));
      t.nodes = merged(t.nodes, rows, r => r.node.id).sort((a, b) => a.ord - b.ord);
    });
  }

  getCfg(id: string) { return this.data.overlays.find(r => r.functionId === id)?.cfg ?? null; }
  hasCfgOverlay() { return this.data.overlays.length > 0; }
  deleteCfgForFile(file: string) { this.change(t => { t.overlays = t.overlays.filter(r => r.filePath !== file); }); }
  insertCfgs(rows: Overlay[]) { this.change(t => { t.overlays = merged(t.overlays, rows, r => r.functionId); }); }
  getClass(id: string) { return this.data.classes.find(c => c.id === id) ?? null; }
  getClassesForFile(file: string) { return this.data.classes.filter(c => c.filePath === file); }
  deleteClassesForFile(file: string) { this.change(t => { t.classes = t.classes.filter(c => c.filePath !== file); }); }
  insertClasses(rows: ClassNode[]) { this.change(t => { t.classes = merged(t.classes, rows, r => r.id); }); }
  insertDecisions(nodes: DecisionNode[], edges: DecisionAffectsEdge[]) {
    this.change(t => { t.decisions = nodes.slice().sort(byId); t.affects = edges.slice(); });
  }
  getAllDecisions() { return this.data.decisions.slice(); }
  countDecisions() { return this.data.decisions.length; }
  getDecisionsForFiles(files: string[]) {
    const t = this.data;
    const ids = new Set(t.affects.filter(e => matches(files, e.filePath)).map(e => e.decisionNodeId));
    return t.decisions.filter(n => ids.has(n.id));
  }
  insertProvenance(records: FileProvenance[]) { this.change(t => { t.provenance = records.slice(); }); }
  countProvenance() { return this.data.provenance.length; }
  getProvenanceForFiles(files: string[]) { return this.data.provenance.filter(r => matches(files, r.filePath)); }
  insertChangeCoupling(result: ChangeCouplingResult) {
    this.change(t => {
      t.coupling = [...result.churn].map(([filePath, churn]) => ({ filePath, churn, coupledWith: result.coupling.get(filePath) ?? [] }));
    });
  }
  countChangeCoupling() { return this.data.coupling.length; }
  getChangeCouplingForFiles(files: string[]) { return this.data.coupling.filter(r => matches(files, r.filePath)); }
  getTopVolatile(limit = 20) {
    return this.data.coupling.slice().sort((a,b) => b.churn - a.churn || a.filePath.localeCompare(b.filePath)).slice(0, limit);
  }
  getFileHash(path: string) { return this.data.hashes.find(([k]) => k === path)?.[1] ?? null; }
  setFileHash(path: string, value: string) {
    this.change(t => { t.hashes = [...new Map(t.hashes).set(path, value)]; });
  }
  deleteFileHash(path: string) {
    this.change(t => { t.hashes = t.hashes.filter(([k]) => k !== path); });
  }
  getAllNodes() { return this.data.nodes.map(r => r.node); }
  getAllEdges() { return this.data.edges.map(r => r.edge); }
  getAllClasses() { return this.data.classes.slice(); }
  getAllInheritanceEdges() { return this.data.inheritance.slice(); }
  getGraphMeta<T>(key: string) { return (this.data.meta.find(([k]) => k === key)?.[1] ?? null) as T | null; }
  setGraphMeta(key: string, value: unknown) {
    this.change(t => { t.meta = [...new Map(t.meta).set(key, value)]; });
  }
  materializeCallGraph(): SerializedCallGraph | null {
    const t = this.data;
    if (!t.nodes.length) return null;
    const ranked = (key: 'hubOrd' | 'entryOrd') =>
      t.nodes.filter(r => r[key] !== null).sort((a,b) => a[key]! - b[key]!).map(r => r.node);
    const meta = new Map(t.meta);
    return {
      nodes: t.nodes.map(r => r.node), edges: t.edges.map(r => r.edge),
      classes: t.classes.slice(), inheritanceEdges: t.inheritance.slice(),
      hubFunctions: ranked('hubOrd'), entryPoints: ranked('entryOrd'),
      layerViolations: (meta.get('layerViolations') as SerializedCallGraph['layerViolations']) ?? [],
      stats: (meta.get('stats') as SerializedCallGraph['stats']) ?? { totalNodes: 0, totalEdges: 0, avgFanIn: 0, avgFanOut: 0 },
    };
  }
}
