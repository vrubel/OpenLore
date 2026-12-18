/**
 * Shared utilities for MCP tool handlers.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { LLMContext } from '../../analyzer/artifact-generator.js';
import { MAX_STRING_LENGTH } from '../../analyzer/artifact-json.js';
import { FileWalker } from '../../analyzer/file-walker.js';
import { EdgeStore } from '../edge-store.js';
import { carrySearchDelta, writeAtomically } from '../../drift/reindex-state.js';
import { dirtyPaths, gitIgnoredDirectory } from '../../drift/index-worktree.js';
import { analysisInputs } from '../../drift/analysis-inputs.js';
import { ARTIFACT_FINGERPRINT, ARTIFACT_SOURCE_STAMPS, ARTIFACT_LLM_CONTEXT, ARTIFACT_MAPPING, MAX_QUERY_LENGTH, OPENLORE_ANALYSIS_SUBDIR, OPENSPEC_DIR } from '../../../constants.js';

/** LLMContext with optional SQLite edge store attached (present when call-graph.db exists). */
export type CachedContext = LLMContext & {
  edgeStore?: EdgeStore;
  /** Set when the call-graph index EXISTS but the perimeter would not let us open
   * it. Handlers surface this to the agent; without it, "no call graph" is
   * indistinguishable from "this repository was never analyzed". */
  indexWithheld?: { reason: string; detail: string };
};

/**
 * Attach the call graph to a context read from disk (PDLC-156).
 *
 * `llm-context.json` no longer carries `callGraph` — it lives in call-graph.db,
 * which is where it was already being written. The property is re-attached here
 * as a LAZY getter over the store: a tool that never touches the graph never pays
 * to materialize it, and one that does sees exactly the object the artifact used
 * to hold (same arrays, same order — the store keeps the serialized positions).
 *
 * Two things this deliberately does NOT do:
 *   • it does not fabricate an empty graph. An empty/absent store yields
 *     `undefined`, which every graph tool already reports as "re-run analyze";
 *   • it does not override a graph that IS present in the JSON. An analysis taken
 *     by an older version still carries one inline, and keeps working unchanged.
 */
export function attachCallGraph(ctx: CachedContext, store: EdgeStore | undefined): void {
  if (ctx.callGraph !== undefined || !store) return;
  let materialized: LLMContext['callGraph'] | undefined;
  let done = false;
  Object.defineProperty(ctx, 'callGraph', {
    configurable: true,
    enumerable: true,
    get() {
      if (!done) {
        done = true;
        try {
          materialized = store.materializeCallGraph() ?? undefined;
        } catch (err) {
          // The read used to be a plain property on a parsed object and could not
          // fail. Now it touches SQLite — and it is reached from handler code that
          // sits OUTSIDE readCachedContext's catch, so an evicted/closed handle
          // ("database is not open") would surface as a tool crash. Degrade to the
          // same "no call graph" every handler already reports, and say why.
          logger.warning(
            `Could not read the call graph from the store: ${err instanceof Error ? err.message : String(err)}. ` +
            `Re-run "openlore analyze --force" if this persists.`
          );
          materialized = undefined;
        }
      }
      return materialized;
    },
    set(v: LLMContext['callGraph']) {
      done = true;
      materialized = v;
    },
  });
}
import { logger } from '../../../utils/logger.js';
import { emit } from '../telemetry.js';
import { redactSecretString } from '../secret-redaction.js';
import { assertRootAllowed, canonicalPath } from './root-allowlist.js';
import { openEdgeStoreForPerimeter } from '../edge-store-access.js';
import { openloreReadTarget, readTarget } from '../write-target.js';

/**
 * Resolve and validate a caller-supplied project root.
 *
 * TWO separate questions, in this order:
 *
 *   1. MAY this server touch that root at all? — the MCP root allowlist
 *      (see root-allowlist.ts). A server raised for one repository must not
 *      serve another, and until this check existed it served every path on the
 *      machine that happened to be a directory.
 *   2. IS it a usable project root? — it must exist and be a directory.
 *
 * The order is not cosmetic. `stat` first turned the second question into an
 * oracle for the first: "Directory not found" / "Not a directory" / a real
 * answer are three distinguishable replies, so a caller could map the filesystem
 * by watching which one came back. The perimeter answers first, identically,
 * for everything outside it.
 *
 * NOTE on the comment this replaces ("prevents path traversal attacks where a
 * client supplies `../../../../etc`"): that was never true of THIS function.
 * `resolve()` happily produces `/etc`, and an existence check then approved it.
 * Traversal confinement is `safeJoin`'s job, and it applies to path fields
 * joined UNDER a root — not to the root itself.
 */
export async function validateDirectory(directory: string): Promise<string> {
  logger.debug(`Validating directory: ${directory}`);
  return validateDirectoryImpl(directory);
}

