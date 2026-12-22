import { createHash } from 'node:crypto';
import { graphRankings } from './graph-rankings.js';
import { HUB_THRESHOLD } from '../../constants.js';
import { isModuleCaller, MODULE_CALLER_NAME } from '../analyzer/call-graph-types.js';
import { isProjectedLanguage, isDeclarationEdgeKind } from '../analyzer/projected-language.js';
import { combineStaleFileCompositions, type StaleFileComposition } from '../analyzer/incremental-closure.js';
import { FACT_DIGEST_VERSION } from '../analyzer/fact-digest.js';
import { type EdgeStore, recordedEmptyGraph, SCHEMA_VERSION } from './edge-store.js';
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
  digests: { filePath: string; contentHash: string; digest?: string; stamp: string; version: number }[];
  facts: { filePath: string; contentHash: string; stamp: string; facts: string }[];
  stale: { file: string; at: number; composition?: StaleFileComposition }[];
  meta: [string, unknown][];
};

function empty(): Tables {
  return { nodes: [], edges: [], classes: [], inheritance: [], overlays: [], decisions: [],
    affects: [], provenance: [], coupling: [], hashes: [], meta: [], facts: [], digests: [], stale: [] };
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
  readonly notReady = null;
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
  async transactionAsync<T>(fn: () => Promise<T>): Promise<T> {
    if (this.readonlyMode) throw new Error('Read-only graph snapshot');
    this.refresh();
    const previous = this.tables;
    this.tables = { ...previous };
    this.depth++;
    try {
      const value = await fn();
      if (this.depth === 1) this.version = publishSnapshot(this.path, this.version, this.tables);
      return value;
    } catch (error) {
      this.tables = previous;
      throw error;
    } finally { this.depth--; }
  }
  private change(fn: (tables: Tables) => void) {
    if (this.depth) fn(this.tables);
    else this.transaction(() => fn(this.tables));
  }
  // Preserve content-addressed extraction caches across full rebuilds.
  clearAll() { this.change(t => Object.assign(t, empty(), { facts: t.facts, digests: t.digests })); }
  getSchemaVersion() { return SCHEMA_VERSION; }
  checkpoint() { /* Published snapshot versions have no local WAL. */ }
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
  getExternalConsumers(name: string, limit?: number) {
    const links = this.links(e => e.confidence === 'external' && e.calleeName === name);
    return limit && limit > 0 ? links.slice(0, limit) : links;
  }
  getExternalConsumerFiles(name: string) { return unique(this.getExternalConsumers(name).map(e => fileOf(e.callerId))); }
  getNameOnlyConsumers(name: string) {
    const byId = new Map<string, { file: string; calleeId: string }>();
    for (const {callerId, calleeId} of this.links(e => e.confidence === 'name_only' && e.calleeName === name)) {
      const file = fileOf(callerId);
      byId.set(file + '\0' + calleeId, { file, calleeId });
    }
    return [...byId.values()];
  }
  getExternalReferenceNames() { return unique(this.links(e => e.confidence === 'external').map(e => e.calleeName)); }
  getCalleesForIds(ids: string[]) {
    const wanted = new Set(ids);
    return this.links(e => wanted.has(e.callerId));
  }
  getCallersForIds(ids: string[]) {
    const wanted = new Set(ids);
    return this.links(e => wanted.has(e.calleeId));
  }
  private projected(edge: CallEdge) {
    return isProjectedLanguage(this.nodes.get(edge.callerId)?.node.language)
        || isProjectedLanguage(this.nodes.get(edge.calleeId)?.node.language);
  }
  deleteEdgesForFile(file: string) {
    this.change(t => { t.edges = t.edges.filter(r => r.test || this.projected(r.edge) || (fileOf(r.edge.callerId) !== file && fileOf(r.edge.calleeId) !== file)); });
  }
  deleteOutgoingEdgesForFile(file: string) {
    this.change(t => { t.edges = t.edges.filter(r => r.test || this.projected(r.edge) || fileOf(r.edge.callerId) !== file); });
  }
  insertEdges(edges: CallEdge[], isTest?: (e: CallEdge) => boolean) {
    this.change(t => { t.edges = t.edges.concat(edges.map(edge => ({ edge, test: !!isTest?.(edge) }))); });
  }
  insertInheritanceEdges(edges: InheritanceEdge[]) {
    this.change(t => { t.inheritance = t.inheritance.concat(edges); });
  }
  replaceInheritanceEdges(edges: InheritanceEdge[]) { this.change(t => { t.inheritance = edges.slice(); }); }
  getInternalNodesByName(name: string) { return this.getAllInternalNodes().filter(n => n.name === name && !isModuleCaller(n)); }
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
    return this.getAllInternalNodes().filter(n => !isModuleCaller(n) && n.name.toLowerCase().includes(term)).slice(0, limit);
  }
  getHubs(limit = 25) {
    return this.data.nodes.filter(r => internal(r) && r.hub).map(r => r.node).sort((a,b) => b.fanIn - a.fanIn).slice(0, limit);
  }
  getEntryPoints(limit = 50) {
    return this.data.nodes.filter(r => internal(r) && r.entry).map(r => r.node).sort((a,b) => b.fanOut - a.fanOut).slice(0, limit);
  }
  countNodes() { return this.data.nodes.filter(internal).length; }
  countNodesWithMinFanIn(min: number) { return this.getAllInternalNodes().filter(n => n.fanIn >= min).length; }
  countFiles() { return this.sourceRootRows().length; }
  countEdges() { return this.data.edges.filter(e => !e.test).length; }
  countClasses() { return this.data.classes.length; }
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
      let ord = this.data.nodes.reduce((m,r) => Math.max(m,r.ord), 0);
      const retained = new Set(nodes.map(n => n.id));
      const free = [...prev].filter(([id]) => !retained.has(id)).map(([,r]) => r.ord).sort((a,b) => b - a);
      for (const n of nodes) {
        const old = n.isExternal && this.nodes.get(n.id);
        if (old) prev.set(n.id, old);
      }
      this.deleteNodesForFile(file);
      const ranked = (key: 'hubOrd' | 'entryOrd') => new Set([...prev.values()].filter(r => r[key] !== null).map(r => r.node.id));
      this.insertNodes(nodes, ranked('hubOrd'), ranked('entryOrd'), {
        nodeOrd: id => prev.get(id)?.ord ?? free.pop() ?? ++ord,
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

  deleteOrphanExternalNodes() {
    this.change(t => {
      const ids = new Set(t.edges.flatMap(r => [r.edge.callerId, r.edge.calleeId]));
      t.nodes = t.nodes.filter(r => !r.node.isExternal || ids.has(r.node.id));
    });
  }
  refreshExternalClasses() {
    const nodes = this.getAllNodes().filter(n => n.isExternal).sort((a,b) => a.id.localeCompare(b.id));
    this.deleteClassesForFile('external');
    const groups = new Map<string, ClassNode>();
    for (const node of nodes) {
      const id = node.className ? `external::${node.className}` : 'external';
      const current = groups.get(id);
      if (current) {
        current.methodIds.push(node.id);
        continue;
      }
      groups.set(id, {
        id,
        name: node.className ?? '[external]',
        filePath: 'external',
        language: node.language,
        parentClasses: [],
        interfaces: [],
        methodIds: [node.id],
        fanIn: 0,
        fanOut: 0,
        isModule: !node.className,
      });
    }
    this.insertClasses([...groups.values()]);
  }

  recomputeStructuralMetrics() {
    this.change(t => {
      const callers = new Map<string, Set<string>>(), callees = new Map<string, Set<string>>();
      const called = new Set<string>();
      const add = (map: Map<string, Set<string>>, id: string, peer: string) => {
        const peers = map.get(id) ?? new Set<string>();
        peers.add(peer);
        map.set(id, peers);
      };
      for (const {test, edge} of t.edges) {
        if (test || isDeclarationEdgeKind(edge.kind)) continue;
        if (edge.callerId !== fileOf(edge.calleeId) + '::' + MODULE_CALLER_NAME) called.add(edge.calleeId);
        if (edge.confidence === 'synthesized') continue;
        add(callers, edge.calleeId, edge.callerId);
        add(callees, edge.callerId, edge.calleeId);
      }
      t.nodes = t.nodes.map(r => {
        const node = { ...r.node, fanIn: callers.get(r.node.id)?.size ?? 0, fanOut: callees.get(r.node.id)?.size ?? 0 };
        const eligible = internal(r) && !isProjectedLanguage(node.language) && !isModuleCaller(node);
        return { ...r, node, hub: eligible && node.fanIn >= HUB_THRESHOLD, entry: eligible && !called.has(node.id) };
      });
      const nodes = this.nodes;
      t.classes = t.classes.map(c => ({ ...c,
        fanIn: c.methodIds.reduce((sum,id) => sum + (nodes.get(id)?.node.fanIn ?? 0), 0),
        fanOut: c.methodIds.reduce((sum,id) => sum + (nodes.get(id)?.node.fanOut ?? 0), 0),
      }));
    });
  }
  refreshGraphRankings() {
    if (!this.getGraphMeta('stats')) return;
    this.change(t => {
      const rows = new Map(t.nodes.map(r => [r.node.id, r]));
      const nodes = t.nodes.map(r => ({ ...r.node }));
      const edges = t.edges.filter(r => r.edge.confidence !== 'synthesized').map(r => r.edge);
      t.nodes = graphRankings(nodes, edges).map(r => ({ ...rows.get(r.node.id)!, ...r }));
    });
  }
  async insertCfgRowsStreaming(rows: AsyncIterable<{functionId: string; filePath: string; cfgJson: string}>, batchSize = 20000) {
    let batch: Overlay[] = [];
    let count = 0;
    for await (const {functionId, filePath, cfgJson} of rows) {
      batch.push({ functionId, filePath, cfg: JSON.parse(cfgJson) as FunctionCfg });
      count++;
      if (batch.length >= batchSize) { this.insertCfgs(batch); batch = []; }
    }
    if (batch.length) this.insertCfgs(batch);
    return count;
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
  setFileHashes(hashes: Iterable<[string, string]>) {
    this.change(t => { t.hashes = [...new Map([...t.hashes, ...hashes])]; });
  }
  getFileHashes(paths: readonly string[]) {
    const wanted = new Set(paths);
    return new Map(this.data.hashes.filter(([key]) => wanted.has(key)));
  }
  hasFactDigests() { return true; }
  getFactDigest(path: string) {
    const data = this.data;
    const row = data.digests.find(r => r.filePath === path && r.version === FACT_DIGEST_VERSION);
    return row?.digest && data.hashes.some(([key,hash]) => key === path && hash === row.contentHash) ? row.digest : null;
  }
  getFactDigestRows(stamp: string) {
    return new Map(this.data.digests.filter(r => r.stamp === stamp && r.version === FACT_DIGEST_VERSION)
      .map(r => [r.filePath, { contentHash: r.contentHash, digest: r.digest }]));
  }
  setFactDigest(filePath: string, contentHash: string, digest: string | undefined, stamp: string) {
    this.change(t => {
      t.digests = merged(t.digests, [{filePath,contentHash,digest,stamp,version:FACT_DIGEST_VERSION}], r => r.filePath);
    });
  }
  replaceFactDigests(rows: Iterable<{filePath: string; contentHash: string; digest: string | undefined}>, stamp: string) {
    this.change(t => { t.digests = Array.from(rows, r => ({...r, stamp, version: FACT_DIGEST_VERSION})); });
  }
  deleteFactDigest(path: string) { this.change(t => { t.digests = t.digests.filter(r => r.filePath !== path); }); }
  getStructureFingerprint() {
    // Conservative for distributed indexes: include all input hashes. Layout-only
    // edits may miss a cut-off, but never carry an unchecked relation forward.
    const data = this.data;
    const hash = createHash('sha256');
    for (const list of [data.hashes, data.edges, data.classes, data.inheritance, data.stale]) {
      for (const row of list) hash.update(JSON.stringify(row) + '\n');
      hash.update('\0');
    }
    return hash.digest('hex');
  }
  hasCrossFileRelations(file: string) {
    const data = this.data;
    return data.edges.some(({edge}) => fileOf(edge.calleeId) === file || fileOf(edge.callerId) === file) ||
      data.inheritance.some(e => fileOf(e.parentId) === file || fileOf(e.childId) === file);
  }
  moveOwnPositions(file: string, spans: ReadonlyMap<string, {startIndex:number;endIndex:number}>) {
    if (this.hasCrossFileRelations(file)) return false; // re-resolve on the normal path
    const nodes = this.getNodesForFile(file);
    if (nodes.length !== spans.size || nodes.some(n => !spans.has(n.id))) return false;
    this.change(t => {
      t.nodes = t.nodes.map(r => spans.has(r.node.id) ? { ...r, node: { ...r.node, ...spans.get(r.node.id)! } } : r);
    });
    return true;
  }
  hasPass1Facts() { return true; }
  getPass1Facts(filePath: string, contentHash: string, stamp: string) {
    return this.data.facts.find(r => r.filePath === filePath && r.contentHash === contentHash && r.stamp === stamp)?.facts;
  }
  getPass1FactHash(path: string) { return this.data.facts.find(r => r.filePath === path)?.contentHash; }
  putPass1Facts(rows: ReadonlyArray<{filePath: string; contentHash: string; facts: string}>, stamp: string) {
    this.change(t => { t.facts = merged(t.facts, rows.map(r => ({ ...r, stamp })), r => r.filePath); });
  }
  listPass1FactKeys() { return this.data.facts.map(({filePath, contentHash, stamp}) => ({filePath, contentHash, stamp})); }
  deletePass1FactsForFile(path: string) { this.change(t => { t.facts = t.facts.filter(r => r.filePath !== path); }); }
  prunePass1Facts(paths: Iterable<string>) {
    const keep = new Set(paths);
    let count = 0;
    this.change(t => {
      const old = t.facts.length;
      t.facts = t.facts.filter(r => keep.has(r.filePath));
      count = old - t.facts.length;
    });
    return count;
  }
  countPass1Facts() { return this.data.facts.length; }
  markFilesStale(files: readonly string[], at = Date.now(), composition?: ReadonlyMap<string, StaleFileComposition>) {
    this.change(t => { t.stale = merged(t.stale, files.map(file => ({file, at, composition:composition?.get(file)})), r => r.file); });
  }
  clearFilesStale(files: readonly string[]) {
    const clean = new Set(files);
    this.change(t => { t.stale = t.stale.filter(r => !clean.has(r.file)); });
  }
  isFileStale(file: string) { return this.data.stale.some(r => r.file === file); }
  getStaleFiles() { return this.data.stale.map(r => r.file).sort(); }
  countStaleFiles() { return this.data.stale.length; }
  getStaleRegionSnapshot() {
    const { stale } = this.data;
    return { files: stale.map(r => r.file).sort(),
      composition: combineStaleFileCompositions(stale.flatMap(r => r.composition ? [r.composition] : []), stale.length) };
  }
  getStaleRegionComposition() { return this.getStaleRegionSnapshot().composition; }
  getAllNodes() { return this.data.nodes.map(r => r.node); }
  getAllProductionEdges() { return this.links(() => true); }
  getAllEdges() { return this.data.edges.map(r => r.edge); }
  getAllClasses() { return this.data.classes.slice(); }
  getAllInheritanceEdges() { return this.data.inheritance.slice(); }
  getGraphMeta<T>(key: string) { return (this.data.meta.find(([k]) => k === key)?.[1] ?? null) as T | null; }
  setGraphMeta(key: string, value: unknown) {
    this.change(t => { t.meta = [...new Map(t.meta).set(key, value)]; });
  }
  materializeCallGraph(): SerializedCallGraph | null {
    const t = this.data;
    const meta = new Map(t.meta);
    const stats = meta.get('stats') as SerializedCallGraph['stats'] | undefined;
    if (!t.nodes.length && !recordedEmptyGraph(stats)) return null;
    const ranked = (key: 'hubOrd' | 'entryOrd') =>
      t.nodes.filter(r => r[key] !== null).sort((a,b) => a[key]! - b[key]!).map(r => r.node);
    return {
      nodes: t.nodes.map(r => r.node), edges: t.edges.map(r => r.edge),
      classes: t.classes.slice(), inheritanceEdges: t.inheritance.slice(),
      hubFunctions: ranked('hubOrd'), entryPoints: ranked('entryOrd'),
      layerViolations: (meta.get('layerViolations') as SerializedCallGraph['layerViolations']) ?? [],
      stats: stats ?? { totalNodes: 0, totalEdges: 0, avgFanIn: 0, avgFanOut: 0 },
    };
  }
}
