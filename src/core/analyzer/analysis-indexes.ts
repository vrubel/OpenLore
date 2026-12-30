import { cleanBuildCommit } from '../drift/index-worktree.js';
import { clearDelta } from '../drift/reindex-state.js';
import { textInputProof } from '../drift/text-inputs.js';
import { attachCallGraphFromStore } from '../services/call-graph-loader.js';
import { invalidateBuildProof } from '../services/mcp-handlers/utils.js';
import { writeUnderApprovedDir } from '../services/write-target.js';
import { publishedAnalysisFingerprint, IndexPublicationError } from './vector-store.js';
import { FilePolicyResolver } from '../configuration/policy.js';
import { realpath } from 'node:fs/promises';
import { findNestedSpecFiles } from '../spec-sources/openspec.js';
import { ANALYSIS_ARTIFACT_MAX_BYTES, readArtifactBounded, readArtifactBytesBounded } from '../../utils/bounded-artifact-read.js';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  ARTIFACT_FINGERPRINT,
  OPENSPEC_DECISIONS_SUBDIR,
  OPENSPEC_DIR,
  OPENSPEC_SPECS_SUBDIR,
  SOURCE_SCAN_MAX_FILE_BYTES,
} from '../../constants.js';
import type { OpenLoreConfig } from '../../types/index.js';
import { fileExists } from '../../utils/command-helpers.js';
import { resolveOpenspecDir } from '../../utils/openspec-dir.js';
import { makeTempDir, outputWriteRoot, removeTempDir, safeJoin } from '../../utils/path-confinement.js';
import { mapFilesBounded, readSourceCapped } from './bounded-file-scan.js';
import type { LLMContext } from './artifact-generator.js';
import { embedIndexTexts, type Embedder, type EmbeddingPart } from './embedding-service.js';
import {
  backgroundSemanticAllowed,
  embedderMode,
  indexCapabilityAgreement,
  indexCarriesLocalVectors,
  localEmbedderInstalled,
  resolveEmbedder,
} from './embedder.js';
import { readCurrentGeneration, publishGeneration, artifactMatchesGeneration, REQUIRED_ANALYSIS_ARTIFACTS } from '../runtime/analysis-generation.js';
import { acquireLockAt, isLockHeld, withAnalysisLock } from '../runtime/advisory-lock.js';
import { acquireAnalysisOwnership, isProcessAlive, runtimeDirOf, runtimeWriteRoot } from '../runtime/analysis-ownership.js';
import { analysisGeneratedExcludes, mergeAnalysisPatterns } from './analysis-core.js';
import { FileWalker } from './file-walker.js';
import { SpecVectorIndex } from './spec-vector-index.js';
import { TextLineIndex } from './text-line-index.js';
import { VectorIndex, VectorIndexLockContendedError } from './vector-index.js';
import { loadRepositoryVocabulary } from './repo-vocabulary.js';
import { atomicWriteFile } from '../decisions/atomic-store.js';

const TEXT_INDEX_MAX_FILE_BYTES = 2_000_000;

export interface IndexReport {
  index: 'function' | 'text' | 'spec';
  status: 'start' | 'complete' | 'skip' | 'warning' | 'degraded';
  detail?: string;
}

export interface IndexReporter {
  report(event: IndexReport): void;
}

export interface AnalysisIndexResult {
  functionIndex: 'built' | 'skipped' | 'degraded';
  textIndex: 'built' | 'skipped';
  specIndex: 'built' | 'skipped';
  degraded: Array<{ index: IndexReport['index']; reason: string }>;
}

export interface BuildAnalysisIndexesOptions {
  rootPath: string;
  outputPath: string;
  config: OpenLoreConfig | null;
  llmContext?: LLMContext | null;
  force?: boolean;
  keywordOnly?: boolean;
  freshSpecDirectory?: boolean;
  include?: string[];
  exclude?: string[];
  reporter?: IndexReporter;
  /** Analysis generation this index set consumes; enables verified cache reuse. */
  generationId?: string;
  /**
   * Wait for another process's index mutation instead of failing on contention.
   * Off by default: a silent wait on a hung holder is how a build appears to hang.
   */
  waitForLock?: boolean;
  /** Git state observed before a full CLI analysis. Other hosts never issue a transfer proof. */
  clean?: { commit?: string; reason?: string };
}

export interface BuildSpecIndexOptions {
  rootPath: string;
  outputPath: string;
  config: OpenLoreConfig | null;
  keywordOnly?: boolean;
  reporter?: IndexReporter;
}

function describePopulation(result: { total: number; productionFunctions: number; testFunctions: number; signatureOnlySymbols: number }): string {
  return result.testFunctions + result.signatureOnlySymbols === 0
    ? `${result.productionFunctions} functions`
    : `${result.productionFunctions} call-graph functions + ${result.testFunctions} test functions + ${result.signatureOnlySymbols} signature-only symbols; ${result.total} indexed repo symbols`;
}