export async function validateDirectoryImpl(directory: string): Promise<string> {
  if (!directory || typeof directory !== 'string') {
    logger.warning('Directory validation failed: directory parameter is required and must be a string');
    throw new Error('directory parameter is required and must be a string');
  }
  // Perimeter FIRST — before the filesystem is touched at all.
  const absDir = assertRootAllowed(directory, 'read');
  logger.debug(`Resolved directory path: ${absDir}`);

  let s: Awaited<ReturnType<typeof stat>>;
  try {
    s = await stat(absDir);
  } catch {
    logger.error(`Directory validation failed: Directory not found: ${absDir}`);
    throw new Error(`Directory not found: ${absDir}`);
  }
  if (!s.isDirectory()) {
    logger.error(`Directory validation failed: Not a directory: ${absDir}`);
    throw new Error(`Not a directory: ${absDir}`);
  }
  logger.success(`Successfully validated directory: ${absDir}`);
  return absDir;
}

/**
 * Strip common API key and token patterns from an error message before
 * returning it to MCP clients, to prevent secret leakage via error responses.
 * 
 * @param err - The error to sanitize
 * @param format - Output format: "string" (default) or "json"
 * @returns Sanitized error as string or {message, code} object when format is "json"
 */
export function sanitizeMcpError(err: unknown, format: 'string' | 'json' = 'string'): string | { message: string; code: number } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  // Shared credential-redaction patterns (see secret-redaction.ts) so error text
  // and every other output channel scrub the same set.
  const sanitized = redactSecretString(rawMessage);

  if (format === 'json') {
    const errCode = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
    const code = typeof errCode === 'number' ? errCode : 500;
    return { message: sanitized, code };
  }
  
  return sanitized;
}

// `realPathOrNearestExisting` used to live here: on ENOENT it fell back to the
// nearest EXISTING ancestor, so a DANGLING symlink was judged by the directory that
// contains it rather than by where it points. `root-allowlist.canonicalPath` had
// already been hardened against exactly that (it follows the link even when the
// target does not exist) and its header called the hole closed — while this copy,
// two modules away, still had it. Two canonicalizers, one hardened, one not, is how
// the unhardened one gets forgotten: there is now one.

/**
 * Resolve a user-supplied relative file path against a validated project root and
 * ensure the result stays within that root — by BOTH a lexical check (cheap, blocks
 * `../` traversal) AND a canonical, symlink-resolved check (mcp-security:
 * Symlink-Aware Path Confinement). The canonical check defeats an in-root symlink
 * that points outside the root: confinement is enforced on the real path of the
 * target where it exists, and on the real path of its nearest existing ancestor
 * where it does not (so a not-yet-created write target is confined too).
 */
