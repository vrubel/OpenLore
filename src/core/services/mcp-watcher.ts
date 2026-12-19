/**
 * McpWatcher — incremental re-indexer for the MCP server's --watch mode.
 *
 * Updates signatures, graph subsets, text lines and function records for
 * changed files. Keyword indexes stay live with embedding calls disabled.
 *
 * Spec 13.1 (watch-mode performance): freshness is O(change), not O(repo).
 *   • Per-file events COALESCE into one batched flush (single debounce timer +
 *     hard max-batch ceiling), so a burst / branch-switch runs the pipeline once,
 *     not once per file.
 *   • The patched llm-context is handed to the MCP read cache in place
 *     (primeContextCache), so the next tool call is a cache HIT — no 2.1 MB
 *     cold re-parse — even after the disk write.
 *   • VectorIndex.updateFiles rebuilds changed rows and republishes the corpus
 *     on a separate lane so signature freshness never blocks on embedding.
 *   • VCS-flood / bulk batches are detected and collapsed to a single refresh.
 *   • stderr emits one summary line per batch by default (per-file detail behind
 *     OPENLORE_WATCH_DEBUG).
 */

import { readFile, writeFile, readdir, rename, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { spawn } from 'node:child_process';
import chokidar, { type FSWatcher } from 'chokidar';
import { extractSignatures, detectLanguage } from '../analyzer/signature-extractor.js';
import type { FunctionNode } from '../analyzer/call-graph.js';
import { isTestFile } from '../analyzer/test-file.js';
import { regularFile } from '../drift/index-worktree.js';
import { EdgeStore } from './edge-store.js';
import { computeProjectFingerprint, primeContextCache, type CachedContext } from './mcp-handlers/utils.js';
import { publishedAnalysisFingerprint } from '../analyzer/vector-store.js';
import { rememberDelta, readState, PENDING_FILE } from '../drift/reindex-state.js';
import {
  OPENLORE_DIR,
  OPENLORE_ANALYSIS_SUBDIR,
  ARTIFACT_LLM_CONTEXT,
  ARTIFACT_DEPENDENCY_GRAPH,
  WATCH_DEBOUNCE_MS,
  WATCH_MAX_BATCH_MS,
  WATCH_BULK_THRESHOLD,
  WATCH_EMBED_FILE_CEILING,
  WATCH_VCS_SETTLE_MS,
  OPENLORE_CONFIG_REL_PATH,
} from '../../constants.js';
import { stringifyArtifact } from '../analyzer/artifact-json.js';
import { encodeDependencyGraph, parseDependencyGraph, refreshGraphCounts } from '../analyzer/dependency-graph-io.js';
import type { DependencyGraphResult, DependencyNode } from '../analyzer/dependency-graph.js';
import { attachCallGraphFromStore } from './call-graph-loader.js';
import { ensureWriteDir } from './write-target.js';

// Languages the watcher incrementally re-graphs on edit. MUST include every
// graphable language whose extension is in SOURCE_EXTENSIONS, otherwise editing
// such a file makes buildGraphSubset return empty and the swap WIPES that file's
// nodes/edges/overlay until the next full analyze (a graph-coverage regression).
// C/C#/PHP/Kotlin grammars are optional deps: if absent, buildGraphSubset fails
// soft to empty and the file simply isn't re-graphed (same as full analyze).
const CALL_GRAPH_LANGS = new Set([
  'Python', 'TypeScript', 'JavaScript', 'Go', 'Rust', 'Ruby', 'Java', 'C++', 'Swift',
  'C', 'C#', 'PHP', 'Kotlin',
]);
/** Max callerFiles to re-parse in a single watch event (guards against high-fanIn renames). */
const CALLER_REPARSE_LIMIT = 10;

/**
 * The call graph an OLDER analysis carries inline in llm-context.json, or
 * undefined for the current format (where it lives in call-graph.db).
 *
 * Reads the property descriptor rather than the property: for the current format
 * `callGraph` is a lazy getter, and touching it would materialize the entire
 * graph — which is precisely what the caller is trying to avoid.
 */
function inlineCallGraph(context: CachedContext): CachedContext['callGraph'] | undefined {
  const desc = Object.getOwnPropertyDescriptor(context, 'callGraph');
  return desc && 'value' in desc ? (desc.value as CachedContext['callGraph']) : undefined;
}

/**
 * Session-global latch: a SCHEMA_VERSION bump wipes the graph store, and an
 * incremental update can't repair it — only a full `analyze` can. We schedule
 * exactly one background rebuild per process (Spec 26 B10). Latched (never
 * cleared) so a persistently-failing rebuild can't spin into a loop; on failure
 * we fall back to the existing "run analyze" note.
 */
let backgroundRebuildTriggered = false;

/**
 * A full analysis indexes no lines for a file it cannot read. Reindex does the
 * same instead of failing; a file removed meanwhile needs no notice. Returns
 * whether the file was skipped, so the caller can read it again next time.
 */
export function skipUnreadableText(rel: string, err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return false;
  process.stderr.write(
    `[warn] The text index skips ${rel}, which cannot be read (${code ?? (err as Error).message}), as a full analysis does. ` +
    'Make it readable; the next reindex reads it again, or run "openlore analyze --force".\n',
  );
  return true;
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface McpWatcherOptions {
  /** Absolute path to the project root being watched */
  rootPath: string;
  /** Absolute path to .openlore/analysis/ — where llm-context.json lives */
  outputPath?: string;
  /** Milliseconds to debounce file-change events (default: WATCH_DEBOUNCE_MS) */
  debounceMs?: number;
  /** Hard flush ceiling under a continuous change stream (default: WATCH_MAX_BATCH_MS) */
  maxBatchMs?: number;
  /** Batch size that trips VCS-flood handling (default: WATCH_BULK_THRESHOLD) */
  bulkThreshold?: number;
  /** Allow embedding service calls. Keyword indexes always refresh. */
  embed?: boolean;
  /** Above this many watched source files, disable live embedding calls. */
  embedFileCeiling?: number;
  /** Extra glob patterns to ignore in addition to defaults */
  ignore?: string[];
  /**
   * Fired after each coalesced batch is flushed to disk (signatures + vector).
   * Lets a host — e.g. the `openlore serve` daemon — schedule heavier work, such
   * as a debounced full call-graph re-analyze, off the watcher's own lane. The
   * watcher deliberately excludes the call graph (too expensive synchronously),
   * so this is the seam where continuous call-graph freshness is layered on.
   */
  onBatchFlushed?: (changedAbsPaths: string[]) => void;
}

interface ChangedFile {
  rel: string;
  content: string;
}

interface BatchOptions {
  syncFlush?: boolean;
  /** A one-shot reindex must report failures before the CLI advances its marker. */
  strict?: boolean;
  fingerprint?: () => Promise<string | null>;
  replay?: Set<string>;
  /** Coalesce source and literal-only edits into a single text table publication. */
  textBatch?: { changed: ChangedFile[]; deleted: string[] };
}

export const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|php|cs|cpp|cc|cxx|h|hpp|c|swift)$/;
// HTML is watched too. detectLanguage() returns 'unknown' for it, so it takes a
// dedicated path: an edit refreshes the literal-text line index, the inline-
// <script> call-graph nodes (blanked → JavaScript in buildGraphSubset), and the
// dependency-graph asset edges (<script src>/<link rel=stylesheet>). Letting HTML
// into the call-graph loop REQUIRES the buildGraphSubset blanking — otherwise the
// atomic swap would delete a page's inline-script nodes on every edit.
export const HTML_EXTENSIONS = /\.html?$/i;

// Directory NAMES that must never be watched. Build-output and dependency
// directories can hold hundreds of thousands of files (a Rust `target/` is
// routinely tens of GB), so watching them is both wasteful and a hard EMFILE
// trigger on the first tool call.
//
// Matched against root-RELATIVE path segments (see isIgnoredRelPath), which is
// what makes this robust:
//   • The ignored directory ITSELF matches (not just its children), so chokidar
//     prunes the whole subtree and never opens FDs inside it — the actual EMFILE
//     fix. A naive `path.includes('/target/')` check only matches descendants,
//     so chokidar still descends into target/ and readdir-storms before pruning.
//   • Only segments BELOW the watch root are considered, so a repo that happens
//     to live under e.g. /home/user/dist/myapp is not wrongly ignored.
const IGNORED_DIR_NAMES = new Set([
  // VCS / openlore
  '.git', '.hg', '.svn', '.openlore',
  // JS / TS
  'node_modules', 'dist', 'build', '.next', '.nuxt', '.svelte-kit',
  '.turbo', '.parcel-cache', '.cache', 'coverage', '.vite',
  // Rust
  'target',
  // Python
  '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache',
  '.tox', '.ruff_cache',
  // Go / vendored deps
  'vendor',
  // JVM
  '.gradle',
  // .NET
  'obj',
  // Editor metadata
  '.idea',
]);
const IGNORED_SUFFIXES = ['.test.ts', '.test.js', '.spec.ts', '.spec.js'];

/**
 * True if a root-relative path should never be watched. Evaluated as a cheap
 * segment scan before any FD is opened, so it stays allocation-light. A path is
 * ignored if ANY of its segments is a known build/dependency/VCS directory
 * name, or it has a test-file suffix. Exported for testing.
 *
 * @param relPath path relative to the watch root (forward- or back-slashed)
 */
export function isIgnoredRelPath(relPath: string): boolean {
  if (!relPath || relPath === '.') return false;
  const segments = relPath.split(/[/\\]/);
  for (const seg of segments) {
    if (IGNORED_DIR_NAMES.has(seg)) return true;
  }
  for (const suf of IGNORED_SUFFIXES) {
    if (relPath.endsWith(suf)) return true;
  }
  return false;
}

// ── McpWatcher ────────────────────────────────────────────────────────────────

export class McpWatcher {
  private readonly rootPath: string;
  private outputPath: string;
  /** True when the caller pinned an explicit outputPath — then we do not re-derive. */
  private readonly pinnedOutputPath: boolean;
  private readonly contextPath: string;

  /**
   * Re-derive the output directory through the perimeter before a write cycle.
   *
   * The constructor's approval is a seed, not a licence for the process lifetime: a
   * watcher runs for hours, and swapping `.openlore` for a symlink 30 seconds in used
   * to send every subsequent re-index outside the root while the real index stopped
   * moving. Re-deriving per cycle bounds the exposure to a single cycle, and any swap
   * is refused loudly rather than followed.
   */
  private resolveOutputPath(): string {
    if (this.pinnedOutputPath) return this.outputPath;
    this.outputPath = ensureWriteDir(this.rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    return this.outputPath;
  }
  private readonly debounceMs: number;
  private readonly maxBatchMs: number;
  private readonly bulkThreshold: number;
  private readonly embedFileCeiling: number;
  private readonly extraIgnore: string[];
  private readonly debug: boolean;
  private readonly onBatchFlushed?: (changedAbsPaths: string[]) => void;

  private fsWatcher?: FSWatcher;
  private gitWatcher?: FSWatcher;

  // ── Coalescing queue (Step 1) ──────────────────────────────────────────────
  private pending = new Set<string>();              // absolute paths awaiting a flush
  private pendingDeletions = new Set<string>();     // absolute paths of unlinked files
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private maxBatchTimer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;                   // single-flight for the signature flush
  private vcsBulkFlag = false;                       // set by the .git ref watcher

  // ── Embedding lane (Step 4 — decoupled, lower priority) ─────────────────────
  private embed: boolean;
  private embedDegraded = false;                     // auto-degraded on a too-large tree
  private embedFiles = new Map<string, string>();    // rel → content awaiting embed
  private embedNodes = new Map<string, FunctionNode>(); // id → node awaiting embed
  private embedTimer?: ReturnType<typeof setTimeout>;
  private embedRunning?: Promise<void>;
  private lastEmbedContext?: CachedContext;
  private vectorRebuild: string | null = null;      // semantic index refused an incremental update
  private vectorPublished = false;                   // an incremental vector update was published
  private textSkipped = new Set<string>();           // files the text index could not read in reindexDelta

  constructor(options: McpWatcherOptions) {
    this.rootPath   = options.rootPath;
    // Perimeter-derived. NOTE the constructor only seeds it: `resolveOutputPath()`
    // re-derives before every re-index. Checking once per PROCESS was the worse half
    // of the TOCTOU finding — a watcher lives for hours, so one approval at startup
    // licensed every write until shutdown, and a swap 30 seconds in sent the entire
    // subsequent stream of re-indexing outside the root.
    this.outputPath = options.outputPath
      ?? ensureWriteDir(options.rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    this.pinnedOutputPath = options.outputPath !== undefined;
    this.contextPath = join(this.outputPath, ARTIFACT_LLM_CONTEXT);
    this.debounceMs  = options.debounceMs ?? WATCH_DEBOUNCE_MS;
    this.maxBatchMs  = options.maxBatchMs ?? WATCH_MAX_BATCH_MS;
    this.bulkThreshold = options.bulkThreshold ?? WATCH_BULK_THRESHOLD;
    this.embedFileCeiling = options.embedFileCeiling ?? WATCH_EMBED_FILE_CEILING;
    this.embed       = options.embed ?? true;
    this.extraIgnore = options.ignore ?? [];
    this.debug       = !!process.env.OPENLORE_WATCH_DEBUG;
    this.onBatchFlushed = options.onBatchFlushed;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    // Auto-degrade live embedding on very large trees (Step 4). Counting is
    // bounded — it stops as soon as the ceiling is exceeded.
    if (this.embed) {
      const count = await this.countSourceFiles(this.embedFileCeiling + 1);
      if (count > this.embedFileCeiling) {
        this.embedDegraded = true;
        process.stderr.write(
          `[mcp-watcher] ${count}+ source files exceed the live-embed ceiling ` +
          `(${this.embedFileCeiling}); live embedding calls disabled\n`
        );
      }
    }

    await new Promise<void>((resolve, reject) => {
      const extraIgnore = this.extraIgnore;
      const rootPath = this.rootPath;
      this.fsWatcher = chokidar.watch(rootPath, {
        // Resolve each candidate to a root-relative path first, then prune by
        // directory name. This prunes the ignored directory itself (chokidar
        // never opens FDs inside it — the EMFILE fix) without false-matching on
        // parent path components above the watch root.
        ignored: (filePath: string) => {
          const rel = relative(rootPath, filePath);
          return isIgnoredRelPath(rel) || extraIgnore.some((p) => rel.includes(p));
        },
        persistent: true,
        ignoreInitial: true,
        followSymlinks: false,
        awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
      });

      const watched = (p: string): boolean => SOURCE_EXTENSIONS.test(p) || HTML_EXTENSIONS.test(p);
      this.fsWatcher.on('change', (absPath: string) => {
        if (watched(absPath)) this.enqueue(absPath);
      });
      // A new file is indexed via the same change pipeline (insert is a no-op
      // delete + add). ignoreInitial:true means only files created AFTER start
      // fire 'add', so the initial scan never storms this.
      this.fsWatcher.on('add', (absPath: string) => {
        if (watched(absPath)) this.enqueue(absPath);
      });
      // A deleted file must be removed from every lane (call graph, signatures,
      // text-line index, vector index, dependency graph) — otherwise its symbols/
      // edges/lines linger as phantom results until the next full analyze.
      this.fsWatcher.on('unlink', (absPath: string) => {
        if (watched(absPath)) this.enqueueDeletion(absPath);
      });

      this.fsWatcher.on('ready', () => resolve());
      this.fsWatcher.on('error', (err: unknown) => reject(err));
    });

    // Best-effort VCS-flood detection (Step 5): a branch switch / rebase / merge
    // bumps these refs. We never recurse into .git (it stays ignored above); we
    // watch only these specific files, then collapse the churn into one refresh.
    try {
      const gitDir = join(this.rootPath, '.git');
      const refs = ['HEAD', 'index', 'MERGE_HEAD', 'ORIG_HEAD'].map((f) => join(gitDir, f));
      this.gitWatcher = chokidar.watch(refs, {
        persistent: true,
        ignoreInitial: true,
        followSymlinks: false,
      });
      this.gitWatcher.on('all', () => this.onVcsEvent());
    } catch {
      // no .git, or watch failed — VCS detection falls back to the batch-size
      // threshold in handleBatch, which is enough for G3.
    }

    process.stderr.write(
      `[mcp-watcher] watching ${this.rootPath}` +
      `${this.embed && !this.embedDegraded ? '' : ' (no live embeddings)'}\n`
    );
  }

  async stop(): Promise<void> {
    await this.fsWatcher?.close();
    await this.gitWatcher?.close();
    await this.running;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.maxBatchTimer) clearTimeout(this.maxBatchTimer);
    if (this.embedTimer) clearTimeout(this.embedTimer);
    this.debounceTimer = this.maxBatchTimer = this.embedTimer = undefined;
    // Best-effort: drain anything still queued so a save/delete right before
    // shutdown is not lost. Deletions first, then changes (same order as flush).
    if (this.pendingDeletions.size > 0) {
      const dels = Array.from(this.pendingDeletions);
      this.pendingDeletions.clear();
      try { await this.handleDeletions(dels); } catch { /* ignore */ }
    }
    await this.drainEmbeds();
    if (this.pending.size > 0) {
      const batch = Array.from(this.pending);
      this.pending.clear();
      try { await this.handleBatch(batch, { syncFlush: true }); } catch { /* ignore */ }
    }
    process.stderr.write('[mcp-watcher] stopped\n');
  }

  // ── Coalescing (Step 1) ──────────────────────────────────────────────────────

  /**
   * Add a changed path to the pending set and (re)arm a single debounce timer,
   * plus a one-shot hard ceiling so a continuous stream still flushes.
   */
  private enqueue(absPath: string): void {
    this.pending.add(absPath);
    // A re-create supersedes a pending delete for the same path.
    this.pendingDeletions.delete(absPath);
    this.armFlush();
  }

  /** Queue a file deletion for the next flush (reuses the same debounce). */
  private enqueueDeletion(absPath: string): void {
    this.pendingDeletions.add(absPath);
    // A delete supersedes a pending change for the same path.
    this.pending.delete(absPath);
    this.armFlush();
  }

  private armFlush(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.flush(), this.debounceMs);
    if (!this.maxBatchTimer) {
      this.maxBatchTimer = setTimeout(() => this.flush(), this.maxBatchMs);
    }
  }

  /** A .git ref changed — settle, then flush whatever changed as one bulk batch. */
  private onVcsEvent(): void {
    this.vcsBulkFlag = true;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.flush(), WATCH_VCS_SETTLE_MS);
    if (this.debug) {
      process.stderr.write('[mcp-watcher] VCS operation detected — coalescing into one refresh\n');
    }
  }

  /**
   * Drain the pending set into a single batch. Single-flight: if a flush is
   * already running, leave the new paths in `pending` and reschedule once it
   * finishes — never interleave two flushes.
   */
  private flush(): void {
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = undefined; }
    if (this.maxBatchTimer) { clearTimeout(this.maxBatchTimer); this.maxBatchTimer = undefined; }
    if (this.running) return;            // a follow-up is scheduled in finally{}
    if (this.pending.size === 0 && this.pendingDeletions.size === 0) return;

    const batch = Array.from(this.pending);
    const deletions = Array.from(this.pendingDeletions);
    this.pending.clear();
    this.pendingDeletions.clear();
    // Deletions first (remove stale state), then re-index the changed/added files.
    this.running = (async () => {
      if (deletions.length > 0) await this.handleDeletions(deletions);
      if (batch.length > 0) await this.handleBatch(batch);
    })()
      .catch((err) => { process.stderr.write(`[mcp-watcher] error: ${(err as Error).message}\n`); })
      .finally(() => {
        this.running = undefined;
        if (this.pending.size > 0 || this.pendingDeletions.size > 0) {
          this.debounceTimer = setTimeout(() => this.flush(), this.debounceMs);
        }
      });
  }

  // ── Core re-index ──────────────────────────────────────────────────────────

  /**
   * Re-index a single changed file. Exposed for unit testing without needing a
   * real file watcher; flushes synchronously so callers observe the update on
   * disk immediately. Internally this is just a batch of one.
   */
  async handleChange(absPath: string): Promise<void> {
    await this.handleBatch([absPath], { syncFlush: true });
  }

  /**
   * One-shot headless re-index of an EXPLICIT delta — no chokidar, no debounce,
   * no live session. Drives the same incremental pipeline the file watcher uses
   * (deletions first to drop stale state, then changed/added files as ONE batch
   * with syncFlush so the update is on disk before this resolves). This is the
   * primitive behind the `openlore reindex` command, which computes {changed,
   * deleted} from git and calls this directly instead of running a watcher.
   *
   * Preconditions (the caller MUST enforce fail-loud): a prior `analyze` exists
   * (EdgeStore.exists + llm-context present). Without them handleBatch degrades to
   * a signatures-only no-op with a "run analyze first" note — reindex is a delta
   * catch-up, not a cold build. Paths are ABSOLUTE (same contract as handleBatch/
   * handleDeletions). Returns the applied counts for the command summary.
   */
  /**
   * The cause, when the saved semantic index refused an incremental update (that
   * update was not published; the index needs a full `analyze --embed --force`).
   * `reindex` fails on it.
   */
  get vectorRebuildRequired(): string | null {
    return this.vectorRebuild;
  }

  /** Whether this watcher published an incremental vector update (e.g. deletions). */
  get vectorIndexPublished(): boolean {
    return this.vectorPublished;
  }

  /** Files the last reindexDelta left without text lines because it could not read them. */
  get skippedTextPaths(): string[] {
    return [...this.textSkipped].sort();
  }

  private skipText(rel: string, err: unknown): void {
    if (skipUnreadableText(rel, err)) this.textSkipped.add(rel.split(sep).join('/'));
  }

  /**
   * A refused vector update is an outcome, not a transient error: say it on every
   * occurrence (not only in debug) and keep it for the caller. No retry is
   * scheduled — the next change of a file is the next attempt.
   */
  private refusedVectorUpdate(err: unknown): boolean {
    if ((err as Error | undefined)?.name !== 'VectorIndexRebuildRequired') return false;
    const detail = (err as { detail?: unknown }).detail;
    this.vectorRebuild = typeof detail === 'string' ? detail : (err as Error).message;
    process.stderr.write(`[mcp-watcher] vector update refused: ${(err as Error).message}\n`);
    return true;
  }

  async reindexDelta(
    delta: {
      changed?: string[]; deleted?: string[]; textOnly?: ReadonlySet<string>;
      /** Republish whole search tables when their previous contents cannot be trusted. */
      rebuild?: { text?: boolean; functions?: boolean };
    },
    verifiedHash?: string | null,
  ): Promise<{ changed: number; deleted: number }> {
    const deleted = delta.deleted ?? [];
    const changed = delta.changed ?? [];
    // A live graph can already have the new content hash when a search
    // publication failed. Replay pending files even after a watcher restart.
    const prior = await readState(this.resolveOutputPath(), PENDING_FILE);
    await rememberDelta(this.rootPath, this.resolveOutputPath(), [...deleted, ...changed]);
    this.vectorRebuild = null;
    this.vectorPublished = false;
    this.textSkipped.clear();
    // Bind all search tables in this delta to the same source snapshot.
    // A full analysis has its own fingerprint and is deliberately not advanced.
    let basis = verifiedHash === undefined ? undefined : Promise.resolve(verifiedHash);
    const opts: BatchOptions = {
      strict: true, syncFlush: true, replay: new Set(prior?.dirty),
      fingerprint: () => basis ??= computeProjectFingerprint(this.rootPath).catch(error => {
        if (['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ESTALE'].includes(error.code)) return null;
        throw error;
      }),
    };
    const textOnly = delta.textOnly;
    let graphChanged = changed, graphDeleted = deleted;
    // A full text rebuild supersedes per-file line updates of this delta.
    if (delta.rebuild?.text) opts.textBatch = { changed: [], deleted: [] };
    if (textOnly?.size) {
      graphDeleted = deleted.filter(abs => !textOnly.has(abs));
      graphChanged = changed.filter(abs => !textOnly.has(abs));
    }
    if (textOnly?.size && !delta.rebuild?.text) {
      const { TEXT_INDEX_MAX_FILE_BYTES } = await import('../analyzer/text-line-index.js');
      const batch: NonNullable<BatchOptions['textBatch']> = { changed: [], deleted: [] };
      opts.textBatch = batch;
      for (const abs of deleted) {
        if (textOnly.has(abs)) batch.deleted.push(relative(this.rootPath, abs));
      }
      for (const abs of changed) {
        if (!textOnly.has(abs)) continue;
        const rel = relative(this.rootPath, abs);
        try {
          // A file which grew beyond the full walk's size limit must drop its old lines.
          const info = await lstat(abs);
          if (!info.isFile() || info.size > TEXT_INDEX_MAX_FILE_BYTES) batch.deleted.push(rel);
          else batch.changed.push({ rel, content: await readFile(abs, 'utf8') });
        } catch (err) {
          this.skipText(rel, err);
          batch.deleted.push(rel);
        }
      }
    }
    if (graphDeleted.length > 0) await this.handleDeletions(graphDeleted, opts);
    if (graphChanged.length > 0) await this.handleBatch(graphChanged, opts);
    if (delta.rebuild?.functions) await this.rebuildFunctionIndex(opts);
    if (delta.rebuild?.text) {
      await this.rebuildTextIndex(opts);
    } else if (opts.textBatch) {
      const { changed: lines, deleted: removed } = opts.textBatch;
      await this.updateTextLines(lines, opts, removed);
    }
    return { changed: changed.length, deleted: deleted.length };
  }

  /** Same walk, size limit and line split as the full CLI analysis. */
  private async rebuildTextIndex(opts: BatchOptions): Promise<void> {
    const { TextLineIndex, TEXT_INDEX_MAX_FILE_BYTES } = await import('../analyzer/text-line-index.js');
    if (!TextLineIndex.exists(this.outputPath)) return;
    const { FileWalker } = await import('../analyzer/file-walker.js');
    const walk = await new FileWalker(this.rootPath).walk();
    const files: Array<{ filePath: string; content: string }> = [];
    for (const f of walk.files) {
      if (f.size > TEXT_INDEX_MAX_FILE_BYTES) continue;
      try {
        // The walker's relative path, as the full analysis and per-file updates write it.
        files.push({ filePath: f.path, content: await readFile(f.absolutePath, 'utf8') });
      } catch (err) {
        this.skipText(f.path, err);
      }
    }
    const basis = opts.fingerprint ? await opts.fingerprint() : publishedAnalysisFingerprint(this.outputPath);
    await TextLineIndex.build(this.outputPath, files, basis);
  }

  /** Republish the function table from the whole current graph, reusing cached vectors. */
  private async rebuildFunctionIndex(opts: BatchOptions): Promise<void> {
    const { VectorIndex } = await import('../analyzer/vector-index.js');
    if (!VectorIndex.exists(this.outputPath)) return;
    const context = await this.loadContext();
    const graph = context?.callGraph;
    if (!context || !graph) throw new Error('The call graph is unavailable. Run "openlore analyze --force".');
    let embedSvc = null;
    if (this.embed) {
      const { EmbeddingService } = await import('../analyzer/embedding-service.js');
      try {
        embedSvc = EmbeddingService.fromEnv();
      } catch {
        const { readOpenLoreConfig } = await import('./config-manager.js');
        const cfg = await readOpenLoreConfig(this.rootPath);
        embedSvc = cfg ? EmbeddingService.fromConfig(cfg) : null;
      }
    }
    const fileContents = new Map<string, string>();
    for (const path of new Set(graph.nodes.map(n => n.filePath))) {
      try {
        fileContents.set(path, await readFile(join(this.rootPath, path), 'utf-8'));
      } catch { /* a deleted file contributes no skeleton body */ }
    }
    const basis = opts.fingerprint ? await opts.fingerprint() : publishedAnalysisFingerprint(this.outputPath);
    try {
      await VectorIndex.build(
        this.outputPath, graph.nodes, context.signatures ?? [],
        new Set(graph.hubFunctions.map(f => f.id)), new Set(graph.entryPoints.map(f => f.id)),
        embedSvc, fileContents, /* incremental */ true, basis,
      );
      this.vectorPublished = true;
    } catch (err) {
      if (!this.refusedVectorUpdate(err)) throw err;
    }
  }

  /**
   * Process a coalesced batch of changed files as ONE pipeline pass:
   *   • per-file incremental edge update (content-hash skip), all under one open
   *     EdgeStore;
   *   • ONE signature patch + ONE llm-context persist + ONE read-cache handoff;
   *   • ONE vector update (inline when syncFlush, else on the embed lane).
   */
  private async handleBatch(absPaths: string[], opts: BatchOptions = {}): Promise<void> {
    // Re-derive through the perimeter at the head of every write cycle — see
    // resolveOutputPath(). A refusal here must stop the cycle, not crash the watcher.
    try {
      this.resolveOutputPath();
    } catch (err) {
      if (opts.strict) throw err;
      process.stderr.write(
        `Watcher: re-indexing of ${this.rootPath} stopped — its analysis directory is no longer inside ` +
        `this server's write perimeter (${err instanceof Error ? err.message : String(err)}).
`,
      );
      return;
    }
    const t0 = Date.now();
    const consumedVcsBulk = this.vcsBulkFlag;
    this.vcsBulkFlag = false;

    // 1. Resolve + read candidate files (skip tests / unknown langs / deleted).
    const files: Array<{ rel: string; abs: string; content: string }> = [];
    for (const abs of absPaths) {
      const rel = relative(this.rootPath, abs);
      if (isTestFile(rel)) continue;
      // HTML is 'unknown' to detectLanguage but takes the dedicated HTML path
      // (text-line + inline-script call graph + dependency asset edges).
      if (detectLanguage(rel) === 'unknown' && !HTML_EXTENSIONS.test(rel)) continue;
      let content: string;
      try {
        content = await readFile(abs, 'utf-8');
      } catch (err) {
        if (opts.strict) throw err;
        continue; // file may have been deleted between the event and now
      }
      files.push({ rel, abs, content });
    }
    if (files.length === 0) return;
    if (!opts.strict) await rememberDelta(this.rootPath, this.resolveOutputPath(), files.map(f => f.abs));

    // 2. Incremental edge update (CGC _handle_modification algorithm), one open
    //    store for the whole batch. Content-hash skip drops no-op autosaves.
    const changedFiles: ChangedFile[] = [];
    const changedNodes: FunctionNode[] = [];
    const pendingHashes = new Map<string, string>();
    if (EdgeStore.exists(this.outputPath)) {
      const store = EdgeStore.open(EdgeStore.dbPath(this.outputPath));
      try {
        // Schema-bump guard: opening a stale-version DB wipes it (rebuild-on-bump).
        // An incremental per-file update on a wiped store would leave a PARTIAL graph
        // (only the changed file's nodes). Skip it — a full `analyze` must rebuild.
        if (store.wasReset) {
          if (opts.strict) throw new Error('The graph index was reset. Run "openlore analyze --force".');
          process.stderr.write(
            '[mcp-watcher] graph index was reset by a schema-version upgrade — scheduling a background rebuild. ' +
            'Skipping incremental update to avoid a partial graph.\n'
          );
          this.scheduleBackgroundRebuild();
        }
        for (const f of files) {
          if (store.wasReset) break;
          const newHash = createHash('sha256').update(f.content).digest('hex');
          if (store.getFileHash(f.rel) === newHash && !opts.replay?.has(f.rel.split(sep).join('/'))) continue; // no-op autosave

          // Reverse lookup BEFORE delete so we know which files call into this one.
          const callerFiles = store.getCallerFiles(f.rel);
          // Re-parse BEFORE mutating DB — graph stays readable (old state) during
          // parse. Seed resolution with all known nodes so re-parsed callers'
          // cross-file calls don't degrade to `external::`.
          const resolutionNodes = store.getAllInternalNodes();
          const { edges: newEdges, nodes: newNodes, cfgs: newCfgs } =
            await buildGraphSubset(f.rel, f.content, callerFiles, this.rootPath, resolutionNodes);

          // Atomic swap so concurrent MCP reads never see a torn graph.
          store.transaction(() => {
            store.deleteEdgesForFile(f.rel);
            for (const cf of callerFiles.slice(0, CALLER_REPARSE_LIMIT)) {
              store.deleteOutgoingEdgesForFile(cf);
            }
            // Recompute only THIS file's overlay records — intra-procedural, so
            // caller files' overlays stay valid (spec: add-intraprocedural-cfg-dataflow-overlay).
            store.deleteCfgForFile(f.rel);
            // Swap the file's nodes KEEPING hub / entry-point membership and graph
            // position: those are whole-repository properties that re-parsing one
            // file cannot recompute, and the store is now their only home (PDLC-156).
            store.replaceFileNodes(f.rel, newNodes);
            store.insertEdges(newEdges);
            store.insertCfgs(newCfgs);
            // A failed one-shot pass must replay this file, even when the graph
            // already contains the new nodes or the user reverts the edit.
            if (opts.strict) {
              store.deleteFileHash(f.rel);
              pendingHashes.set(f.rel, newHash);
            } else {
              store.setFileHash(f.rel, newHash);
            }
          });

          changedFiles.push({ rel: f.rel, content: f.content });
          for (const n of newNodes) changedNodes.push(n);
          if (this.debug) {
            process.stderr.write(
              `[mcp-watcher] graph: ${f.rel} (+${newNodes.length} nodes, +${newEdges.length} edges, ${callerFiles.length} callers)\n`
            );
          }
        }
      } finally {
        store.close();
      }
    } else {
      // No edge store yet — still refresh signatures for every candidate.
      for (const f of files) changedFiles.push({ rel: f.rel, content: f.content });
    }

    if (changedFiles.length === 0) return; // every event was a no-op autosave

    // 3. Signatures: load context (shared in-memory cache), patch all changed
    //    files, then ONE persist + read-cache handoff (Step 2). The handoff
    //    means the next tool call is a cache HIT — no cold 2.1 MB re-parse.
    const context = await this.loadContext();
    if (!context) {
      if (opts.strict) throw new Error(`Cannot read ${this.contextPath}. Run "openlore analyze".`);
      process.stderr.write(`[mcp-watcher] no context at ${this.contextPath} — run analyze first\n`);
      return;
    }
    if (!context.signatures) context.signatures = [];
    for (const f of changedFiles) {
      const newMap = extractSignatures(f.rel, f.content);
      const idx = context.signatures.findIndex((m) => m.path === f.rel);
      if (idx >= 0) context.signatures[idx] = newMap;
      else context.signatures.push(newMap);
    }
    await this.persistContext(context);

    // 3.5. Literal-text line index — keep it fresh for the changed files
    //      (source + HTML). Runs regardless of the embed setting (BM25-only).
    //      File deletions are handled separately by handleDeletions (the 'unlink'
    //      lane), which drops the removed file's lines from this index.
    if (opts.textBatch) {
      for (const f of changedFiles) opts.textBatch.changed.push(f);
    } else await this.updateTextLines(changedFiles, opts);

    // 3.6. Dependency graph — keep dependency-graph.json's file→file import edges
    //      live (get_file_dependencies reads that static artifact). Incremental,
    //      O(change): re-resolve the changed files' imports and splice their
    //      edges, recompute in/out-degree. Global metrics (pageRank, clusters,
    //      betweenness) are O(graph) and left to the next full `analyze`.
    await this.updateDependencyGraph(changedFiles, opts.strict);

    // 4. Vector update — decoupled from signature freshness (Step 4).
    const isBulk = consumedVcsBulk || changedFiles.length >= this.bulkThreshold;
    // An empty graph after removing the last function is still a real change.
    if (EdgeStore.exists(this.outputPath) || inlineCallGraph(context)) {
      if (opts.syncFlush) {
        // Direct handleChange path: inline so callers/tests observe it.
        await this.updateVectors(context, changedFiles, changedNodes, opts);
      } else {
        // Watcher path: schedule on the lower-priority embed lane. On a bulk
        // event this still collapses to a single deferred pass.
        this.scheduleEmbed(context, changedFiles, changedNodes);
      }
    }

    if (pendingHashes.size && !this.vectorRebuild) {
      const store = EdgeStore.open(EdgeStore.dbPath(this.outputPath));
      try {
        store.transaction(() => {
          for (const [rel, hash] of pendingHashes) store.setFileHash(rel, hash);
        });
      } finally {
        store.close();
      }
    }

    // 5. One summary line per batch (Step 6). Per-file detail is behind debug.
    const n = changedFiles.length;
    process.stderr.write(
      `[mcp-watcher] ${isBulk ? `coalesced ${n} changes` : `updated ${n} file${n === 1 ? '' : 's'}`} (${Date.now() - t0}ms)\n`
    );

    // Real change flushed (signatures + edges patched on disk). Hand off to any
    // host lane — e.g. serve's debounced call-graph re-analyze. Reached only when
    // a meaningful batch was processed (the no-op early returns above skip it).
    // Best-effort: a host callback error must never break the watcher.
    try { this.onBatchFlushed?.(absPaths); } catch { /* host lane is best-effort */ }
  }

  /**
   * Self-heal a schema-reset graph by spawning one detached `analyze --force`
   * (BM25-only, no network). Runs at most once per process (`backgroundRebuild
   * Triggered`); a spawn failure logs and falls back to the existing "run
   * analyze" note rather than retrying — no thundering herd, no loop (B10).
   */
  private scheduleBackgroundRebuild(): void {
    if (backgroundRebuildTriggered) return;
    backgroundRebuildTriggered = true;
    const cli = process.argv[1];
    if (!cli) {
      process.stderr.write('[mcp-watcher] cannot locate the openlore CLI to auto-rebuild — run "openlore analyze".\n');
      return;
    }
    try {
      const child = spawn(
        process.execPath,
        [cli, 'analyze', '--force', '--no-embed', '--output', this.resolveOutputPath()],
        { cwd: this.rootPath, stdio: 'ignore', detached: true }
      );
      child.on('error', (err) => {
        process.stderr.write(`[mcp-watcher] background rebuild failed to start (${err.message}) — run "openlore analyze".\n`);
      });
      child.unref();
      process.stderr.write('[mcp-watcher] background "openlore analyze --force" started; the graph will self-heal shortly.\n');
    } catch (err) {
      process.stderr.write(`[mcp-watcher] background rebuild could not be spawned (${(err as Error).message}) — run "openlore analyze".\n`);
    }
  }

  // ── llm-context load + persistence + read-cache handoff (Step 2) ─────────────

  /**
   * True when this watcher writes to the canonical `<root>/.openlore/analysis`
   * layout that the MCP read handlers cache against. Only then is the shared
   * in-memory read cache (primeContextCache) the right channel to prime; a custom
   * `outputPath` (tests / non-standard installs) writes only to disk.
   */
  private get usesStandardLayout(): boolean {
    return this.outputPath === join(this.rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  }

  /**
   * Load the context the watcher is about to patch. This ALWAYS reads fresh from
   * disk — never through the shared read cache — because the cache is a read-path
   * (tool-call) optimization, and patching a possibly-stale cached object could
   * silently drop signatures written by a concurrent `analyze` between events.
   * The writer reads ground truth; persistContext then primes the read cache with
   * the result so the next tool call is still a hit (Step 2a, G1).
   */
  private async loadContext(): Promise<CachedContext | null> {
    try {
      const raw = await readFile(this.contextPath, 'utf-8');
      const ctx = JSON.parse(raw) as CachedContext;
      // The graph is not in the artifact any more (PDLC-156) — attach it from
      // call-graph.db, NON-enumerably: the embed lane reads `context.callGraph`,
      // while persistContext must never write it back into the artifact. Lazy, so
      // a pass that only touches signatures never materializes the graph.
      return attachCallGraphFromStore(ctx, this.outputPath, { enumerable: false });
    } catch {
      return null;
    }
  }

  private async persistContext(context: CachedContext): Promise<void> {
    this.resolveOutputPath();   // perimeter re-check immediately before the write
    // Strip the runtime-only EdgeStore handle and the DB-only CFG overlay before
    // serializing. Copy-then-delete rather than destructuring: the call graph is a
    // lazy getter over call-graph.db (PDLC-156), and naming it in a destructuring
    // pattern would materialize the whole graph on every incremental write only to
    // throw it away. The spread skips it — it is deliberately non-enumerable — so a
    // freshly-analyzed context stays graph-free on disk without a `delete` here.
    //
    // An analysis taken by an OLDER version is the opposite case: its graph is a
    // real inline property with no copy in any database, so the spread keeps it and
    // we leave it alone. Deleting it would destroy the only copy on the first
    // autosave — turning "old analysis still works" into a silent data loss.
    const serializable = { ...context } as Partial<CachedContext> & { edgeStore?: unknown };
    delete serializable.edgeStore;
    delete serializable.cfgs;
    // Same writer as `analyze` (artifact-generator): compact, and loud about the
    // V8 string ceiling. This path rewrites the WHOLE llm-context.json, so
    // pretty-printing here would have re-inflated it by ~40% on the first
    // incremental update and silently undone what analyze just saved — and an
    // overflow would have surfaced as a bare "reindex failed: Invalid string
    // length" with no artifact name and no lever.
    await writeFile(
      this.contextPath,
      stringifyArtifact(serializable, ARTIFACT_LLM_CONTEXT, {
        configPath: join(this.rootPath, OPENLORE_CONFIG_REL_PATH),
      }),
      'utf-8'
    );
    // Hand the patched object back to the read cache, aligned to the new on-disk
    // mtime, so the next tool call is a cache hit (no cold re-parse). This is the
    // fix for root-cause item 2 (mtime bump forcing a full re-read). Only valid
    // for the canonical layout the read handlers cache against.
    if (this.usesStandardLayout) await primeContextCache(this.rootPath, context);
  }

  // ── Embedding lane (Step 4) ──────────────────────────────────────────────────

  /** Re-parsing a file also supersedes functions dropped since its previous save. */
  private dropQueuedFiles(rels: Set<string>): void {
    for (const rel of rels) this.embedFiles.delete(rel);
    for (const [id, node] of this.embedNodes) {
      if (rels.has(node.filePath)) this.embedNodes.delete(id);
    }
  }

  private scheduleEmbed(context: CachedContext, changedFiles: ChangedFile[], nodes: FunctionNode[]): void {
    this.dropQueuedFiles(new Set(changedFiles.map(f => f.rel)));
    for (const f of changedFiles) this.embedFiles.set(f.rel, f.content);
    for (const node of nodes) this.embedNodes.set(node.id, node);
    this.lastEmbedContext = context;
    if (this.embedTimer) clearTimeout(this.embedTimer);
    // Slightly behind the signature debounce so structural freshness always lands
    // first and multiple flushes batch into one embed pass.
    this.embedTimer = setTimeout(() => void this.runEmbedLane(), this.debounceMs);
  }

  /** A delete or shutdown must not race a queued read/modify/publish. */
  private async drainEmbeds(): Promise<void> {
    await this.embedRunning;
    if (this.embedTimer) clearTimeout(this.embedTimer);
    this.embedTimer = undefined;
    await this.runEmbedLane();
  }

  private async runEmbedLane(): Promise<void> {
    if (this.embedRunning) return; // the in-flight pass re-arms in finally
    if (this.embedFiles.size === 0 || !this.lastEmbedContext) return;
    const changedFiles: ChangedFile[] = Array.from(this.embedFiles, ([rel, content]) => ({ rel, content }));
    const nodes = Array.from(this.embedNodes.values());
    const context = this.lastEmbedContext;
    this.embedFiles.clear();
    this.embedNodes.clear();
    this.embedRunning = this.updateVectors(context, changedFiles, nodes);
    try {
      await this.embedRunning;
    } catch (err) {
      process.stderr.write(`[mcp-watcher] embed error: ${(err as Error).message}\n`);
    } finally {
      this.embedRunning = undefined;
      if (this.embedFiles.size > 0) {
        this.embedTimer = setTimeout(() => void this.runEmbedLane(), this.debounceMs);
      }
    }
  }

  /**
   * Row-level vector update for the changed files only (Step 3). Falls back to a
   * silent no-op when no embedding service and no index are available.
   */
  private async updateVectors(
    context: CachedContext, changedFiles: ChangedFile[], changedNodes: FunctionNode[], opts: BatchOptions = {},
  ): Promise<void> {
    try {
      const { VectorIndex } = await import('../analyzer/vector-index.js');
      const { EmbeddingService } = await import('../analyzer/embedding-service.js');
      const { readOpenLoreConfig } = await import('./config-manager.js');

      if (!VectorIndex.exists(this.outputPath)) return;

      let embedSvc: InstanceType<typeof EmbeddingService> | null = null;
      if (this.embed && !this.embedDegraded) {
        try {
          embedSvc = EmbeddingService.fromEnv();
        } catch {
          const cfg = await readOpenLoreConfig(this.rootPath);
          embedSvc = cfg ? EmbeddingService.fromConfig(cfg) : null;
        }
      }
      // Watch mode can run without an embedder. Its durable pending paths
      // let the next configured reindex fill missing vectors incrementally.
      if (!opts.strict && !embedSvc) {
        const blocker = await VectorIndex.incrementalUpdateBlocker(this.outputPath, null, true);
        if (blocker?.reason === 'no-embedder') {
          process.stderr.write('[mcp-watcher] Semantic update pending. Run openlore reindex with the configured embedder.\n');
          return;
        }
      }
      // embedSvc may be null: updateFiles then refreshes a BM25-only corpus,
      // keeping the keyword index live in watch mode; a semantic index it cannot
      // keep valid is left unchanged (VectorIndexRebuildRequired, see below).

      const changedFilePaths = new Set(changedFiles.map((f) => f.rel));
      const fileContents = new Map(changedFiles.map((f) => [f.rel, f.content]));
      // Hub / entry-point membership: read the two sets from the store rather than
      // materializing the whole graph to pick two flags off it (PDLC-156 — the
      // graph is a lazy getter now). An analysis taken by an older version has no
      // store to read, so fall back to its inline graph.
      let hubIds = new Set<string>();
      let entryIds = new Set<string>();
      let storeNodesForChanged: FunctionNode[] = [];
      const storeHasGraph = EdgeStore.exists(this.outputPath) && (() => {
        const es = EdgeStore.open(EdgeStore.dbPath(this.outputPath));
        try {
          hubIds = new Set(es.getHubs(Number.MAX_SAFE_INTEGER).map((n) => n.id));
          entryIds = new Set(es.getEntryPoints(Number.MAX_SAFE_INTEGER).map((n) => n.id));
          if (changedNodes.length === 0) {
            for (const rel of changedFilePaths) storeNodesForChanged.push(...es.getNodesForFile(rel));
          }
          return true;
        } finally {
          es.close();
        }
      })();
      const inline = storeHasGraph ? undefined : inlineCallGraph(context);
      if (inline) {
        hubIds = new Set((inline.hubFunctions ?? []).map((f) => f.id));
        entryIds = new Set((inline.entryPoints ?? []).map((f) => f.id));
        if (changedNodes.length === 0) {
          storeNodesForChanged = (inline.nodes ?? []).filter((n) => changedFilePaths.has(n.filePath));
        }
      } else if (!storeHasGraph) {
        return;
      }
      // Prefer the freshly-parsed nodes; fall back to the stored nodes of the
      // changed files when no edge store seeded them.
      const nodes = changedNodes.length > 0 ? changedNodes : storeNodesForChanged;

      const { embedded, reused, total, hasEmbeddings } = await VectorIndex.updateFiles(
        this.outputPath,
        nodes,
        changedFilePaths,
        context.signatures ?? [],
        hubIds,
        entryIds,
        embedSvc,
        fileContents,
        opts.fingerprint ? await opts.fingerprint() : publishedAnalysisFingerprint(this.outputPath),
      );
      this.vectorPublished = true;

      if (this.debug) {
        process.stderr.write(
          hasEmbeddings
            ? `[mcp-watcher] re-embedded ${changedFilePaths.size} file(s): ${embedded} new, ${reused} reused\n`
            : `[mcp-watcher] refreshed BM25 index for ${changedFilePaths.size} file(s): ${total} functions\n`
        );
      }
    } catch (err) {
      if (this.refusedVectorUpdate(err)) return;
      if (opts.strict) throw err;
      process.stderr.write(`[mcp-watcher] embed error: ${(err as Error).message}\n`);
    }
  }

  /**
   * Row-level literal-text line update for the changed files. No-op when the
   * text-line index has not been built. Never throws into the batch loop.
   */
  private async updateTextLines(changedFiles: ChangedFile[], opts: BatchOptions, deleted: string[] = []): Promise<void> {
    try {
      const { TextLineIndex } = await import('../analyzer/text-line-index.js');
      if (!TextLineIndex.exists(this.outputPath)) return;
      const changed = changedFiles.map((f) => ({ filePath: f.rel, content: f.content }));
      const basis = opts.fingerprint ? await opts.fingerprint() : publishedAnalysisFingerprint(this.outputPath);
      await TextLineIndex.updateFiles(this.outputPath, changed, deleted, basis);
      if (this.debug) {
        process.stderr.write(`[mcp-watcher] text-line index: updated ${changed.length} file(s)\n`);
      }
    } catch (err) {
      if (opts.strict) throw err;
      process.stderr.write(`[mcp-watcher] text-line error: ${(err as Error).message}\n`);
    }
  }

  /**
   * Incrementally patch dependency-graph.json's file→file import edges for the
   * changed files and their affected importers. Reuse the full builder's
   * resolver for both existing edges and imports that had no target. Recompute
   * in/out-degree. HTTP- and call-graph-synthesized edges are preserved (the
   * watcher does not rebuild them). Global metrics (pageRank, betweenness,
   * clusters) are O(graph) and deliberately left to the next full `analyze`.
   * No-op when no dependency graph exists. Never throws into the watch loop.
   */
  private async updateDependencyGraph(changedFiles: ChangedFile[], strict = false, removed = new Set<string>()): Promise<void> {
    await this.patchDependencyGraph(strict, async (graph) => {
      const { ImportExportParser } = await import('../analyzer/import-parser.js');
      const { computeFileImportEdges, importStems } = await import('../analyzer/dependency-graph.js');
      const nodes = new Map(graph.nodes.map(n => [n.id, n]));
      const changed = new Set(changedFiles.map(f => join(this.rootPath, f.rel)));
      const added = new Set([...changed].filter(abs => !nodes.has(abs)));
      const recheck = new Set(changed);
      const relink = new Map<string, Map<string, string>>(); // caller → imported name → target
      if (removed.size) {
        // Remember importers even when the input graph predates importStems.
        // Re-resolution also discovers a fallback file (e.g. lib/index.ts).
        for (const e of graph.edges) {
          if (!e.httpEdge && !e.isCallEdge && removed.has(e.target) && !removed.has(e.source)) recheck.add(e.source);
        }
        graph.nodes = graph.nodes.filter(n => !removed.has(n.id));
      }
      const stems = new Set<string>();
      if (added.size || changedFiles.some(f => f.rel.endsWith('.go'))) {
        for (const abs of added) {
          const name = basename(abs, extname(abs));
          stems.add(name);
          if (name === 'index' || name === '__init__') {
            const dir = basename(dirname(abs));
            stems.add(dir);
            stems.add(basename(dir, extname(dir))); // snapshots with an extension-stripped hint
            stems.add('*');
          }
        }
        for (const n of graph.nodes) {
          // Older snapshots have no hint for an unresolved import. Scan each
          // import-capable file once on the first addition and persist even [].
          if (added.size && ((!n.importStems && /\.(?:[cm]?[jt]sx?|pyw?|java|html?)$/i.test(n.id)) ||
              n.importStems?.some(s => stems.has(s)))) recheck.add(n.id);
          if (n.id.endsWith('.go') && n.missingGoCalls) {
            for (const [name, sibling] of n.missingGoCalls) {
              const target = join(dirname(n.id), sibling);
              if (!sibling.endsWith('.go') || basename(sibling) !== sibling || !changed.has(target)) continue;
              const caller = relative(this.rootPath, n.id);
              const bindings = relink.get(caller) ?? new Map<string, string>();
              bindings.set(name, relative(this.rootPath, target));
              relink.set(caller, bindings);
              recheck.add(n.id);
            }
          }
        }
      }
      // Candidates from a transferred graph must still be local regular files.
      // Split only on native separators. On POSIX a backslash is literal data.
      for (const abs of recheck) {
        if (changed.has(abs)) continue;
        const parts = relative(this.rootPath, abs).split(sep);
        if (parts.some(p => !p || p === '..' || p === '.' || p.toLowerCase() === '.git') ||
            !await regularFile(this.rootPath, parts.join('/'))) {
          recheck.delete(abs);
          relink.delete(relative(this.rootPath, abs));
        }
      }
      const analyses = await new ImportExportParser().parseFiles([...recheck]);

      // Register the entire batch before resolving imports. A renamed/new file
      // can be a dependency of a file listed earlier in the same Git delta.
      for (const [abs, analysis] of analyses) {
        const node = nodes.get(abs);
        if (node) {
          node.importStems = importStems(analysis);
          if (added.size && !changed.has(abs) && !relink.has(relative(this.rootPath, abs)) &&
              !node.importStems.some(s => stems.has(s))) {
            // Migration found no relevant import. Keep this file's graph untouched.
            analyses.delete(abs);
            continue;
          }
          node.exports = analysis.exports;
          continue;
        }
        // As before, newly watched files acquire full scoring on the next analyze.
        graph.nodes.push({
          id: abs,
          file: { path: relative(this.rootPath, abs), absolutePath: abs } as DependencyNode['file'],
          exports: analysis.exports,
          importStems: importStems(analysis),
          metrics: { inDegree: 0, outDegree: 0, betweenness: 0, pageRank: 0 },
        });
      }

      const fileSet = new Set(graph.nodes.map(n => n.id));
      const previousTargets = new Map<string, Set<string>>();
      graph.edges = graph.edges.filter(e => {
        if (!analyses.has(e.source) || e.httpEdge || e.isCallEdge) return true;
        const targets = previousTargets.get(e.source) ?? new Set<string>();
        targets.add(e.target);
        previousTargets.set(e.source, targets);
        return false;
      });
      for (const [abs, analysis] of analyses) {
        const imports = await computeFileImportEdges(abs, analysis, fileSet, this.rootPath);
        graph.edges.push(...imports);
        const caller = relative(this.rootPath, abs);
        const bindings = relink.get(caller) ?? new Map<string, string>();
        for (const edge of imports) {
          const fallback = removed.size > 0 && !previousTargets.get(abs)?.has(edge.target);
          if (edge.isTypeOnly || (!added.has(edge.target) && !fallback)) continue;
          for (const name of edge.importedNames) bindings.set(name, relative(this.rootPath, edge.target));
        }
        if (bindings.size) relink.set(caller, bindings);
      }
      await this.relinkIncomingCalls(relink, changedFiles, nodes);
      return analyses.size > 0 || graph.nodes.length !== nodes.size;
    });
  }

  /** The reverse SQL lookup is empty after a delete or a previously unresolved
   * import. Revisit only matching callers against the now-complete batch. */
  private async relinkIncomingCalls(
    importers: Map<string, Map<string, string>>, changed: ChangedFile[], nodes: ReadonlyMap<string, DependencyNode>,
  ): Promise<void> {
    if (!importers.size || !EdgeStore.exists(this.outputPath)) return;
    const store = EdgeStore.open(EdgeStore.dbPath(this.outputPath));
    try {
      const known = store.getAllInternalNodes();
      const goPackage = (content: string) => /^\s*package\s+(\w+)\b/m.exec(content)?.[1];
      const packages = new Map(changed.filter(f => f.rel.endsWith('.go')).map(f => [f.rel, goPackage(f.content)]));
      for (const [rel, bindings] of importers) {
        if (isTestFile(rel) || !store.getNodesForFile(rel).length) continue;
        const content = await readFile(join(this.rootPath, rel), 'utf-8');
        if (rel.endsWith('.go')) {
          const pkg = goPackage(content);
          for (const [name, target] of bindings) {
            if (!pkg || pkg !== packages.get(target)) bindings.delete(name);
          }
          if (!bindings.size) continue;
        }
        // Prefer nodes from the resolved module over homonyms in unrelated
        // files. A restored module is usually last in the database.
        const imported = (n: FunctionNode) => bindings.get(n.name) === n.filePath;
        const seeds = known.filter(imported);
        for (const n of known) if (!imported(n)) seeds.push(n);
        const { edges } = await buildGraphSubset(rel, content, [], this.rootPath, seeds);
        const restored = edges.filter(e => e.callerId.startsWith(rel + '::') &&
          bindings.get(e.calleeName) === e.calleeId.split('::')[0]);
        if (!restored.length) continue;
        // Keep other outgoing calls, including synthesized cross-file links.
        // Replace a stale external:: call at the same site instead of duplicating it.
        const site = (e: (typeof edges)[number]) => JSON.stringify([e.callerId, e.calleeName, e.line, e.callType]);
        const replaced = new Set(restored.map(site));
        const keep = store.getEdgesForFile(rel).outgoing.filter(old => old.synthesizedBy || !replaced.has(site(old)));
        store.transaction(() => {
          store.deleteOutgoingEdgesForFile(rel);
          store.insertEdges([...keep, ...restored]);
        });
        // A file can reappear before its package or function does. Retire only
        // the sibling calls whose edges were actually committed above.
        const node = nodes.get(join(this.rootPath, rel));
        if (node?.missingGoCalls) {
          node.missingGoCalls = node.missingGoCalls.filter(([name, sibling]) =>
            !restored.some(e => e.calleeName === name && basename(e.calleeId.split('::')[0]) === sibling));
          if (!node.missingGoCalls.length) delete node.missingGoCalls;
        }
      }
    } finally {
      store.close();
    }
  }

  /** Go package siblings have no import declaration. Save only proven calls
   * before removing their SQL edges, so a later checkout can recheck the site. */
  private async rememberGoCallers(store: EdgeStore, deleted: string[], strict: boolean): Promise<void> {
    const missing = new Map<string, Map<string, string>>();
    for (const rel of deleted) {
      if (!rel.endsWith('.go')) continue;
      for (const edge of store.getEdgesForFile(rel).incoming) {
        const caller = edge.callerId.split('::')[0];
        if (edge.callType !== 'direct' || !caller.endsWith('.go') ||
            caller === rel || dirname(caller) !== dirname(rel)) continue;
        const abs = join(this.rootPath, caller);
        const names = missing.get(abs) ?? new Map<string, string>();
        names.set(edge.calleeName, basename(rel));
        missing.set(abs, names);
      }
    }
    if (!missing.size) return;
    await this.patchDependencyGraph(strict, graph => {
      for (const node of graph.nodes) {
        const calls = missing.get(node.id);
        if (calls) node.missingGoCalls = [...new Map([...(node.missingGoCalls ?? []), ...calls])];
      }
      return true;
    });
  }

  /** Share the same rebase and atomic persistence for adds, edits and deletes. */
  private async patchDependencyGraph(
    strict: boolean,
    patch: (graph: DependencyGraphResult) => boolean | Promise<boolean>,
  ): Promise<void> {
    const graphPath = join(this.outputPath, ARTIFACT_DEPENDENCY_GRAPH);
    try {
      let raw: string;
      try {
        raw = await readFile(graphPath, 'utf-8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // optional artifact
        throw err;
      }
      const graph = parseDependencyGraph(raw, this.rootPath);
      if (!await patch(graph)) return;
      const stored = encodeDependencyGraph(graph, this.rootPath);
      refreshGraphCounts(stored);
      const tmp = `${graphPath}.${process.pid}.tmp`;
      await writeFile(tmp, stringifyArtifact(stored, ARTIFACT_DEPENDENCY_GRAPH, {
        configPath: join(this.rootPath, OPENLORE_CONFIG_REL_PATH),
      }));
      await rename(tmp, graphPath);
    } catch (err) {
      if (strict) throw err;
      process.stderr.write(`[mcp-watcher] dependency-graph error: ${(err as Error).message}\n`);
    }
  }

  /**
   * Reconcile file DELETIONS across every lane so a removed file leaves no
   * phantom state: call-graph nodes/edges (incoming and outgoing), signatures,
   * text-line rows, vector rows, and dependency-graph node + edges. Best-effort;
   * a failure in one lane does not block the others.
   */
  private async handleDeletions(absPaths: string[], opts: BatchOptions = {}): Promise<void> {
    if (!opts.strict) await rememberDelta(this.rootPath, this.resolveOutputPath(), absPaths);
    // Deletion is idempotent removal, so no need to filter — each lane no-ops for
    // a path it never indexed. (Watch-ignored paths like *.test.ts never reach
    // here anyway: chokidar prunes them, so no unlink fires.)
    const rels = absPaths.map((abs) => relative(this.rootPath, abs));
    if (rels.length === 0) return;
    this.dropQueuedFiles(new Set(rels));

    // 1. Call-graph store — deleteEdgesForFile removes edges where the file is
    //    caller OR callee, so incoming edges don't dangle.
    if (EdgeStore.exists(this.outputPath)) {
      const store = EdgeStore.open(EdgeStore.dbPath(this.outputPath));
      try {
        await this.rememberGoCallers(store, rels, opts.strict ?? false);
        store.transaction(() => {
          for (const rel of rels) {
            store.deleteEdgesForFile(rel);
            store.deleteNodesForFile(rel);
            store.deleteCfgForFile(rel);
            store.deleteClassesForFile(rel);
            store.deleteFileHash(rel);
          }
        });
      } catch (err) {
        if (opts.strict) throw err;
        process.stderr.write(`[mcp-watcher] delete (graph) error: ${(err as Error).message}\n`);
      } finally {
        store.close();
      }
    }

    // 2. Signatures in llm-context.json.
    const context = await this.loadContext();
    if (!context && opts.strict) throw new Error(`Cannot read ${this.contextPath}. Run "openlore analyze".`);
    if (context?.signatures) {
      const relSet = new Set(rels);
      const kept = context.signatures.filter((m) => !relSet.has(m.path));
      if (kept.length !== context.signatures.length) {
        context.signatures = kept;
        await this.persistContext(context);
      }
    }

    const fingerprint = opts.fingerprint ?? (() => publishedAnalysisFingerprint(this.outputPath));

    // 3. Text-line index — drop the deleted files' lines.
    if (opts.textBatch) {
      for (const rel of rels) opts.textBatch.deleted.push(rel);
    } else await this.updateTextLines([], opts, rels);

    // 4. Vector index — delete the deleted files' rows (no nodes to add).
    try {
      const { VectorIndex } = await import('../analyzer/vector-index.js');
      if (VectorIndex.exists(this.outputPath)) {
        // Wait for an in-flight publication, or its old copy can undo this delete.
        await this.drainEmbeds();
        await VectorIndex.updateFiles(
          this.outputPath, [], new Set(rels), context?.signatures ?? [],
          new Set(), new Set(), undefined, undefined, await fingerprint(),
        );
        this.vectorPublished = true;
      }
    } catch (err) {
      if (!this.refusedVectorUpdate(err)) {
        if (opts.strict) throw err;
        process.stderr.write(`[mcp-watcher] delete (vector) error: ${(err as Error).message}\n`);
      }
    }

    // 5. Dependency graph — remove the deleted nodes and every edge touching them.
    await this.removeFromDependencyGraph(absPaths, opts.strict);

    if (this.debug) {
      process.stderr.write(`[mcp-watcher] reconciled ${rels.length} deletion(s)\n`);
    }
  }

  /**
   * Remove deleted files' nodes and any edge referencing them from
   * dependency-graph.json, recompute degrees, and persist atomically.
   */
  private async removeFromDependencyGraph(absPaths: string[], strict = false): Promise<void> {
    // Encoding prunes non-import edges, rankings and cycles touching removed nodes.
    await this.updateDependencyGraph([], strict, new Set(absPaths));
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────

  /** Bounded count of watched source files; stops early once `cap` is exceeded. */
  private async countSourceFiles(cap: number): Promise<number> {
    let count = 0;
    const walk = async (dir: string): Promise<void> => {
      if (count > cap) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (count > cap) return;
        const abs = join(dir, entry.name);
        const rel = relative(this.rootPath, abs);
        if (entry.isDirectory()) {
          if (!isIgnoredRelPath(rel)) await walk(abs);
        } else if (entry.isFile() && SOURCE_EXTENSIONS.test(entry.name) && !isIgnoredRelPath(rel)) {
          count++;
        }
      }
    };
    await walk(this.rootPath);
    return count;
  }
}

// ── Module helpers ──────────────────────────────────────────────────────────────
// isTestFile is the shared cross-language predicate (../analyzer/test-file.js).
// Incremental graph updates MUST classify tests identically to a full `analyze`,
// or the watcher would add test files (e.g. foo_test.go, tests/foo.py) that a
// full rebuild drops — leaving the incremental graph divergent from the rebuilt one.

/**
 * Re-parse changedFile + up to CALLER_REPARSE_LIMIT callerFiles.
 * Returns fresh edges (all files in subset) and nodes (changedFile only —
 * callerFiles nodes are untouched since their function signatures didn't change).
 *
 * Exported for unit testing (locks the HTML-blanking node-refresh contract).
 */
export async function buildGraphSubset(
  changedRel: string,
  changedContent: string,
  callerFiles: string[],
  rootDir: string,
  resolutionNodes?: import('../analyzer/call-graph.js').FunctionNode[],
): Promise<{
  edges: import('../analyzer/call-graph.js').CallEdge[];
  nodes: import('../analyzer/call-graph.js').FunctionNode[];
  cfgs: Array<{ functionId: string; filePath: string; cfg: import('../analyzer/cfg.js').FunctionCfg }>;
}> {
  let lang = detectLanguage(changedRel);
  let content = changedContent;
  // HTML: blank everything outside inline <script> bodies (offset-preserving) so
  // the JS extractor parses the inline scripts at their true positions. Without
  // this, html is 'unknown' → empty result → the caller's atomic swap would
  // DELETE the page's inline-script nodes on every edit (regression).
  if (lang === 'unknown' && HTML_EXTENSIONS.test(changedRel)) {
    const { extractHtmlScripts } = await import('../analyzer/html-script-extractor.js');
    const blanked = extractHtmlScripts(changedContent);
    if (!blanked) return { edges: [], nodes: [], cfgs: [] }; // no inline JS
    content = blanked;
    lang = 'JavaScript';
  }
  if (!CALL_GRAPH_LANGS.has(lang)) return { edges: [], nodes: [], cfgs: [] };

  const { CallGraphBuilder } = await import('../analyzer/call-graph.js');
  // Use relative paths as node IDs (consistent with analyze output)
  const files: Array<{ path: string; content: string; language: string }> = [
    { path: changedRel, content, language: lang },
  ];

  for (const cf of callerFiles.slice(0, CALLER_REPARSE_LIMIT)) {
    const cfLang = detectLanguage(cf);
    if (!CALL_GRAPH_LANGS.has(cfLang)) continue;
    try {
      const cfContent = await readFile(join(rootDir, cf), 'utf-8');
      files.push({ path: cf, content: cfContent, language: cfLang });
    } catch {
      // skip unreadable files
    }
  }

  const builder = new CallGraphBuilder();
  const result = await builder.build(files, undefined, undefined, resolutionNodes);

  // Only return nodes from changedFile — callerFiles nodes are already in DB and unchanged
  const changedNodes = Array.from(result.nodes.values()).filter((n) => n.filePath === changedRel);

  // CFG/def-use overlay (spec: add-intraprocedural-cfg-dataflow-overlay) for the
  // changed file's functions only — intra-procedural, so caller files' overlays
  // are unaffected by this edit.
  const cfgs: Array<{ functionId: string; filePath: string; cfg: import('../analyzer/cfg.js').FunctionCfg }> = [];
  if (result.cfgs) {
    for (const n of changedNodes) {
      const cfg = result.cfgs.get(n.id);
      if (cfg) cfgs.push({ functionId: n.id, filePath: changedRel, cfg });
    }
  }

  return { edges: result.edges, nodes: changedNodes, cfgs };
}