async function loadContext(outputPath: string, supplied: LLMContext | null | undefined): Promise<LLMContext> {
  if (supplied) return supplied;
  // The bounded reader, not `readFile`: every `.openlore/analysis/` artifact is
  // repository-controlled input, and a committed FIFO at this path blocks inside `open()` on a
  // libuv worker for good — a hang no `process.exit` can interrupt. It also refuses a symlink
  // (which would redirect the read out of the analysis directory) and an oversized file.
  const path = join(outputPath, 'llm-context.json');
  const read = await readArtifactBounded(path, ANALYSIS_ARTIFACT_MAX_BYTES);
  if (!read) throw new Error(`Unreadable analysis artifact: ${path}`);
  return attachCallGraphFromStore(JSON.parse(read.text) as LLMContext, outputPath)!;
}

/** The source of every file the function index covers, read bounded, unreadable files left out. */
async function readIndexedSources(rootPath: string, nodes: readonly { filePath: string }[]): Promise<Map<string, string>> {
  const paths = [...new Set(nodes.map(node => node.filePath))];
  const fileContents = new Map<string, string>();
  const chunkSize = 256;
  for (let offset = 0; offset < paths.length; offset += chunkSize) {
    const slice = paths.slice(offset, offset + chunkSize);
    const contents = await mapFilesBounded(slice, async filePath => {
      try { return await readSourceCapped(safeJoin(rootPath, filePath), SOURCE_SCAN_MAX_FILE_BYTES); }
      catch { return null; }
    });
    for (let index = 0; index < slice.length; index++) {
      if (contents[index] !== null) fileContents.set(slice[index], contents[index]!);
    }
  }
  return fileContents;
}

async function buildTextIndex(
  rootPath: string,
  outputPath: string,
  configured: OpenLoreConfig['analysis'] | undefined,
  include: string[],
  exclude: string[],
  protectedExcludePatterns: string[],
  basis: string | null,
  proof?: Awaited<ReturnType<typeof textInputProof>>,
): Promise<{ lines: number; files: number }> {
  const patterns = mergeAnalysisPatterns(configured, include, exclude);
  const walk = await new FileWalker(rootPath, {
    includePatterns: patterns.includePatterns,
    restrictedIncludePatterns: configured?.includePatterns,
    excludePatterns: patterns.excludePatterns,
    protectedExcludePatterns,
  }).walk();
  const candidates = walk.files.filter(file => {
    if (file.size <= TEXT_INDEX_MAX_FILE_BYTES) return true;
    proof?.oversized(file.path);
    return false;
  });
  // The transfer digest sorts by "${filePath}:${lineNumber}". With ':' in
  // a path one file's ids can interleave with another's, so use the regular
  // global sort in that rare case.
  const ordered = !candidates.some(file => file.path.includes(':'));
  if (ordered) candidates.sort((a, b) => (a.path + ':') < (b.path + ':') ? -1 : (a.path + ':') > (b.path + ':') ? 1 : 0);
  async function* streamFiles(): AsyncGenerator<{ filePath: string; content: string }> {
    const chunkSize = 32;
    for (let offset = 0; offset < candidates.length; offset += chunkSize) {
      const slice = candidates.slice(offset, offset + chunkSize);
      const contents = await mapFilesBounded(
        slice.map(file => file.absolutePath),
        async absolutePath => {
          if (!proof) return readSourceCapped(absolutePath, TEXT_INDEX_MAX_FILE_BYTES);
          // Check the exact bytes read for indexing, before UTF-8 decoding can
          // replace invalid sequences. Never reopen a path to certify its text.
          const read = await readArtifactBytesBounded(absolutePath, TEXT_INDEX_MAX_FILE_BYTES);
          return read.state === 'ok' ? read.bytes : null;
        },
      );
      for (let index = 0; index < slice.length; index++) {
        const content = contents[index];
        const filePath = slice[index].path;
        if (content === null) {
          proof?.unreadable(filePath);
          continue;
        }
        if (typeof content === 'string') yield { filePath, content };
        else {
          proof?.add(filePath, content);
          yield { filePath, content: content.toString('utf8') };
        }
      }
    }
  }
  return TextLineIndex.build(outputPath, streamFiles(), basis, { ordered });
}

function embeddingRecoveryReason(reason: string): string {
  return `Vectors not refreshed: ${reason}. Re-run openlore analyze to refresh embeddings.`;
}

async function buildSpecIndexWithEmbedder(
  options: BuildSpecIndexOptions,
  embedder: Embedder | null,
): Promise<{ status: 'built' | 'skipped'; embeddingFailure?: string }> {
  const emit = (event: IndexReport): void => options.reporter?.report(event);
  emit({ index: 'spec', status: 'start' });
  const openspecRoot = resolveOpenspecDir(options.rootPath, options.config?.openspecPath ?? OPENSPEC_DIR);
  const specsDir = join(openspecRoot, OPENSPEC_SPECS_SUBDIR);
  if (!(await fileExists(specsDir))) {
    await SpecVectorIndex.clearPendingEmbeddingsIfMissing(options.outputPath, specsDir);
    emit({ index: 'spec', status: 'skip', detail: 'No OpenSpec specs directory.' });
    return { status: 'skipped' };
  }
  const { embeddingFailure } = await SpecVectorIndex.build(
    options.outputPath,
    specsDir,
    embedder,
    join(options.outputPath, 'mapping.json'),
    join(openspecRoot, OPENSPEC_DECISIONS_SUBDIR),
    publishedAnalysisFingerprint(options.outputPath),
  );
  if (embeddingFailure) emit({ index: 'spec', status: 'degraded', detail: embeddingRecoveryReason(embeddingFailure) });
  emit({ index: 'spec', status: 'complete' });
  return { status: 'built', embeddingFailure };
}