export function safeJoin(absDir: string, filePath: string): string {
  const resolved = resolve(absDir, filePath);
  if (!resolved.startsWith(absDir + sep) && resolved !== absDir) {
    throw new Error(`Path traversal blocked: "${filePath}" resolves outside project directory`);
  }
  // Canonical (symlink-aware) confinement, including DANGLING links: `generate_tests`
  // is a write-gated tool that publishes its filenames under `dryRun: true`, so an
  // agent can learn a name, drop a dangling symlink there, and repeat with
  // `dryRun: false` — the target does not exist at check time, which is precisely
  // the case the old fallback waved through.
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = canonicalPath(absDir);
    realTarget = canonicalPath(resolved);
  } catch (err) {
    // Fail CLOSED: a path we cannot canonicalize is one we cannot vouch for.
    throw new Error(
      `Path escape blocked: "${filePath}" could not be canonicalized ` +
      `(${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new Error(`Path escape blocked: "${filePath}" canonicalizes outside the project directory`);
  }
  return resolved;
}

/**
 * Bound a free-text query/description argument before it drives an embedding call
 * or BM25 tokenization (mcp-security: Bounded Computation — a hostile caller could
 * otherwise send a multi-megabyte string and force unbounded work or a huge
 * provider request). Returns an `{ error }` object to return verbatim when the
 * input exceeds MAX_QUERY_LENGTH, or null when it is within bounds.
 */
export function queryTooLongError(query: unknown, field = 'query'): { error: string } | null {
  if (typeof query === 'string' && query.length > MAX_QUERY_LENGTH) {
    return { error: `${field} too long: ${query.length} characters (max ${MAX_QUERY_LENGTH}). Shorten the ${field}.` };
  }
  return null;
}

/**
 * Resolve the project's openspec directory, confined to the validated root.
 *
 * `config.openspecPath` is read from `.openlore/config.json` — an untrusted on-disk
 * artifact (mcp-security threat model). A poisoned value (`../../etc`, an absolute
 * escape) must not redirect the reads/writes that derive from it (spec/manifest
 * reads, decision ADR reads, decision sync writes) outside the project root. We
 * confine via safeJoin; a value that escapes the root falls back to the default
 * `openspec/` dir — a legitimate in-root path (default or custom) passes through
 * unchanged, so only an escaping value is neutralized.
 */
export function safeOpenspecDir(absRoot: string, configuredPath: string | undefined): string {
  try {
    return safeJoin(absRoot, configuredPath && configuredPath.length > 0 ? configuredPath : OPENSPEC_DIR);
  } catch {
    return safeJoin(absRoot, OPENSPEC_DIR);
  }
}

interface ContextCacheEntry {
  ctx: CachedContext;
  mtime: number;
}

/** One entry per project directory. Invalidated by llm-context.json mtime change. */
const _contextCache = new Map<string, ContextCacheEntry>();

/** Grace period before closing an evicted EdgeStore so concurrent in-flight
 * requests holding the old handle across an await can drain first. */
const STALE_STORE_CLOSE_DELAY_MS = 30_000;

/** Hard ceiling on the analysis artifact (.openlore/analysis/llm-context.json)
 * before we deserialize it. Real contexts are single-digit MB; this generous cap
 * exists only to fail closed on a poisoned/oversized artifact rather than OOM.
 *
 * Pinned to the V8 string ceiling rather than a round 512 MiB, which sat 24 bytes
 * ABOVE the longest string this runtime can hold. A file in that window passed
 * the size check and then blew up inside readFile — a RangeError that the outer
 * catch swallowed into an anonymous miss, after spending ~1.3 s and ~590 MB RSS
 * reading a file it could never turn into a string. Pinning the cap makes that
 * case a named miss, decided from `stat` alone.
 *
 * Direction of the guarantee: byte length is never BELOW character count, so a
 * file within the cap provably fits in a string — which is what closes the hole.
 * The converse does not hold: a file over the cap may still be short enough in
 * characters (multi-byte UTF-8), so this rejects fail-closed. Hitting that window
 * requires landing in those same 24 bytes. */
const ARTIFACT_MAX_BYTES = MAX_STRING_LENGTH;

/** Test-only: clear in-memory context cache to force cold path. */
export function _resetContextCacheForTesting(): void {
  for (const entry of _contextCache.values()) entry.ctx.edgeStore?.close();
  _contextCache.clear();
}

/**
 * Watch-mode handoff (Spec 13.1). Push an updated context into the in-memory
 * read cache so the next tool call is a cache HIT — no 2.1 MB disk re-parse —
 * even though the watcher only patched a few signatures. Keyed identically to
 * {@link readCachedContext} (resolved project directory).
 *
 * The cached `mtime` is set to the current on-disk `llm-context.json` mtime so
 * the entry stays valid until the file genuinely changes on disk again:
 *   • watcher patches in memory but defers the disk write → disk mtime is
 *     unchanged → this entry matches → hit returns the patched context;
 *   • watcher writes the file then primes → disk mtime is the just-written one
 *     → this entry matches → hit, no cold re-parse of what we just wrote;
 *   • some other process (e.g. `openlore analyze`) rewrites the file → its mtime
 *     differs from this entry → next read MISSes and re-reads disk → correct.
 */
export async function primeContextCache(directory: string, ctx: CachedContext): Promise<void> {
  const analysisDir = openloreReadTarget(directory, OPENLORE_ANALYSIS_SUBDIR);
  const filePath = join(analysisDir, ARTIFACT_LLM_CONTEXT);
  let mtime: number;
  try {
    mtime = (await stat(filePath)).mtimeMs;
  } catch {
    return; // no artifact on disk yet — nothing to stay fresh against
  }
  const existing = _contextCache.get(directory);
  // Preserve an already-open EdgeStore handle if the new ctx doesn't carry one.
  if (existing?.ctx.edgeStore && !ctx.edgeStore) {
    ctx.edgeStore = existing.ctx.edgeStore;
  }
  _contextCache.set(directory, { ctx, mtime });
}

export async function readCachedContext(directory: string, timeout?: number): Promise<CachedContext | null> {
  const analysisDir = openloreReadTarget(directory, OPENLORE_ANALYSIS_SUBDIR);
  const filePath = join(analysisDir, ARTIFACT_LLM_CONTEXT);

  async function load(): Promise<CachedContext | null> {
    try {
      const st = await stat(filePath);
      const mtime = st.mtimeMs;
      const cached = _contextCache.get(directory);
      if (cached && cached.mtime === mtime) {
        emit(directory, 'cache', { event: 'cache_read', hit: true });
        return cached.ctx;
      }
      // mcp-security (Untrusted Artifact Deserialization): the analysis artifact
      // lives under .openlore/ and is treated as untrusted input. Bound its size
      // before reading so a poisoned/oversized file can't OOM the server; legit
      // contexts are single-digit MB, far below this ceiling.
      if (st.size > ARTIFACT_MAX_BYTES) {
        emit(directory, 'cache', { event: 'cache_read', hit: false, reason: 'artifact_too_large', size: st.size });
        // `emit` is a no-op without OPENLORE_TELEMETRY=1, and callers only see a
        // null context — indistinguishable from "no analysis yet", which is what
        // every graph tool then tells the operator to fix by re-running analyze.
        // Say the real reason out loud, or this branch is invisible.
        logger.warning(
          `${ARTIFACT_LLM_CONTEXT} is ${st.size.toLocaleString('en-US')} bytes — over the ` +
          `${ARTIFACT_MAX_BYTES.toLocaleString('en-US')} byte ceiling (the longest string this ` +
          `runtime can hold), so it cannot be loaded. Re-run analyze with a narrower surface ` +
          `(analysis.excludePatterns / --exclude); graph tools stay unavailable until then.`
        );
        return null;
      }
      // Cache miss — read 3.7MB JSON and open EdgeStore connection
      const raw = await readFile(filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      // Validate top-level shape before use: a valid context is a non-null,
      // non-array object. Fail closed on null/scalar/array so a malformed or
      // schema-mismatched artifact yields a clean "re-run analyze" result
      // downstream instead of propagating attacker-shaped values.
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        emit(directory, 'cache', { event: 'cache_read', hit: false, reason: 'artifact_shape_invalid' });
        return null;
      }
      const ctx = parsed as CachedContext;
      // Normalize a present callGraph so `nodes`/`edges` are always arrays. A truncated
      // or hand-edited artifact (`{"callGraph": {}}`) — or a minimal one carrying only
      // entryPoints/hubFunctions — would otherwise throw when a handler does
      // `cg.nodes.map(...)`. Coerce the missing/invalid arrays to [] (graceful empty)
      // rather than dropping the whole graph: other handlers (architecture overview)
      // legitimately read entryPoints/hubFunctions without touching nodes/edges. A
      // callGraph that isn't even an object is unusable, so drop that.
      if (ctx.callGraph !== undefined) {
        if (typeof ctx.callGraph === 'object' && ctx.callGraph !== null) {
          const cg = ctx.callGraph as { nodes?: unknown; edges?: unknown };
          if (!Array.isArray(cg.nodes)) cg.nodes = [];
          if (!Array.isArray(cg.edges)) cg.edges = [];
        } else {
          ctx.callGraph = undefined;
        }
      }
      // The call graph now lives ONLY in call-graph.db, so an analysis whose
      // artifact carries no graph is normal — and an analysis whose STORE carries
      // no graph is a real fault that must be audible. `hasAnalysis` is the test
      // for "there is an analysis here at all": if the artifact has content but
      // the graph is missing on both sides, the two are out of sync (interrupted
      // analyze, deleted db, schema bump) and every graph tool is about to answer
      // "no call graph" with no explanation of why.
      const jsonProdNodes = Array.isArray(ctx.callGraph?.nodes)
        ? ctx.callGraph.nodes.filter(n => !n.isExternal && !n.isTest).length
        : 0;
      // "There is an analysis here at all" — used to tell a fresh, empty project
      // apart from an analysis whose graph went missing.
      const hasAnalysis = (ctx.signatures?.length ?? 0) > 0 || (ctx.phase1_survey?.files?.length ?? 0) > 0;
      const opened = openEdgeStoreForPerimeter(analysisDir);
      const es = opened.store;
      // The perimeter withheld the index (not "there is no index"). Record it on the
      // context so the HANDLER can say so in its answer: a logger.warning goes to the
      // server's log, and the agent sees only "no call graph" — indistinguishable
      // from a repository nobody ever analyzed.
      if (opened.withheld) ctx.indexWithheld = { reason: opened.withheld, detail: opened.reason ?? '' };
      if (es) {
        // Schema-bump guard, for an analysis taken BEFORE the graph moved into the
        // store: opening a DB whose SCHEMA_VERSION is stale wipes it, and serving
        // the empty store next to a JSON that still has production nodes would give
        // silent empty results. Withhold it, as before, so edge-store tools say
        // "re-run analyze_codebase" while the inline graph still answers the rest.
        if ((es.wasReset || jsonProdNodes > 0) && es.countNodes() === 0 && jsonProdNodes > 0) {
          es.close();
        } else {
          // Attach the store — it also carries decisions, provenance and change
          // coupling, which are useful even when the graph is empty — and hang the
          // lazy call graph off it.
          ctx.edgeStore = es;
          attachCallGraph(ctx, es);
          // The graph now lives ONLY here. An empty store next to a real analysis
          // means the two are out of sync (interrupted analyze, deleted db, schema
          // bump): every graph tool is about to answer "no call graph", and without
          // this line that answer is indistinguishable from "no analysis yet".
          if (hasAnalysis && jsonProdNodes === 0 && es.countNodes() === 0) {
            logger.warning(
              es.wasReset
                ? `The call graph index (${EdgeStore.dbPath(analysisDir)}) was reset by a version upgrade and is ` +
                  `empty. Graph tools stay unavailable until "openlore analyze --force" rebuilds it.`
                : `The analysis in ${analysisDir} has no call graph: ${EdgeStore.dbPath(analysisDir)} is empty, ` +
                  `and llm-context.json does not carry one (the graph lives in that database). ` +
                  `Re-run "openlore analyze --force" to rebuild it.`
            );
          }
        }
      } else if (hasAnalysis && jsonProdNodes === 0 && !EdgeStore.exists(analysisDir)) {
        logger.warning(
          `The analysis in ${analysisDir} has no call graph: ${EdgeStore.dbPath(analysisDir)} is missing, ` +
          `and llm-context.json does not carry one (the graph lives in that database). ` +
          `Re-run "openlore analyze --force" to rebuild it.`
        );
      }
      // Evict + close the previous entry's EdgeStore — otherwise each cache miss
      // (every `analyze` rewrites llm-context.json's mtime) leaks an open SQLite
      // connection + its WAL fd for the life of a long-lived daemon. The close is
      // DEFERRED: serve dispatches requests concurrently, and a handler may hold
      // the old handle across an await (e.g. get_subgraph awaits a vector search
      // between edgeStore reads). A grace delay lets in-flight requests drain
      // before release, bounding live handles to ~grace/reanalyze-interval.
      const prev = _contextCache.get(directory);
      _contextCache.set(directory, { ctx, mtime });
      if (prev?.ctx.edgeStore && prev.ctx.edgeStore !== ctx.edgeStore) {
        const stale = prev.ctx.edgeStore;
        const t = setTimeout(() => { try { stale.close(); } catch { /* already closed */ } }, STALE_STORE_CLOSE_DELAY_MS);
        t.unref?.();
      }
      emit(directory, 'cache', { event: 'cache_read', hit: true });
      return ctx;
    } catch {
      emit(directory, 'cache', { event: 'cache_read', hit: false });
      return null;
    }
  }

  if (timeout !== undefined && timeout > 0) {
    return Promise.race([
      load(),
      new Promise<null>((_, reject) =>
        setTimeout(() => reject(new Error(`readCachedContext timed out after ${timeout}ms`)), timeout)
      ),
    ]);
  }

  return load();
}

/**
 * Wait for graph rebuild to complete after schema mismatch.
 *
 * When a schema version change is detected, EdgeStore resets itself and
 * McpWatcher spawns a background `openlore analyze --force`. This helper
 * polls until the rebuild completes (edgeStore is populated) or timeout.
 *
 * Used by graph tools (analyze_impact, trace_execution_path) to auto-heal
 * after version upgrades instead of failing immediately.
 *
 * @returns true if rebuild completed (edgeStore now available), false on timeout
 */
export async function waitForGraphRebuild(
  directory: string,
  timeoutMs = 60_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const pollIntervalMs = 2000;

  while (Date.now() < deadline) {
    const ctx = await readCachedContext(directory);
    // POPULATED, not merely attached. The old test — "is there an edgeStore?" —
    // relied on readCachedContext withholding an empty store, which it could only
    // decide by comparing against the graph inside llm-context.json. That copy is
    // gone (PDLC-156), so an empty post-reset store now attaches like any other
    // and a bare presence check would report "rebuild finished" the instant the
    // reset wiped it — exactly the silent empty graph this helper exists to avoid.
    if (ctx?.edgeStore && ctx.edgeStore.countNodes() > 0) {
      logger.debug(`[waitForGraphRebuild] Graph rebuild completed after ${Date.now() - (deadline - timeoutMs)}ms`);
      return true;
    }

    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await new Promise(r => setTimeout(r, Math.min(pollIntervalMs, remaining)));
    }
  }

  logger.warning(
    `[waitForGraphRebuild] Graph rebuild did not complete within ${timeoutMs}ms timeout. ` +
    'Run "openlore analyze --force" manually to rebuild the call graph.'
  );
  return false;
}

// ============================================================================
// PROJECT FINGERPRINT — content-hash based cache invalidation
// ============================================================================

const FINGERPRINT_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.openlore',
  'coverage', '.cache', '__pycache__', '.venv', 'venv', 'target',
  '.dart_tool', '.pub-cache',
]);

const FINGERPRINT_SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.rb', '.java', '.kt', '.swift',
  '.cpp', '.cc', '.cxx', '.c', '.h', '.hpp', '.cs', '.php',
]);

function fingerprintSource(path: string): boolean {
  return FINGERPRINT_SOURCE_EXTS.has(extname(path)) || /\.html?$/i.test(path);
}

const FINGERPRINT_ALGORITHM = 'sha256-path-content-v1';

async function walkForFingerprint(root: string, dir: string, out: string[]): Promise<void> {
  // An unreadable subtree cannot prove freshness. Let the caller treat an
  // incomplete walk as a miss instead of silently hashing a smaller tree.
  const entries = await readdir(readTarget(root, dir), { withFileTypes: true }).catch(async error => {
    if (['EACCES', 'EPERM', 'ENOENT', 'ESTALE'].includes(error.code) && await gitIgnoredDirectory(root, dir)) return [];
    throw error;
  });
  for (const entry of entries) {
    // Build a portable relative path from actual names. A literal backslash
    // on POSIX is part of the name, not a separator.
    const path = dir ? dir + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      // Skip the static skip set AND every OpenLore-managed dir (any `.openlore`
      // prefix: `.openlore` analysis output, `.openlore-live-cache` cloned
      // fixtures, …). These churn independently of the user's source — including
      // them makes the content-hash flap, so isCacheFresh would force needless
      // re-analysis whenever the live-data fixture cache is refreshed.
      if (!FINGERPRINT_SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.openlore')) {
        await walkForFingerprint(root, path, out);
      }
    } else if (entry.isFile() && fingerprintSource(entry.name)) {
      out.push(path);
    }
  }
}

/**
 * SHA-256 of the algorithm name and JSON [path, SHA-256(raw bytes)] records.
 * Each UTF-8 line ends in LF, including the header for an empty source tree.
 * Default string sort compares UTF-16 code units independently of the locale.
 */
export async function computeProjectFingerprint(rootDir: string, visit?: (path: string, stamp: string) => void): Promise<string> {
  const files: string[] = [];
  await walkForFingerprint(rootDir, '', files);
  const hash = createHash('sha256').update(FINGERPRINT_ALGORITHM + '\n');
  for (const path of files.sort()) {
    const content = createHash('sha256');
    for await (const bytes of createReadStream(readTarget(rootDir, path))) {
      content.update(bytes);
    }
    const line = JSON.stringify([path, content.digest('hex')]) + '\n';
    hash.update(line);
    if (visit) visit(path, createHash('sha256').update(line).digest('base64'));
  }
  return hash.digest('hex');
}

/**
 * A source outside the mapper's scope can be inaccessible or disappear while
 * walking. Allow a full analysis to finish in that case, without certifying a
 * partial fingerprint. Perimeter refusals and storage errors still propagate.
 */
interface FullFingerprint { hash: string; sourceStamps: string[]; inputsSha256?: string; settingsSha256?: string; truncated?: boolean }

/** Bind the optional offline transfer to the effective mapper options and
 * OpenSpec bytes seen during analysis. This is independent of code freshness. */
export async function transferInputsDigest(root: string, settings: unknown[]): Promise<string | undefined> {
  const digest = createHash('sha256').update(JSON.stringify(settings) + '\n');
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(readTarget(root, dir), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (dir === OPENSPEC_DIR && !['decisions', 'specs'].includes(entry.name)) continue;
      const rel = dir + '/' + entry.name;
      if (entry.isDirectory()) { await visit(rel); continue; }
      if (!entry.isFile()) throw new Error('Non-regular OpenSpec input');
      const content = createHash('sha256');
      for await (const bytes of createReadStream(readTarget(root, rel))) content.update(bytes);
      digest.update(JSON.stringify([rel, content.digest('hex')]) + '\n');
    }
  }
  try {
    const entries = await readdir(readTarget(root, '.'), { withFileTypes: true });
    const spec = entries.find(entry => entry.name === OPENSPEC_DIR);
    if (spec && !spec.isDirectory()) return undefined;
    if (spec) await visit(OPENSPEC_DIR);
    return digest.digest('hex');
  } catch {
    // A local analysis can still be useful without a transferable snapshot.
    return undefined;
  }
}

// A subsequent build may replace only some of the graph and search tables.
// Invalidate the earlier transfer proof before the first such write.
export async function invalidateBuildProof(output: string): Promise<string | undefined> {
  let metadata;
  try {
    metadata = JSON.parse(await readFile(readTarget(output, ARTIFACT_FINGERPRINT), 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!metadata?.cleanBuildCommit) return;
  const proof = metadata.cleanBuildCommit;
  delete metadata.cleanBuildCommit;
  delete metadata.specGeneration;
  delete metadata.textGeneration;
  delete metadata.textInputsSha256;
  await writeAtomically(output, ARTIFACT_FINGERPRINT, JSON.stringify(metadata));
  return proof;
}

export async function captureAnalysisFingerprint(root: string, output?: string, settings?: unknown[]): Promise<FullFingerprint | null> {
  if (output) await invalidateBuildProof(output);
  try {
    // Retain hashes of the path/content records, never an inventory of private
    // names. The first incremental pass can validate the *unchanged* files too.
    const sourceStamps: string[] = [];
    const hash = await computeProjectFingerprint(root, (_, stamp) => sourceStamps.push(stamp));
    const inputsSha256 = settings ? await transferInputsDigest(root, settings) : undefined;
    const settingsSha256 = settings && createHash('sha256').update(JSON.stringify(settings)).digest('hex');
    return { hash, sourceStamps, inputsSha256, settingsSha256 };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ESTALE'].includes(code)) return null;
    throw error;
  }
}

/** The build commit anchors reindex and confidence reports, never the source hash. */
async function captureBuildCommit(rootPath: string): Promise<string | null> {
  try {
    const { promisify } = await import('node:util');
    const { execFile } = await import('node:child_process');
    const { stdout } = await promisify(execFile)('git', ['rev-parse', '--verify', 'HEAD'], { cwd: rootPath });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Publish only after a full analysis. Incremental updates leave summaries unchanged. */
export async function writeAnalysisFingerprint(root: string, outputPath: string, fileCount: number, value: FullFingerprint | string | null): Promise<void> {
  const { hash, sourceStamps } = typeof value === 'string' || value === null
    ? { hash: value, sourceStamps: undefined } : value;
  const commit = await captureBuildCommit(root);
  const walked = await FileWalker.pathFilter(root);
  const { ignoreRulesSha256 } = walked;
  // A later checkout may have neither the local edits nor the untracked
  // modules we indexed. Git no longer lists them in the recipient's status.
  const dirty = commit ? await dirtyPaths(root).then(paths => {
    if (!paths.length) return [];
    // A full CLI build also indexes uncommitted documentation. Remember it
    // even if a later restore makes the worktree clean before reindex.
    return paths.filter(path => fingerprintSource(path) || walked(path));
  }).catch(() => null) : [];
  // Keep the public fingerprint below the search reader's 8 KiB metadata cap.
  // The sidecar is for Git catch-up only. Bind it to this exact analysis.
  const records = JSON.stringify({ sourceStamps, dirty: dirty ?? [] });
  const recordsSha256 = createHash('sha256').update(records).digest('hex');
  const computedAt = new Date().toISOString();
  await carrySearchDelta(outputPath, root, { commit, computedAt, dirty, hash, ignoreRulesSha256 });
  // A watcher or reindex in another process can read these at any time.
  await writeAtomically(outputPath, ARTIFACT_SOURCE_STAMPS, records);
  await writeAtomically(
    outputPath, ARTIFACT_FINGERPRINT,
    JSON.stringify({ algorithm: FINGERPRINT_ALGORITHM, hash: dirty ? hash : null, recordsSha256, commit,
      truncated: value && typeof value !== 'string' ? value.truncated ?? false : undefined,
      inputsSha256: value && typeof value !== 'string' ? value.inputsSha256 : undefined,
      settingsSha256: value && typeof value !== 'string' ? value.settingsSha256 : undefined,
      computedAt, fileCount, ignoreRulesSha256 })
  );
}

/** A legacy, partial or missing fingerprint permits a normal rebuild on a cache miss. */
export async function isCacheFresh(directory: string, outputPath?: string, settings?: unknown[]): Promise<boolean> {
  const fingerprintPath = outputPath
    ? readTarget(outputPath, ARTIFACT_FINGERPRINT)
    : openloreReadTarget(directory, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_FINGERPRINT);
  try {
    const stored = JSON.parse(await readFile(fingerprintPath, 'utf-8'));
    if (stored?.truncated) return false;
    // MCP uses the configured mapper limits without CLI overrides.
    if (!settings && !outputPath) {
      const { readOpenLoreConfig } = await import('../config-manager.js');
      settings = analysisInputs(await readOpenLoreConfig(directory)).settings;
      if (stored?.inputsSha256 && !settings) return false;
    }
    if (settings) {
      const inputs = await transferInputsDigest(directory, settings);
      if (stored?.inputsSha256 !== inputs) return false;
      // A non-portable OpenSpec layout can still reuse a local analysis.
      if (!inputs && stored?.settingsSha256 !== createHash('sha256').update(JSON.stringify(settings)).digest('hex')) return false;
    }
    const directoryPath = outputPath ?? openloreReadTarget(directory, OPENLORE_ANALYSIS_SUBDIR);
    for (const name of ['reindex-pending.json', 'reindex-state.json']) {
      try {
        const state = JSON.parse(await readFile(readTarget(directoryPath, name), 'utf8'));
        if (state.analysis === stored.computedAt && state.incremental) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    }
    return stored?.algorithm === FINGERPRINT_ALGORITHM &&
      typeof stored.hash === 'string' && stored.hash === await computeProjectFingerprint(directory);
  } catch {
    return false;
  }
}

// ============================================================================
// BIDIRECTIONAL CODE ↔ SPEC LINKING (#4)
// ============================================================================

export interface MappingEntry {
  requirement: string;
  service: string;
  domain: string;
  specFile: string;
  functions: Array<{ name: string; file: string; line: number; kind: string; confidence: string }>;
}

export interface MappingIndex {
  /** filePath → list of mapping entries that reference it */
  byFile: Map<string, MappingEntry[]>;
  /** domain → list of mapping entries for that domain */
  byDomain: Map<string, MappingEntry[]>;
  entries: MappingEntry[];
}

/** Cache for mapping indices, keyed by directory path */
const mappingCache = new Map<string, MappingIndex>();

/** Load and index mapping.json for bidirectional lookup. Returns null if not found. */
export async function loadMappingIndex(absDir: string, retryCount: number = 1): Promise<MappingIndex | null> {
  // Check cache first
  const cacheKey = absDir;
  const cached = mappingCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  
  const loadAttempt = async (attempt: number): Promise<MappingIndex | null> => {
    // Perimeter, not a lexical join. `mapping.json` is the index behind search_code,
    // get_spec, search_specs and unified_search, so a `<root>/.openlore` symlinked at
    // a neighbouring repository turned every one of them into a reader of that
    // repository. Derived before the try: a refusal must not be filed under "no
    // mapping found" together with the ordinary ENOENT.
    const mappingPath = openloreReadTarget(absDir, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_MAPPING);
    try {
      // mcp-security: "Parsing SHALL bound input size" covers mapping.json too, not
      // just llm-context.json. Without this, an oversized artifact spends the read
      // before failing — and past the string ceiling it cannot be read at all.
      const st = await stat(mappingPath);
      if (st.size > ARTIFACT_MAX_BYTES) {
        logger.warning(
          `mapping.json is ${st.size.toLocaleString('en-US')} bytes — over the ` +
          `${ARTIFACT_MAX_BYTES.toLocaleString('en-US')} byte ceiling, so it cannot be loaded. ` +
          `Re-run analyze with a narrower surface (analysis.excludePatterns / --exclude).`
        );
        return null;
      }
      const raw = await readFile(mappingPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      // Untrusted artifact: validate top-level shape before use. A malformed
      // mapping.json (non-object, or no `mappings` array) fails closed — retrying
      // can't fix a shape mismatch, so return null directly.
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as { mappings?: unknown }).mappings)) {
        return null;
      }
      const data = parsed as { mappings: MappingEntry[] };
      const entries = data.mappings ?? [];
      
      const byFile = new Map<string, MappingEntry[]>();
      const byDomain = new Map<string, MappingEntry[]>();
      
      for (const entry of entries) {
        // index by domain
        const domainList = byDomain.get(entry.domain) ?? [];
        domainList.push(entry);
        byDomain.set(entry.domain, domainList);
        
        // index by each referenced file
        for (const fn of entry.functions) {
          if (!fn.file || fn.file === '*') continue;
          const fileList = byFile.get(fn.file) ?? [];
          // avoid duplicates (same requirement may appear multiple times per file)
          if (!fileList.includes(entry)) fileList.push(entry);
          byFile.set(fn.file, fileList);
        }
      }
      
      const result = { byFile, byDomain, entries };
      // Cache the result
      mappingCache.set(cacheKey, result);
      return result;
    } catch (error) {
      if (attempt < retryCount && error instanceof Error) {
        const delay = Math.pow(2, attempt) * 100; // Exponential backoff: 200ms, 400ms, 800ms...
        await new Promise(resolve => setTimeout(resolve, delay));
        return loadAttempt(attempt + 1);
      }
      return null;
    }
  };
  
  return loadAttempt(1);
}

/** Clear the mapping cache. Useful for tests to reset state. */
export function clearMappingCache(): void {
  mappingCache.clear();
}

/** Summarise which specs cover a given file path (for search_code enrichment). */
export function specsForFile(index: MappingIndex, filePath: string): Array<{ requirement: string; domain: string; specFile: string }> {
  const entries = index.byFile.get(filePath) ?? [];
  // deduplicate by requirement
  const seen = new Set<string>();
  return entries
    .filter(e => { const k = `${e.domain}::${e.requirement}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map(e => ({ requirement: e.requirement, domain: e.domain, specFile: e.specFile }));
}

/** Return functions that implement a given domain/specFile (for search_specs enrichment). */
export function functionsForDomain(index: MappingIndex, domain: string): Array<{ name: string; file: string; line: number; kind: string; confidence: string; requirement: string }> {
  const entries = index.byDomain.get(domain) ?? [];
  const result: Array<{ name: string; file: string; line: number; kind: string; confidence: string; requirement: string }> = [];
  for (const entry of entries) {
    for (const fn of entry.functions) {
      if (fn.name === '*') continue;
      result.push({ ...fn, requirement: entry.requirement });
    }
  }
  return result;
}
