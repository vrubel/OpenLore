import { HUB_THRESHOLD } from '../../constants.js';
import { isModuleCaller, MODULE_CALLER_NAME } from '../analyzer/call-graph-types.js';
import { isDeclarationEdgeKind, isProjectedLanguage } from '../analyzer/projected-language.js';
import type { FunctionNode, CallEdge } from '../analyzer/call-graph.js';

type Member = Pick<FunctionNode, 'id' | 'name' | 'fanIn' | 'communityId' | 'communityLabel'>;
type Relation = Pick<CallEdge, 'callerId' | 'calleeId' | 'kind'>;

/** The same label propagation for the full analysis and a committed watcher batch. */
export function assignCommunities(internalNodes: Member[], edges: Relation[]) {
  const callsEdgesOnly = edges.filter(e => !e.kind || e.kind === 'calls');
  const label = new Map<string, string>();
  for (const n of internalNodes) label.set(n.id, n.id);

  // Build adjacency for internal nodes (bidirectional — community ignores direction)
  const neighbors = new Map<string, string[]>();
  for (const n of internalNodes) neighbors.set(n.id, []);
  for (const e of callsEdgesOnly) {
    if (label.has(e.callerId) && label.has(e.calleeId)) {
      neighbors.get(e.callerId)!.push(e.calleeId);
      neighbors.get(e.calleeId)!.push(e.callerId);
    }
  }

  // Deterministic order avoids oscillation. Computed ONCE: the loop mutates `label`, never
  // `internalNodes`, so re-sorting per iteration produced an identical array 15 times over —
  // 2.1s of it on a 250,000-node repository.
  const order = [...internalNodes].sort((a, b) => a.id < b.id ? -1 : 1);
  for (let iter = 0; iter < 15; iter++) {
    let changed = false;
    for (const n of order) {
      const nbrs = neighbors.get(n.id)!;
      if (nbrs.length === 0) continue;
      const counts = new Map<string, number>();
      for (const nbId of nbrs) {
        const l = label.get(nbId) ?? nbId;
        counts.set(l, (counts.get(l) ?? 0) + 1);
      }
      let best = label.get(n.id)!;
      let bestCnt = 0;
      for (const [l, c] of counts) {
        if (c > bestCnt || (c === bestCnt && l < best)) { best = l; bestCnt = c; }
      }
      if (best !== label.get(n.id)) { label.set(n.id, best); changed = true; }
    }
    if (!changed) break;
  }

  // Name each community by its highest-fanIn member
  const communityMembers = new Map<string, Member[]>();
  for (const n of internalNodes) {
    const l = label.get(n.id)!;
    if (!communityMembers.has(l)) communityMembers.set(l, []);
    communityMembers.get(l)!.push(n);
  }
  for (const members of communityMembers.values()) {
    const hub = members.slice().sort((a, b) => b.fanIn - a.fanIn)[0];
    const communityLabel = hub.name;
    for (const n of members) {
      n.communityId = label.get(n.id)!;
      n.communityLabel = communityLabel;
    }
  }
}

type RankNode = Member & Pick<FunctionNode, 'filePath' | 'language' | 'isExternal' | 'isTest' | 'fanOut'>;

/**
 * A subset build knows neither all entry points nor whole-repository communities.
 * Update the split graph once per structural batch, keeping file order and placing
 * new nodes next to the existing nodes of their file. The projection is small:
 * no source, overlays, signatures, or other node and edge payloads.
 */
export function graphRankings<T extends RankNode>(rows: T[], edges: Relation[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.filePath) ?? [];
    group.push(row);
    groups.set(row.filePath, group);
  }
  const nodes = Array.from(groups.values()).flat();
  const internal = nodes.filter(n => !n.isTest && !n.isExternal && !isModuleCaller(n) && !isProjectedLanguage(n.language));
  assignCommunities(internal, edges);
  const called = new Set<string>();
  for (const edge of edges) {
    if (isDeclarationEdgeKind(edge.kind)) continue;
    if (edge.callerId !== edge.calleeId.split('::', 1)[0] + '::' + MODULE_CALLER_NAME) called.add(edge.calleeId);
  }
  const hubs = internal.filter(n => n.fanIn >= HUB_THRESHOLD).sort((a, b) => b.fanIn - a.fanIn);
  const entries = internal.filter(n => !called.has(n.id)).sort((a, b) => b.fanOut - a.fanOut);
  const hubRank = new Map(hubs.map((n, i) => [n.id, i]));
  const entryRank = new Map(entries.map((n, i) => [n.id, i]));
  return nodes.map((node, ord) => ({
    node, ord, hubOrd: hubRank.get(node.id) ?? null, entryOrd: entryRank.get(node.id) ?? null,
  }));
}