/** Spec-only fast path used by `analyze --reindex-specs`. */
export async function buildSpecIndex(options: BuildSpecIndexOptions): Promise<'built' | 'skipped'> {
  let embedder: Embedder | null = null;
  try {
    await revokeTransferProof(options.outputPath);
    if (!options.keywordOnly) embedder = await resolveEmbedder(options.config);
    return (await buildSpecIndexWithEmbedder(options, embedder)).status;
  } catch (error) {
    const message = (error as Error).message;
    options.reporter?.report({
      index: 'spec',
      status: message.includes('exists but contains no spec.md files') ? 'skip' : 'warning',
      detail: message,
    });
    return 'skipped';
  }
}

/** Build the three search indexes without owning a terminal or global logger. */
const INDEX_GENERATION_FILE = 'analysis-indexes.json';
const indexBuilds = new Map<string, Promise<void>>();

interface IndexGenerationReceipt {
  generationId: string;
  configurationHash: string;
  result: AnalysisIndexResult;
  specSkipDetail?: string;
  /**
   * A semantic-index failure observed OUTSIDE a full build — the watcher's incremental
   * embed. It used to exist only as a line in `.openlore/serve.log`, where no surface an
   * operator or an agent consults could ever see it (spec `cli`
   * IndexBuildFailureIsVisibleOutsideTheDaemonLog).
   */
  embedFailure?: IndexEmbedFailure;
}

/** A semantic-index failure recorded for the surfaces that report index state. */
export interface IndexEmbedFailure {
  /** ISO timestamp of the failure. */
  at: string;
  /** Message, already sanitized by the caller. */
  reason: string;
  /** The configured endpoint, when the failure was a remote one. */
  endpoint?: string;
}

function indexConfigurationHash(options: BuildAnalysisIndexesOptions): string {
  return createHash('sha256').update(JSON.stringify({
    // With no configured provider the default API mode and --no-embed
    // represent exactly the same index. Do not rewrite a certified snapshot.
    keywordOnly: options.keywordOnly === true && !!(options.config?.embedding || process.env.EMBED_BASE_URL || process.env.EMBEDDER_URL || indexCarriesLocalVectors(options.outputPath)),
    embedding: options.config?.embedding ?? null,
    retrieval: options.config?.retrieval ?? null,
    generation: options.config?.generation ?? null,
    openspecPath: options.config?.openspecPath ?? null,
    analysis: options.config?.analysis ?? null,
    ...(options.config?.filePolicies?.rules.some(r => r.lanes.embed || r.lanes.index) ? {embeddingPolicyRevision:new FilePolicyResolver(options.config.filePolicies).revisionFor('embed')} : {}),
    include: options.include ?? [],
    exclude: options.exclude ?? [],
  })).digest('hex');
}

/**
 * Whether a receipt's recorded outcome for one index still holds.
 *
 * A `skipped` spec index used to count as "exists", and the configuration hash covers no spec
 * state, so the FIRST analyze of a repository with no `spec.md` files cached that skip forever:
 * adding specs and re-running `analyze` replayed the stored "contains no spec.md files" message —
 * by then a flat lie — `search_specs` stayed permanently dead advising the command that could not
 * help, and because the spec-index build is what writes `mapping.json`, `orient` reported that no
 * spec governed any code. A skip is reusable only while the condition that caused it still holds
 * (change: fix-governance-face-dark).
 */
function indexExists(
  index: 'function' | 'text' | 'spec',
  status: string,
  outputPath: string,
  specCorpusPresent?: boolean,
): boolean {
  if (status === 'skipped') return index === 'spec' ? specCorpusPresent !== true : true;
  if (index === 'function') return VectorIndex.exists(outputPath);
  if (index === 'text') return TextLineIndex.exists(outputPath);
  return SpecVectorIndex.exists(outputPath);
}

/** Whether the spec corpus holds at least one `spec.md` — the condition a spec skip rests on. */
async function specCorpusPresent(options: BuildAnalysisIndexesOptions): Promise<boolean> {
  try {
    const specsDir = join(
      resolveOpenspecDir(options.rootPath, options.config?.openspecPath ?? OPENSPEC_DIR),
      OPENSPEC_SPECS_SUBDIR,
    );
    return (await findNestedSpecFiles(specsDir, 4)).length > 0;
  } catch {
    // Unreadable: do not invalidate on a transient error — the ordinary rebuild path still runs.
    return false;
  }
}

/**
 * Why a receipt that passed the generation and configuration checks was still not reused.
 * Returned so the caller can SAY so: an invalidation nobody can see is how a repository
 * serves keyword results under a semantic configuration for weeks.
 */
export type IndexReuseRejection = 'configured-but-unrealized' | 'vectors-without-provider';

/** A reusable receipt, or the capability mismatch that rejected one. */
interface IndexReuseVerdict {
  receipt: IndexGenerationReceipt | null;
  rejection?: IndexReuseRejection;
}

async function readReusableIndexes(options: BuildAnalysisIndexesOptions): Promise<IndexReuseVerdict> {
  if (!options.generationId || options.force) return { receipt: null };
  try {
    const raw = await readArtifactBounded(join(options.outputPath, INDEX_GENERATION_FILE), ANALYSIS_ARTIFACT_MAX_BYTES);
    if (!raw) return { receipt: null };
    const receipt = JSON.parse(raw.text) as IndexGenerationReceipt;
    if (receipt.generationId !== options.generationId || receipt.configurationHash !== indexConfigurationHash(options)) return { receipt: null };
    // The spec corpus is only consulted when the receipt actually recorded a skip, so an
    // ordinary reuse pays nothing for it.
    const corpus = receipt.result.specIndex === 'skipped' ? await specCorpusPresent(options) : false;
    if (!indexExists('function', receipt.result.functionIndex, options.outputPath)
      || !indexExists('text', receipt.result.textIndex, options.outputPath)
      || !indexExists('spec', receipt.result.specIndex, options.outputPath, corpus)) return { receipt: null };
    // A receipt is now written even for a degraded build, so that the degradation is
    // REPORTABLE. Reuse still requires a clean one — the previous behavior, when a
    // degraded build simply wrote nothing.
    if (receipt.result.degraded.length > 0 || receipt.embedFailure) return { receipt: null };
    // The configuration hash covers `config.embedding`, so a config that NAMES a provider
    // hashes identically whether or not the build realized it. Compare the realized
    // capability too, or a keyword index built while the endpoint was down is reused
    // forever (spec `analyzer` IndexReuseRequiresCapabilityAgreement).
    const openspecRoot = resolveOpenspecDir(options.rootPath, options.config?.openspecPath ?? OPENSPEC_DIR);
    if (await SpecVectorIndex.corpusReturned(
      options.outputPath, join(openspecRoot, OPENSPEC_SPECS_SUBDIR), join(openspecRoot, OPENSPEC_DECISIONS_SUBDIR),
    )) return { receipt: null };
    if (!options.keywordOnly && receipt.result.functionIndex !== 'skipped') {
      const agreement = indexCapabilityAgreement(options.config, options.outputPath);
      if (!agreement.agrees) return { receipt: null, rejection: agreement.mismatch };
    }
    return { receipt };
  } catch {
    return { receipt: null };
  }
}

/** Human-readable reason for a capability-mismatch invalidation, for the one-line notice. */
function reuseRejectionDetail(rejection: IndexReuseRejection): string {
  return rejection === 'configured-but-unrealized'
    ? 'A semantic embedding provider is configured but the existing index carries no vectors — rebuilding it.'
    : 'The existing index carries vectors but no embedding provider is configured — rebuilding it.';
}

/**
 * Rebind a fingerprint-only edit to the same set of verified analysis artifacts.
 * The old manifest cannot stand after a Git rebind or a transfer proof update.
 * Never bless a different generation or an already mixed set of artifacts.
 */
export async function updateFingerprintMetadata<T>(
  output: string,
  update: () => Promise<{ changed: boolean; value: T }>,
  expectedGeneration?: string,
): Promise<{ value?: T; generationId?: string }> {
  return withAnalysisLock(output, async () => {
    const current = await readCurrentGeneration(output, [...REQUIRED_ANALYSIS_ARTIFACTS]);
    if (expectedGeneration && current?.generationId !== expectedGeneration) return {};
    const manifest = current?.compatibility === 'manifest' ? current : null;
    if (manifest && !await artifactMatchesGeneration(output, manifest, ARTIFACT_FINGERPRINT)) return {};
    const { changed, value } = await update();
    if (!changed || !manifest) return { value, generationId: expectedGeneration };
    for (const { path } of manifest.artifacts) {
      if (path !== ARTIFACT_FINGERPRINT && !await artifactMatchesGeneration(output, manifest, path)) {
        throw new Error('Analysis changed during fingerprint publication. Retry analysis.');
      }
    }
    const next = await publishGeneration(output, manifest.artifacts.map(record => record.path), { coherence: manifest.coherence });
    if (!next) throw new Error('Analysis artifacts unavailable during fingerprint publication.');
    return { value, generationId: next.generationId };
  });
}

async function revokeTransferProof(output: string, expectedGeneration?: string): Promise<string | undefined> {
  const read = await readArtifactBounded(join(output, ARTIFACT_FINGERPRINT), ANALYSIS_ARTIFACT_MAX_BYTES);
  if (!read) return expectedGeneration;
  try {
    if (!JSON.parse(read.text)?.cleanBuildCommit) return expectedGeneration;
  } catch {
    // A malformed fingerprint has no valid proof to revoke.
    return expectedGeneration;
  }
  const update = await updateFingerprintMetadata(output, async () => {
    const previous = await invalidateBuildProof(output);
    return { changed: !!previous, value: previous };
  }, expectedGeneration);
  return update.generationId;
}

/** Only a complete, unchanged, fully published CLI build may certify a transfer. */
async function certifyTransfer(
  options: BuildAnalysisIndexesOptions,
  result: AnalysisIndexResult,
  proof: Awaited<ReturnType<typeof textInputProof>> | undefined,
  basis: string | null,
  generationId?: string,
): Promise<{ generationId?: string; withheld?: string }> {
  const output = options.outputPath;
  const commit = options.clean?.commit;
  if (!commit) return { generationId, withheld: options.clean?.reason };
  if (result.textIndex !== 'built') return { generationId, withheld: 'the text index was not published' };
  if (result.degraded.some(entry => entry.index === 'spec')) return { generationId, withheld: 'the specification index was not published' };
  if (result.degraded.some(entry => entry.index === 'function') && result.functionIndex === 'skipped') {
    return { generationId, withheld: 'the function index was not published' };
  }
  const verified = proof?.finish();
  if (!verified) return { generationId, withheld: proof?.reason ?? 'the text index could not be checked against Git' };
  if (!basis || !generationId) return { generationId, withheld: 'some source files could not be read or changed during the build' };
  const descriptor = async (path: string) => {
    const read = await readArtifactBounded(join(output, path));
    if (!read) throw new Error(`Missing ${path}`);
    const saved = JSON.parse(read.text);
    if (!saved.generation || saved.analysis_fingerprint !== basis) throw new Error(`Unbound ${path}`);
    return saved.generation as string;
  };
  const updated = await updateFingerprintMetadata(output, async () => {
    const read = await readArtifactBounded(join(output, ARTIFACT_FINGERPRINT));
    const fp = read && JSON.parse(read.text);
    if (fp?.truncated || !fp?.inputsSha256) {
      return { changed: false, value: 'the analysis stopped at its file limit or has unsupported settings' };
    }
    if (fp.hash !== basis || fp.commit !== commit || await cleanBuildCommit(options.rootPath) !== commit) {
      return { changed: false, value: 'the checkout changed during the build' };
    }
    const textGeneration = await descriptor('text-line-index/text_lines.index.json');
    const specGeneration = result.specIndex === 'built' ? await descriptor('vector-index/specs.index.json') : null;
    if (result.functionIndex !== 'skipped') await descriptor('vector-index/functions.index.json');
    const { names, textInputsSha256 } = verified;
    await atomicWriteFile(outputWriteRoot(output), writeUnderApprovedDir(output, 'text-sources.json'), JSON.stringify(names));
    await atomicWriteFile(outputWriteRoot(output), writeUnderApprovedDir(output, ARTIFACT_FINGERPRINT),
      JSON.stringify({ ...fp, cleanBuildCommit: commit, specGeneration, textGeneration, textInputsSha256 }));
    return { changed: true, value: '' };
  }, generationId);
  return { generationId: updated.generationId, withheld: updated.value ?? 'the analysis changed during the build' };
}

async function buildAnalysisIndexesUnlocked(options: BuildAnalysisIndexesOptions): Promise<AnalysisIndexResult> {
  const reusable = await readReusableIndexes(options);
  if (reusable.receipt) {
    const receipt = reusable.receipt;
    if (receipt.result.specIndex === 'skipped') {
      options.reporter?.report({
        index: 'spec',
        status: 'skip',
        detail: receipt.specSkipDetail ?? (options.freshSpecDirectory ? 'OpenSpec specs directory exists but contains no spec.md files' : 'No OpenSpec specs directory.'),
      });
    }
    return receipt.result;
  }
  const emit = (event: IndexReport): void => options.reporter?.report(event);
  const basis = publishedAnalysisFingerprint(options.outputPath);
  let generationId = await revokeTransferProof(options.outputPath, options.generationId);
  let proof: Awaited<ReturnType<typeof textInputProof>> | undefined;
  // Say why a reusable-looking index was rebuilt. Exactly once, on the rebuild it caused.
  if (reusable.rejection) {
    emit({ index: 'function', status: 'skip', detail: reuseRejectionDetail(reusable.rejection) });
  }
  const result: AnalysisIndexResult = {
    functionIndex: 'skipped',
    textIndex: 'skipped',
    specIndex: 'skipped',
    degraded: [],
  };
  let specSkipDetail: string | undefined;
  let embedder: Embedder | null = null;
  if (!options.keywordOnly) {
    try {
      // With the analysis directory, vectors the background pass added are kept and only
      // changed functions re-embedded. `--force` re-embeds nothing in the foreground: it
      // builds keyword, and the next background build adds the vectors again.
      embedder = await resolveEmbedder(options.config, options.force ? undefined : options.outputPath);
    } catch (error) {
      const reason = `Embedding provider unavailable; keyword indexes used: ${(error as Error).message}`;
      result.degraded.push({ index: 'function', reason });
      emit({ index: 'function', status: 'warning', detail: reason });
    }
  }

  emit({ index: 'function', status: 'start' });
  try {
    const context = await loadContext(options.outputPath, options.llmContext);
    const graph = context.callGraph;
    const graphNodes = graph?.nodes ?? [];
    const signatures = context.signatures ?? [];
    const hasSignatures = signatures.some(file => file.path !== 'external' && file.entries.length > 0);
    if (graphNodes.length === 0 && !hasSignatures && !VectorIndex.exists(options.outputPath)) {
      emit({ index: 'function', status: 'skip', detail: 'No call graph or signature data.' });
    } else {
      const fileContents = await readIndexedSources(options.rootPath, graphNodes);
      try {
        const built = await VectorIndex.build(
          options.outputPath,
          graphNodes,
          signatures,
          new Set(graph?.hubFunctions.map(node => node.id) ?? []),
          new Set(graph?.entryPoints.map(node => node.id) ?? []),
          embedder,
          fileContents,
          !(options.force ?? false),
          options.config?.retrieval?.vocabularyExpansion !== false,
          graph?.edges,
          {
            contention: options.waitForLock ? 'wait' : 'report',
            onReclaimed: lockPath => emit({
              index: 'function',
              status: 'skip',
              detail: `Reclaimed an index lock left by a process that is no longer running: ${lockPath}`,
            }),
          },
          options.config?.filePolicies ? new FilePolicyResolver(options.config.filePolicies) : undefined,
          basis,
        );
        result.functionIndex = built.embeddingFailure ? 'degraded' : built.total === 0 ? 'skipped' : 'built';
        if (built.embeddingFailure) {
          const reason = embeddingRecoveryReason(built.embeddingFailure);
          result.degraded.push({ index: 'function', reason });
          emit({ index: 'function', status: 'degraded', detail: reason });
        }
        const vocabulary = loadRepositoryVocabulary(options.outputPath);
        const mode = built.hasEmbeddings
          ? embedderMode(embedder)
          : vocabulary?.entries.length ? 'keyword+vocabulary' : 'keyword';
        const vocabularyDetail = vocabulary?.status === 'partial'
          ? `; vocabulary partial, ${vocabulary.omittedCandidateInputCount} candidate input(s) omitted`
          : '';
        emit({
          index: 'function',
          status: built.total === 0 ? 'skip' : 'complete',
          detail: built.total === 0 ? 'No repository functions to index.'
            : `[${mode}] (${describePopulation(built)})${vocabularyDetail}`,
        });
      } catch (error) {
        // Contention is NOT a provider failure. Writing a keyword index here is what let a
        // colliding build report success over a vectorless index (spec `analyzer`
        // IndexLockContentionIsNeverASilentDowngrade): the other process is mid-build, and
        // overwriting its output keyword-only is both wrong and silent.
        if (error instanceof VectorIndexLockContendedError) throw error;
        if (!embedder) throw error;
        const reason = error instanceof IndexPublicationError
          ? `Publishing the semantic search index failed (${(error.cause as Error)?.message ?? error.message}) — building keyword (BM25) index instead.`
          : `Semantic index failed; keyword index used: ${(error as Error).message}`;
        result.degraded.push({ index: 'function', reason });
        emit({ index: 'function', status: 'warning', detail: reason });
        await VectorIndex.build(
          options.outputPath,
          graphNodes,
          signatures,
          new Set(graph?.hubFunctions.map(node => node.id) ?? []),
          new Set(graph?.entryPoints.map(node => node.id) ?? []),
          null,
          fileContents,
          false,
          options.config?.retrieval?.vocabularyExpansion !== false,
          graph?.edges,
          { contention: options.waitForLock ? 'wait' : 'report' },
          options.config?.filePolicies ? new FilePolicyResolver(options.config.filePolicies) : undefined,
          basis,
        );
        result.functionIndex = 'degraded';
        emit({ index: 'function', status: 'complete', detail: '[keyword] Built keyword (BM25) search index' });
      }
    }
  } catch (error) {
    if (error instanceof VectorIndexLockContendedError) throw error;
    const reason = (error as Error).message;
    result.degraded.push({ index: 'function', reason });
    emit({ index: 'function', status: 'warning', detail: reason });
  }

  emit({ index: 'text', status: 'start' });
  try {
    proof = options.clean?.commit ? await textInputProof(options.rootPath, options.clean.commit) : undefined;
    const built = await buildTextIndex(
      options.rootPath,
      options.outputPath,
      options.config?.analysis,
      options.include ?? [],
      options.exclude ?? [],
      analysisGeneratedExcludes(options.rootPath, options.outputPath, options.config?.openspecPath),
      basis,
      proof,
    );
    if (basis && (result.functionIndex !== 'skipped' || !result.degraded.some(entry => entry.index === 'function'))) {
      await clearDelta(options.outputPath);
    }
    result.textIndex = 'built';
    emit({ index: 'text', status: 'complete', detail: `${built.lines} lines across ${built.files} files` });
  } catch (error) {
    const reason = (error as Error).message;
    result.degraded.push({ index: 'text', reason });
    emit({ index: 'text', status: 'warning', detail: reason });
  }

  try {
    const specBuild = await buildSpecIndexWithEmbedder(options, embedder);
    result.specIndex = specBuild.status;
    if (specBuild.embeddingFailure) {
      result.degraded.push({ index: 'spec', reason: embeddingRecoveryReason(specBuild.embeddingFailure) });
    }
    if (result.specIndex === 'skipped') specSkipDetail = 'No OpenSpec specs directory.';
    // The spec→code link index, written here so the documented happy path produces a working
    // governance face. It is a rebuildable CACHE, but `orient` only reads the cache: with none,
    // it reported `specDomains: []` on a repository whose specs carry valid anchors — an absent
    // cache presented as a finding, in the tool every agent calls first. `analyze` never wrote
    // it; only `mapping refresh` and `generate` did (change: fix-governance-face-dark).
    if (result.specIndex === 'built') {
      try {
        const { resolveSpecLinkIndex } = await import('../generator/spec-link-service.js');
        await resolveSpecLinkIndex({
          rootPath: options.rootPath,
          openspecPath: options.config?.openspecPath ?? OPENSPEC_DIR,
          persist: true,
        });
      } catch (error) {
        // Never fail the index build over the cache: every reader can re-derive it.
        emit({ index: 'spec', status: 'warning', detail: `spec link index not cached: ${(error as Error).message}` });
      }
    }
  } catch (error) {
    const reason = (error as Error).message;
    specSkipDetail = reason;
    const expectedEmpty = /contains no spec\.md files|No spec sections could be parsed/.test(reason);
    if (!expectedEmpty) result.degraded.push({ index: 'spec', reason });
    emit({ index: 'spec', status: expectedEmpty ? 'skip' : 'warning', detail: reason });
  }
  if (options.clean) {
    let withheld: string | undefined;
    try {
      ({ generationId, withheld } = await certifyTransfer(options, result, proof, basis, generationId));
    } catch (error) {
      withheld = (error as Error).message;
    }
    if (withheld) emit({ index: 'text', status: 'skip', detail: `Index transfer proof not issued: ${withheld}. Local search is unaffected.` });
  }
  if (generationId) {
    // Written even when the build degraded: the receipt is the record of what this index
    // IS, and a failure nobody records is one every later surface has to guess at. Reuse
    // is gated separately, on `degraded` being empty.
    await atomicWriteFile(outputWriteRoot(options.outputPath), join(options.outputPath, INDEX_GENERATION_FILE), JSON.stringify({
      generationId,
      configurationHash: indexConfigurationHash(options),
      result,
      ...(specSkipDetail ? { specSkipDetail } : {}),
    } satisfies IndexGenerationReceipt));
  }
  return result;
}

async function readReceipt(outputPath: string): Promise<Partial<IndexGenerationReceipt> | null> {
  try {
    const raw = await readArtifactBounded(join(outputPath, INDEX_GENERATION_FILE), ANALYSIS_ARTIFACT_MAX_BYTES);
    return raw ? JSON.parse(raw.text) as Partial<IndexGenerationReceipt> : null;
  } catch {
    return null;
  }
}

/**
 * Record a semantic-index failure that happened outside a full build, so `doctor`,
 * `status` and the freshness lease can report it. Best-effort: a failure to record a
 * failure must never take down the watcher.
 */
export async function recordIndexEmbedFailure(
  outputPath: string,
  failure: Omit<IndexEmbedFailure, 'at'> & { at?: string },
): Promise<void> {
  try {
    const receipt = (await readReceipt(outputPath)) ?? {};
    receipt.embedFailure = { at: failure.at ?? new Date().toISOString(), reason: failure.reason, ...(failure.endpoint ? { endpoint: failure.endpoint } : {}) };
    await atomicWriteFile(outputWriteRoot(outputPath), join(outputPath, INDEX_GENERATION_FILE), JSON.stringify(receipt));
  } catch { /* best-effort: never fail the caller over a disclosure */ }
}

/** Clear a recorded embed failure once the same path succeeds. */
export async function clearIndexEmbedFailure(outputPath: string): Promise<void> {
  try {
    const receipt = await readReceipt(outputPath);
    if (!receipt?.embedFailure) return;
    delete receipt.embedFailure;
    await atomicWriteFile(outputWriteRoot(outputPath), join(outputPath, INDEX_GENERATION_FILE), JSON.stringify(receipt));
  } catch { /* best-effort */ }
}

/** The index's recorded self-state: what the last build produced, and any failure since. */
export async function readIndexReceipt(outputPath: string): Promise<{
  degraded: AnalysisIndexResult['degraded'];
  embedFailure?: IndexEmbedFailure;
} | null> {
  const receipt = await readReceipt(outputPath);
  if (!receipt) return null;
  return {
    degraded: receipt.result?.degraded ?? [],
    ...(receipt.embedFailure ? { embedFailure: receipt.embedFailure } : {}),
  };
}

/**
 * The background semantic pass (change: enable-local-semantic-search-in-background): add
 * local vectors to the published keyword index of a repository that names no provider.
 *
 * Embedding takes minutes on a large repository, so it runs into a scratch index first,
 * outside the real index's mutation lock, and is then written to the real index from the
 * recorded vectors in about the time of a keyword build. It writes nothing when the
 * analysis generation changed meanwhile, and stays silent — the keyword index serving as
 * before — when the optional package or the model is unavailable.
 */
export async function buildBackgroundLocalVectors(
  rootPath: string,
  outputPath: string,
  config: OpenLoreConfig | null,
): Promise<'built' | 'skipped'> {
  if (!backgroundSemanticAllowed(config) || !localEmbedderInstalled()) return 'skipped';
  if (!VectorIndex.exists(outputPath) || indexCarriesLocalVectors(outputPath)) return 'skipped';
  // One pass per repository: every session and repair starts one, and each embeds the whole
  // corpus for minutes. A claim held by a live pass makes the others stand down; a dead one's
  // is reclaimed.
  const claim = await acquireLockAt(runtimeDirOf(outputPath), BACKGROUND_VECTORS_CLAIM, {
    root: runtimeWriteRoot(outputPath),
    onContended: 'report',
    isStale: (_mtimeMs, contents) => !isProcessAlive(Number.parseInt(contents, 10)),
  });
  if (isLockHeld(claim)) return 'skipped';
  try {
    return await buildClaimedLocalVectors(rootPath, outputPath, config);
  } finally {
    await claim.release();
  }
}

const BACKGROUND_VECTORS_CLAIM = 'background-vectors.lock';

async function buildClaimedLocalVectors(
  rootPath: string,
  outputPath: string,
  config: OpenLoreConfig | null,
): Promise<'built' | 'skipped'> {
  const { LocalEmbeddingService } = await import('./local-embedding-service.js');
  const local = LocalEmbeddingService.shared();
  try {
    await local.embed(['openlore']);
  } catch {
    return 'skipped';
  }

  const before = await readCurrentGeneration(outputPath, [...REQUIRED_ANALYSIS_ARTIFACTS]);
  if (!before) return 'skipped';
  const context = await loadContext(outputPath, null);
  const graph = context.callGraph;
  const nodes = graph?.nodes ?? [];
  if (nodes.length === 0) return 'skipped';
  const signatures = context.signatures ?? [];
  const hubs = new Set(graph?.hubFunctions.map(node => node.id) ?? []);
  const entries = new Set(graph?.entryPoints.map(node => node.id) ?? []);
  const fileContents = await readIndexedSources(rootPath, nodes);
  const vocabularyExpansion = config?.retrieval?.vocabularyExpansion !== false;

  const recorded = new Map<string, EmbeddingPart[]>();
  const recorder: Embedder = {
    modelName: local.modelName,
    indexEmbeddingKey: local.indexEmbeddingKey,
    embed: texts => local.embed(texts),
    async embedIndexTexts(texts) {
      const parts = await embedIndexTexts(local, texts);
      texts.forEach((text, index) => recorded.set(text, parts[index]));
      return parts;
    },
  };
  const replay: Embedder = {
    modelName: local.modelName,
    indexEmbeddingKey: local.indexEmbeddingKey,
    embed: texts => local.embed(texts),
    embedIndexTexts: texts => texts.every(text => recorded.has(text))
      ? Promise.resolve(texts.map(text => recorded.get(text)!))
      : embedIndexTexts(local, texts),
  };
  const policyConfig = await import('../services/config-manager.js').then(m => m.readOpenLoreConfig(rootPath));
  const embeddingPolicy = policyConfig?.filePolicies ? new FilePolicyResolver(policyConfig.filePolicies) : undefined;
  const scratch = await makeTempDir('openlore-vectors-');
  try {
    await VectorIndex.build(scratch, nodes, signatures, hubs, entries, recorder, fileContents, false, vocabularyExpansion, graph?.edges, undefined, embeddingPolicy);
    // The write, and the generation check it depends on, happen while this process owns the
    // repository's analysis: a full analyze cannot publish a new graph in between, so the
    // vectors always describe the graph that is published. A running analysis wins; the next
    // build starts another pass.
    const ownership = await acquireAnalysisOwnership(rootPath, outputPath, { stage: 'background-vectors' });
    if (ownership.state !== 'owned') return 'skipped';
    try {
      const after = await readCurrentGeneration(outputPath, [...REQUIRED_ANALYSIS_ARTIFACTS]);
      if (after?.generationId !== before.generationId) return 'skipped';
      await VectorIndex.build(outputPath, nodes, signatures, hubs, entries, replay, fileContents, false, vocabularyExpansion, graph?.edges, undefined, embeddingPolicy);
      return 'built';
    } finally {
      await ownership.release();
    }
  } finally {
    await removeTempDir(scratch);
  }
}

/** Build indexes one-at-a-time per canonical output directory for every frontend. */
export async function buildAnalysisIndexes(options: BuildAnalysisIndexesOptions): Promise<AnalysisIndexResult> {
  const key = await realpath(options.outputPath).catch(() => resolve(options.outputPath));
  const previous = indexBuilds.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => buildAnalysisIndexesUnlocked(options));
  const tail = current.then(() => undefined, () => undefined);
  indexBuilds.set(key, tail);
  try {
    return await current;
  } finally {
    if (indexBuilds.get(key) === tail) indexBuilds.delete(key);
  }
}
