/**
 * SpecVectorIndex
 *
 * Builds and queries a LanceDB vector index over OpenSpec spec files.
 * Each record represents a logical section (requirement, purpose, design note...)
 * parsed from the Markdown spec files.
 *
 * Storage: <outputDir>/vector-index/  (same LanceDB folder as VectorIndex, different table)
 * Table name: "specs"
 *
 * Usage:
 *   // Build (or rebuild)
 *   await SpecVectorIndex.build(outputDir, specsDir, mappingJson, embedSvc);
 *
 *   // Search
 *   const results = await SpecVectorIndex.search(outputDir, "email validation", embedSvc);
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { join, basename, dirname, relative, isAbsolute } from 'node:path';
import { fileExists } from '../../utils/command-helpers.js';
import { isConfinedPath, outputWriteRoot, readFileConfined } from '../../utils/path-confinement.js';
import { readSpecFolderNames } from '../spec-sources/openspec.js';
import { specRowProse } from './spec-row-text.js';
import { EmbeddingResponseError, embedIndexTexts, type Embedder, type EmbeddingPart } from './embedding-service.js';
import {
  IndexUnavailable, hasStoredVectorIndex, needsGeneration, openStoredVectorIndex, publishVectorIndex,
  publishedAnalysisFingerprint, usesStoredBackend, type VectorRecord, type StoredIndex,
  embeddingInputKey, embeddingIndexKey, embeddingRows, isPrimaryEmbeddingRow, readReusableEmbeddingParts,
} from './vector-store.js';
import { searchVector, type SearchStatus } from './index-capabilities.js';
import { isPathAllowed } from '../services/mcp-handlers/root-allowlist.js';
import { connectIndexDb } from './lance-db.js';
import { tokenize, buildBm25Corpus, bm25MatchEvidence, bm25Score, dbPathFor } from './vector-index.js';
import type { MatchEvidence, SearchableFields } from './retrieval-evidence.js';
import { vectorMatchEvidence } from './retrieval-evidence.js';
import { atomicWriteFile } from '../decisions/atomic-store.js';
import { acquireLockAt, isLockHeld } from '../runtime/advisory-lock.js';
import { compareVocabularyRank, expandVocabularyQuery, scoredExpansionTerms } from './repo-vocabulary.js';

// ============================================================================
// TYPES
// ============================================================================

export interface SpecRecord {
  id: string;           // "analyzer.map"
  domain: string;       // "analyzer"
  section: string;      // "requirements" | "purpose" | "entities" | "design" | "architecture" | "other"
  title: string;        // "Requirement: Map" or "Purpose"
  /** Concatenated text used for embedding */
  text: string;
  /** Source files linked to this requirement (from mapping.json) */
  linkedFiles: string;  // JSON-encoded string[] (LanceDB stores as string)
  /** Embedding vector */
  vector: number[];
}

export interface SpecSearchResult {
  record: {
    id: string;
    domain: string;
    section: string;
    title: string;
    text: string;
    /** Parsed from JSON -- list of source file paths linked to this spec section */
    linkedFiles: string[];
  };
  score: number;
  /** Optional for legacy test doubles; every production search path emits it. */
  scoreKind?: 'bm25' | 'cosine_distance';
  /** Optional for legacy test doubles; every production search path emits it. */
  matchEvidence?: MatchEvidence;
  expansionTerms?: string[];
}

// ============================================================================
// CONSTANTS
// ============================================================================

const DB_FOLDER = 'vector-index';

/**
 * The Lance directory the spec table lives in. The code index shares it and already refuses a
 * committed `vector-index` symlink that leaves the analysis directory; this is the same check
 * before a spec-table connect, with the path spelled as the callers key it.
 */
function specDbPath(outputDir: string): string {
  dbPathFor(outputDir);
  return join(outputDir, DB_FOLDER);
}
const TABLE_NAME = 'specs';

/**
 * Spec-index metadata sidecar, sibling to the LanceDB folder. Separate from the
 * function index's `vector-index-meta.json` so the two tables can have
 * independent embedding states. Source of truth for whether the spec table
 * supports ANN search.
 */
const META_FILE = 'spec-index-meta.json';
const FRESHNESS_FILE = 'spec-index-freshness.json';
const SPEC_INDEX_LOCK_FILE = '.spec-index.lock';
const META_SCHEMA_VERSION = 2;
const SPEC_ARTIFACT_MAX_BYTES = 4 * 1024 * 1024;
const FRESHNESS_MAX_BYTES = 256 * 1024;
const FRESHNESS_RETURNED_FILES = 1_000;
const FRESHNESS_MAX_PATH_BYTES = 1_024;
const SPEC_INDEX_LOCK_MAX_WAIT_MS = 30_000;

interface SpecIndexMeta {
  hasEmbeddings: boolean;
  dim: number;
  model: string | null;
  builtAt: string;
  schemaVersion: number;
  /** SHA-256 of the canonical, authoritative records used to build the table. */
  recordsDigest: string;
  recordCount: number;
  /** SHA-256 of every persisted search-relevant field, including dense vectors. */
  tableDigest: string;
  analysisFingerprint?: string | null;
  embeddingKey?: string;
  embeddingsPending?: true | 'corpus-absent';
}

export interface SpecIndexFreshness {
  builtAt: string | null;
  tracking: 'tracked' | 'unavailable';
  changedFileCount: number | null;
  changedFiles: string[];
  changedFilesTruncated?: boolean;
}

export interface SpecSearchSnapshot {
  results: SpecSearchResult[];
  indexFreshness: SpecIndexFreshness | null;
  retrievalMode: 'semantic' | 'keyword' | 'keyword+vocabulary';
}

interface LockedSpecSearchResult {
  results: SpecSearchResult[];
  retrievalMode: 'semantic' | 'keyword' | 'keyword+vocabulary';
}

export class SpecIndexLockTimeoutError extends Error {
  readonly code = 'SPEC_INDEX_LOCK_TIMEOUT';

  constructor(readonly timeoutMs: number) {
    super(`spec-index lock was not acquired within ${timeoutMs}ms`);
    this.name = 'SpecIndexLockTimeoutError';
  }
}

export function isSpecIndexLockTimeoutError(
  error: unknown,
): error is SpecIndexLockTimeoutError {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; timeoutMs?: unknown };
  return candidate.code === 'SPEC_INDEX_LOCK_TIMEOUT'
    && typeof candidate.timeoutMs === 'number'
    && Number.isFinite(candidate.timeoutMs);
}

interface SpecFreshnessReceipt {
  schemaVersion: 1;
  indexBuiltAt: string;
  changedFiles: string[];
  trackingUnavailable?: true;
}

type SpecMetaState =
  | { kind: 'missing' }
  | { kind: 'legacy'; meta: Omit<SpecIndexMeta, 'recordsDigest' | 'recordCount' | 'tableDigest'> }
  | { kind: 'current'; meta: SpecIndexMeta }
  | { kind: 'malformed' };

function specMetaPath(outputDir: string): string {
  return join(outputDir, META_FILE);
}

function specFreshnessPath(outputDir: string): string {
  return join(outputDir, FRESHNESS_FILE);
}

function hasControlCharacters(value: string): boolean {
  return [...value].some(character => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

async function acquireSpecIndexLock(outputDir: string, readOnly = false): Promise<() => Promise<void>> {
  if (process.env.OPENLORE_PINNED_INDEX === '1' || !isPathAllowed(outputDir, 'write')) {
    // A reader cannot take a filesystem lock in an immutable snapshot.
    if (readOnly) return async () => {};
    throw new Error('The saved spec index is read-only.');
  }
  const result = await acquireLockAt(outputDir, SPEC_INDEX_LOCK_FILE, {
    bestEffortAfterMaxWait: false,
    maxWaitMs: SPEC_INDEX_LOCK_MAX_WAIT_MS,
  });
  if (isLockHeld(result)) {
    throw new SpecIndexLockTimeoutError(SPEC_INDEX_LOCK_MAX_WAIT_MS);
  }
  return result.release;
}

function readSpecFreshnessReceipt(outputDir: string): SpecFreshnessReceipt | null {
  try {
    const path = specFreshnessPath(outputDir);
    const fd = openSync(path, 'r');
    let serialized: string;
    try {
      if (fstatSync(fd).size > FRESHNESS_MAX_BYTES) return null;
      const buffer = Buffer.alloc(FRESHNESS_MAX_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (count === 0) break;
        bytesRead += count;
      }
      if (bytesRead > FRESHNESS_MAX_BYTES) return null;
      serialized = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
    const value = JSON.parse(serialized) as unknown;
    if (!value || typeof value !== 'object') return null;
    const receipt = value as Record<string, unknown>;
    if (receipt.schemaVersion !== 1 || typeof receipt.indexBuiltAt !== 'string'
      || receipt.trackingUnavailable === true
      || !Array.isArray(receipt.changedFiles)
      || !receipt.changedFiles.every(file => typeof file === 'string'
        && Buffer.byteLength(file) <= FRESHNESS_MAX_PATH_BYTES
        && !isAbsolute(file)
        && !file.split(/[\\/]/).includes('..')
        && !hasControlCharacters(file))) return null;
    return receipt as unknown as SpecFreshnessReceipt;
  } catch {
    return null;
  }
}

function specSearchPredicate(domain?: string, section?: string): string | null {
  const clauses: string[] = [];
  if (domain) clauses.push(`\`domain\` = '${domain.replace(/'/g, "''")}'`);
  if (section) clauses.push(`\`section\` = '${section.replace(/'/g, "''")}'`);
  return clauses.length > 0 ? clauses.join(' AND ') : null;
}

function isLegacySpecMeta(
  value: unknown,
): value is Omit<SpecIndexMeta, 'recordsDigest' | 'recordCount' | 'tableDigest'> {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  return meta.schemaVersion === 1
    && typeof meta.hasEmbeddings === 'boolean'
    && typeof meta.dim === 'number' && Number.isInteger(meta.dim) && meta.dim >= 0
    && (typeof meta.model === 'string' || meta.model === null)
    && typeof meta.builtAt === 'string'
    && (meta.hasEmbeddings ? meta.dim > 0 : meta.dim === 0 && meta.model === null);
}

function isCurrentSpecMeta(value: unknown): value is SpecIndexMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  return meta.schemaVersion === META_SCHEMA_VERSION
    && typeof meta.hasEmbeddings === 'boolean'
    && typeof meta.dim === 'number' && Number.isInteger(meta.dim) && meta.dim >= 0
    && (typeof meta.model === 'string' || meta.model === null)
    && typeof meta.builtAt === 'string'
    && typeof meta.recordsDigest === 'string' && /^[a-f0-9]{64}$/.test(meta.recordsDigest)
    && typeof meta.recordCount === 'number' && Number.isInteger(meta.recordCount) && meta.recordCount > 0
    && typeof meta.tableDigest === 'string' && /^[a-f0-9]{64}$/.test(meta.tableDigest)
    && (meta.embeddingKey === undefined || (typeof meta.embeddingKey === 'string' && /^[a-f0-9]{64}$/.test(meta.embeddingKey)))
    && (meta.hasEmbeddings ? meta.dim > 0 : meta.dim === 0 && meta.model === null);
}

/** Missing is a legitimate legacy state; malformed or foreign-shaped bytes are not. */
function readSpecMeta(outputDir: string): SpecMetaState {
  const path = specMetaPath(outputDir);
  if (!existsSync(path)) return { kind: 'missing' };
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (isCurrentSpecMeta(value)) return { kind: 'current', meta: value };
    if (isLegacySpecMeta(value)) return { kind: 'legacy', meta: value };
    return { kind: 'malformed' };
  } catch {
    return { kind: 'malformed' };
  }
}

async function writeSpecMeta(outputDir: string, meta: SpecIndexMeta): Promise<void> {
  await atomicWriteFile(outputWriteRoot(outputDir), specMetaPath(outputDir), JSON.stringify(meta, null, 2) + '\n');
  // Establish an explicit zero point. If this second write is interrupted,
  // freshness() reports unavailable rather than claiming a false zero.
  await atomicWriteFile(outputWriteRoot(outputDir), specFreshnessPath(outputDir), JSON.stringify({
    schemaVersion: 1,
    indexBuiltAt: meta.builtAt,
    changedFiles: [],
  } satisfies SpecFreshnessReceipt, null, 2) + '\n');
}

async function clearPendingSpecEmbeddings(outputDir: string): Promise<void> {
  const state = readSpecMeta(outputDir);
  if (state.kind !== 'current' || state.meta.embeddingsPending !== true) return;
  // Suspend recovery without declaring the saved vectors complete if this corpus returns.
  const meta = { ...state.meta, embeddingsPending: 'corpus-absent' };
  await atomicWriteFile(outputWriteRoot(outputDir), specMetaPath(outputDir), JSON.stringify(meta, null, 2) + '\n');
}

type AuthoritativeSpecRecord = Omit<SpecRecord, 'vector'>;

/** Order-independent digest of exactly the fields from which the searchable table is derived. */
function digestSpecRecords(records: readonly AuthoritativeSpecRecord[]): string {
  const canonical = records.map(record => JSON.stringify({
    id: record.id,
    domain: record.domain,
    section: record.section,
    title: record.title,
    text: record.text,
    linkedFiles: record.linkedFiles,
  })).sort();
  const hash = createHash('sha256');
  hash.update(`spec-records-v1\n${canonical.length}\n`);
  for (const record of canonical) hash.update(`${Buffer.byteLength(record)}:${record}\n`);
  return hash.digest('hex');
}

function digestPersistedSpecRows(rows: readonly Record<string, unknown>[]): string {
  const canonical = rows.map(row => JSON.stringify({
    id: String(row.id ?? ''),
    domain: String(row.domain ?? ''),
    section: String(row.section ?? ''),
    title: String(row.title ?? ''),
    text: String(row.text ?? ''),
    linkedFiles: String(row.linkedFiles ?? ''),
    vector: row.vector == null ? null : Array.from(row.vector as ArrayLike<number>),
    ...(typeof row.partStart === 'number' ? { partStart: row.partStart, partEnd: row.partEnd } : {}),
  })).sort();
  const hash = createHash('sha256');
  hash.update(`persisted-spec-records-v1\n${canonical.length}\n`);
  for (const record of canonical) hash.update(`${Buffer.byteLength(record)}:${record}\n`);
  return hash.digest('hex');
}

function storedSpecTable(index: StoredIndex) {
  return {
    version: async () => index.cacheKey,
    query: () => ({ toArray: () => index.backend.loadAll({ includeParts: true }) }),
    schema: async () => ({ fields: index.identity.dim ? [{ name: 'vector' }] : [] }),
  };
}

const verifiedSpecTables = new Map<string, { metaDigest: string; tableVersion: number | string }>();

/** Test-only: force the next search through the cold verification path. */
export function _resetSpecVectorIndexVerificationCacheForTesting(): void {
  verifiedSpecTables.clear();
}

// Mapping entry shape from .openlore/analysis/mapping.json
interface MappingEntry {
  requirement: string;
  service?: string;
  domain: string;
  specFile?: string;
  functions?: Array<{ name: string; file: string; line?: number; kind?: string; confidence?: string }>;
}

// ============================================================================
// MARKDOWN PARSER
// ============================================================================

interface ParsedSection {
  section: string;
  title: string;
  content: string;
  requirementKey?: string; // slugified requirement name for mapping lookup
}

/**
 * Parse a spec Markdown file into logical sections.
 * Each H2 becomes a section; H3 within Requirements becomes individual items.
 */
function parseSpecFile(markdown: string): ParsedSection[] {
  const lines = markdown.split('\n');
  const results: ParsedSection[] = [];

  let currentH2 = '';
  let currentH2Section = '';
  let currentH3 = '';
  let currentH3Key = '';
  let buffer: string[] = [];

  const flush = () => {
    const content = buffer.join('\n').trim();
    if (!content) return;

    if (currentH3 && currentH2Section === 'requirements') {
      results.push({
        section: 'requirements',
        title: currentH3,
        content,
        requirementKey: currentH3Key,
      });
    } else if (currentH2) {
      results.push({
        section: currentH2Section,
        title: currentH2,
        content,
      });
    }
    buffer = [];
  };

  for (const line of lines) {
    // Skip generator comment lines
    if (line.startsWith('> Generated by')) continue;
    if (line.startsWith('> Source files:')) continue;

    const h2Match = line.match(/^## (.+)/);
    const h3Match = line.match(/^### (.+)/);

    if (h2Match) {
      flush();
      currentH2 = h2Match[1].trim();
      currentH2Section = slugifySection(currentH2);
      currentH3 = '';
      currentH3Key = '';
    } else if (h3Match && currentH2Section === 'requirements') {
      flush();
      currentH3 = h3Match[1].trim();
      currentH3Key = slugifyRequirement(currentH3);
    } else if (!line.startsWith('# ')) {
      // Skip H1 (spec title handled by filename/domain)
      buffer.push(line);
    }
  }
  flush();

  return results;
}

function slugifySection(title: string): string {
  const lower = title.toLowerCase();
  if (lower.includes('purpose')) return 'purpose';
  if (lower.includes('entit')) return 'entities';
  if (lower.includes('requirement')) return 'requirements';
  if (lower.includes('design')) return 'design';
  if (lower.includes('architecture')) return 'architecture';
  if (lower.includes('sub-component') || lower.includes('subcomponent')) return 'subcomponents';
  return lower.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/** Extract requirement key from "Requirement: MapSomething" -> "mapSomething" */
function slugifyRequirement(title: string): string {
  const withoutPrefix = title.replace(/^Requirement:\s*/i, '').trim();
  // camelCase -> first char lowercase
  return withoutPrefix.charAt(0).toLowerCase() + withoutPrefix.slice(1);
}

// ============================================================================
// MAPPING INDEX
// ============================================================================

/**
 * Build a lookup: "domain:requirementKey" -> string[] of source files.
 * Filters out wildcard entries (*) and deduplicates.
 */
function buildMappingIndex(mappings: MappingEntry[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const m of mappings) {
    const key = `${m.domain}:${m.requirement}`;
    const files = (m.functions ?? [])
      .map(f => f.file)
      .filter(f => f && f !== '*');
    if (files.length > 0) {
      const existing = index.get(key) ?? [];
      const merged = [...new Set([...existing, ...files])];
      index.set(key, merged);
    }
  }
  return index;
}

// ============================================================================
// TEXT BUILDER
// ============================================================================

function buildText(domain: string, section: ParsedSection): string {
  const parts = [`[spec:${domain}] ${section.title}`];
  if (section.content) parts.push(section.content);
  return parts.join('\n');
}

export function searchableFieldsForSpecRow(row: Record<string, unknown>): SearchableFields {
  const domain = String(row.domain ?? '');
  const title = String(row.title ?? '');
  const prose = specRowProse(domain, title, String(row.text ?? ''));
  return {
    symbol: title,
    path: `[spec:${domain}]`,
    doc: prose,
  };
}

// ============================================================================
// ADR PARSER
// ============================================================================

interface AdrRecord {
  id: string;
  domain: string;
  section: string;
  title: string;
  text: string;
  linkedFiles: string;
}

async function findAdrFiles(decisionsDir: string): Promise<string[]> {
  if (!(await fileExists(decisionsDir))) return [];
  try {
    const entries = await readdir(decisionsDir);
    return entries
      .filter((f) => /^adr-\d+.*\.md$/i.test(f))
      .map((f) => join(decisionsDir, f))
      // Same symlink vector as findSpecFiles: an ADR-named link out of the repo.
      .filter((p) => isConfinedPath(decisionsDir, p));
  } catch (error) {
    throw new Error(`Cannot enumerate authoritative decision directory ${decisionsDir}`, { cause: error });
  }
}

async function parseAdrFiles(decisionsDir: string): Promise<AdrRecord[]> {
  const files = await findAdrFiles(decisionsDir);
  const records: AdrRecord[] = [];

  for (const filePath of files) {
    try {
      const content = await readFileConfined(
        decisionsDir,
        relative(decisionsDir, filePath),
        SPEC_ARTIFACT_MAX_BYTES,
        false,
        true,
      );
      const titleMatch = content.match(/^#\s+(ADR-\d+):\s+(.+)$/m);
      if (!titleMatch) continue;
      const adrNum = titleMatch[1];
      const title = titleMatch[2].trim();

      records.push({
        id: `decisions.${adrNum.toLowerCase()}`,
        domain: 'decisions',
        section: adrNum,
        title: `${adrNum}: ${title}`,
        text: `[decision] ${adrNum}: ${title}\n${content}`,
        linkedFiles: '[]',
      });
    } catch (error) {
      throw new Error(
        `Cannot read authoritative decision artifact ${relative(decisionsDir, filePath)}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  return records;
}

// ============================================================================
// SPEC VECTOR INDEX
// ============================================================================

export class SpecVectorIndex {
  static embeddingsPending(outputDir: string): boolean {
    const state = readSpecMeta(outputDir);
    return state.kind === 'current' && state.meta.embeddingsPending === true;
  }

  static async corpusReturned(outputDir: string, specsDir: string, decisionsDir: string): Promise<boolean> {
    const state = readSpecMeta(outputDir);
    if (state.kind !== 'current' || state.meta.embeddingsPending !== 'corpus-absent') return false;
    const files = await findSpecFiles(specsDir);
    if (!files?.length) return false;
    for (const file of files) {
      if ((await readSpecSections(specsDir, file)).length > 0) return true;
    }
    return (await parseAdrFiles(decisionsDir)).length > 0;
  }

  static async clearPendingEmbeddingsIfMissing(outputDir: string, specsDir: string): Promise<void> {
    if (!SpecVectorIndex.embeddingsPending(outputDir)) return;
    const release = await acquireSpecIndexLock(outputDir);
    try {
      await access(specsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await clearPendingSpecEmbeddings(outputDir);
    } finally {
      await release();
    }
  }

  /**
   * Discover all spec.md files under specsDir, parse them, enrich with mapping,
   * embed, and write to LanceDB table "specs".
   *
   * @param outputDir  Path to .openlore/analysis/
   * @param specsDir   Path to openspec/specs/ (or any directory containing domain/spec.md files)
   * @param mappingJsonPath  Path to mapping.json (optional -- no enrichment if absent)
   */
  static async build(
    outputDir: string,
    specsDir: string,
    embedSvc: Embedder | null,
    mappingJsonPath?: string,
    decisionsDir?: string,
    analysisFingerprint: string | null = publishedAnalysisFingerprint(outputDir),
  ): Promise<{ recordCount: number; hasEmbeddings: boolean; embeddingFailure?: string }> {
    const release = await acquireSpecIndexLock(outputDir);
    try {
      return await SpecVectorIndex._buildLocked(
        outputDir,
        specsDir,
        embedSvc,
        mappingJsonPath,
        decisionsDir,
        analysisFingerprint,
      );
    } finally {
      await release();
    }
  }

  private static async _buildLocked(
    outputDir: string,
    specsDir: string,
    embedSvc: Embedder | null,
    mappingJsonPath?: string,
    decisionsDir?: string,
    analysisFingerprint: string | null = null,
  ): Promise<{ recordCount: number; hasEmbeddings: boolean; embeddingFailure?: string }> {

    // Load mapping index (optional)
    let mappingIndex = new Map<string, string[]>();
    if (mappingJsonPath && await fileExists(mappingJsonPath)) {
      try {
        const raw = JSON.parse(await readFile(mappingJsonPath, 'utf-8'));
        mappingIndex = buildMappingIndex((raw.mappings ?? []) as MappingEntry[]);
      } catch {
        // non-fatal -- proceed without enrichment
      }
    }

    // Discover spec files — distinguish "directory missing" from "directory
    // present but empty" so callers can tell a misconfig from an unseeded repo.
    const specFiles = await findSpecFiles(specsDir);
    if (!specFiles?.length) {
      await clearPendingSpecEmbeddings(outputDir);
      throw new Error(
        specFiles
          ? `Spec directory ${specsDir} exists but contains no spec.md files — if your OpenSpec specs are elsewhere, point openspecPath at them`
          : `Spec directory ${specsDir} does not exist — run 'openlore init' (it now detects docs/specs/ and specs/)`
      );
    }

    // Parse all specs into records (without vectors)
    const records: AuthoritativeSpecRecord[] = [];

    for (const specFile of specFiles) {
      const domain = basename(dirname(specFile));
      const sections = await readSpecSections(specsDir, specFile);

      for (const sec of sections) {
        const reqKey = sec.requirementKey ?? sec.section;
        const mappingKey = `${domain}:${reqKey}`;
        const linkedFiles = mappingIndex.get(mappingKey) ?? [];

        const id = sec.requirementKey
          ? `${domain}.${sec.requirementKey}`
          : `${domain}.${sec.section}`;

        const text = buildText(domain, sec);

        records.push({
          id,
          domain,
          section: sec.section,
          title: sec.title,
          text,
          linkedFiles: JSON.stringify(linkedFiles),
        });
      }
    }

    // Also index ADR files from openspec/decisions/ if decisionsDir provided
    if (decisionsDir) {
      const adrRecords = await parseAdrFiles(decisionsDir);
      records.push(...adrRecords);
    }

    if (records.length === 0) {
      await clearPendingSpecEmbeddings(outputDir);
      throw new Error('No spec sections could be parsed');
    }

    // One record per id, so no section is lost at publication. Ids repeat when
    // non-Latin H2 headings all slug to an empty section, requirements share a
    // name, or ADRs share a number: the first keeps its id, each repeat gets the
    // next free `#<n>`. An id that does not repeat is unchanged.
    const taken = new Set<string>();
    for (const record of records) {
      let id = record.id;
      for (let n = 2; taken.has(id); n++) id = `${record.id}#${n}`;
      taken.add(id);
      record.id = id;
    }

    const dbPath = specDbPath(outputDir);
    const indexKey = embeddingIndexKey(embedSvc);
    const portable = indexKey !== undefined || needsGeneration(dbPath, TABLE_NAME, analysisFingerprint);
    const recordsDigest = digestSpecRecords(records);
    const metaState = readSpecMeta(outputDir);

    // Reuse is allowed only when both the authoritative inputs and the persisted
    // table agree with the atomically-published metadata. Missing legacy metadata
    // is still readable by search(), but is intentionally rebuilt here because it
    // cannot prove which inputs produced the table.
    if (metaState.kind === 'current'
      && !metaState.meta.embeddingsPending
      && (metaState.meta.analysisFingerprint ?? null) === analysisFingerprint
      && portable === usesStoredBackend(dbPath, TABLE_NAME)
      && metaState.meta.recordsDigest === recordsDigest
      && metaState.meta.recordCount === records.length
      && metaState.meta.hasEmbeddings === Boolean(embedSvc)
      && metaState.meta.model === (embedSvc?.modelName ?? null)
      && metaState.meta.embeddingKey === indexKey
      && SpecVectorIndex.exists(outputDir)
      && await SpecVectorIndex._tableMatchesDigest(outputDir, metaState.meta)) {
      // A verified no-op rebuild is still an authoritative freshness check.
      // Clear watcher changes that were reverted or did not affect indexed rows.
      await writeSpecMeta(outputDir, metaState.meta);
      return { recordCount: records.length, hasEmbeddings: metaState.meta.hasEmbeddings };
    }

    const persist = async (rows: Record<string, unknown>[], model: string | null) => {
      if (portable) {
        await publishVectorIndex(dbPath, TABLE_NAME, rows as VectorRecord[], model, analysisFingerprint, 0, indexKey);
        return storedSpecTable(await openStoredVectorIndex(dbPath, TABLE_NAME));
      }
      const db = await connectIndexDb(dbPath);
      return db.createTable(TABLE_NAME, rows, { mode: 'overwrite' });
    };

    // ── BM25-only build (no embedding service) ───────────────────────────────
    // Write records without a `vector` column and record hasEmbeddings:false.
    if (!embedSvc) {
      const table = await persist(records, null);
      const rows = await table.query().toArray() as Record<string, unknown>[];
      const meta: SpecIndexMeta = {
        hasEmbeddings: false,
        dim: 0,
        model: null,
        builtAt: new Date().toISOString(),
        schemaVersion: META_SCHEMA_VERSION,
        recordsDigest,
        analysisFingerprint,
        recordCount: records.length,
        tableDigest: digestPersistedSpecRows(rows),
      };
      await writeSpecMeta(outputDir, meta);
      await SpecVectorIndex._rememberVerifiedTable(outputDir, table, meta);
      return { recordCount: records.length, hasEmbeddings: false };
    }

    // Every section or ADR keeps its primary text and stable logical id.
    const loadReusable = () => readReusableEmbeddingParts(dbPath, TABLE_NAME, embedSvc.modelName, indexKey);
    const reusable = metaState.kind === 'current' && metaState.meta.embeddingsPending
      ? await loadReusable()
      : null;
    const partsFor = (cache: ReadonlyMap<string, EmbeddingPart[]>) =>
      records.map(record => cache.get(embeddingInputKey(record.id, record.text)) ?? []);
    const request = async (positions: number[]) => {
      if (positions.length === 0) return [];
      const parts = await embedIndexTexts(embedSvc, positions.map(i => records[i].text));
      if (parts.length !== positions.length) {
        throw new Error(`Embedding count mismatch: expected ${positions.length}, got ${parts.length}`);
      }
      return parts;
    };
    let embeddingFailure: string | undefined;
    let vectors: EmbeddingPart[][] = reusable ? partsFor(reusable) : records.map(() => []);
    try {
      const missing = [...records.keys()].filter(i => vectors[i].length === 0);
      const fresh = await request(missing);
      const dimension = fresh.find(parts => parts.length)?.[0].vector.length;
      // A provider can change dimensions under the same name and budget.
      if (dimension && vectors.some(parts => parts[0] && parts[0].vector.length !== dimension)) {
        const cached = [...records.keys()].filter(i => vectors[i].length > 0);
        const refreshed = await request(cached);
        for (const [i, position] of cached.entries()) vectors[position] = refreshed[i];
      }
      for (const [i, position] of missing.entries()) vectors[position] = fresh[i];
    } catch (error) {
      if (!(error instanceof EmbeddingResponseError)) throw error;
      embeddingFailure = error.message;
      vectors = partsFor(reusable ?? await loadReusable());
    }
    const fullRecords = records.flatMap((record, i) => embeddingRows(record, vectors[i], indexKey !== undefined)
      .map(row => isPrimaryEmbeddingRow(row) ? row : { ...row, linkedFiles: '[]' }));
    const dim = fullRecords.find(record => record.vector)?.vector?.length ?? 0;
    const model = dim ? embedSvc.modelName ?? null : null;
    const table = await persist(fullRecords, model);
    const persistedRows = await table.query().toArray() as Record<string, unknown>[];
    const meta: SpecIndexMeta = {
      hasEmbeddings: dim > 0,
      dim,
      model,
      builtAt: new Date().toISOString(),
      schemaVersion: META_SCHEMA_VERSION,
      recordsDigest,
      analysisFingerprint,
      recordCount: records.length,
      tableDigest: digestPersistedSpecRows(persistedRows),
      ...(dim && indexKey ? { embeddingKey: indexKey } : {}),
      ...(embeddingFailure && { embeddingsPending: true }),
    };
    await writeSpecMeta(outputDir, meta);
    await SpecVectorIndex._rememberVerifiedTable(outputDir, table, meta);

    return { recordCount: records.length, hasEmbeddings: dim > 0, ...(embeddingFailure && { embeddingFailure }) };
  }

  /**
   * Semantic search over the spec index.
   */
  static async search(
    outputDir: string,
    query: string,
    embedSvc: Embedder | null | undefined,
    opts: {
      limit?: number;
      domain?: string;
      section?: string;
      /** Internal diagnostic: return the ordinary bounded candidate window before result cutoff. */
      traceCandidates?: boolean;
      vocabularyExpansion?: boolean;
      status?: SearchStatus;
    } = {}
  ): Promise<SpecSearchResult[]> {
    return (await SpecVectorIndex.searchWithFreshness(outputDir, query, embedSvc, opts)).results;
  }

  /** Read search results and their freshness disclosure from one locked index generation. */
  static async searchWithFreshness(
    outputDir: string,
    query: string,
    embedSvc: Embedder | null | undefined,
    opts: {
      limit?: number;
      domain?: string;
      section?: string;
      traceCandidates?: boolean;
      vocabularyExpansion?: boolean;
      status?: SearchStatus;
    } = {},
  ): Promise<SpecSearchSnapshot> {
    const queryVector = await SpecVectorIndex._embedQueryOutsideLock(outputDir, query, embedSvc);
    const release = await acquireSpecIndexLock(outputDir, true);
    try {
      const searchResult = await SpecVectorIndex._searchLocked(outputDir, query, embedSvc, queryVector, opts);
      return { ...searchResult, indexFreshness: SpecVectorIndex._freshnessUnlocked(outputDir) };
    } finally {
      await release();
    }
  }

  private static async _embedQueryOutsideLock(
    outputDir: string,
    query: string,
    embedSvc: Embedder | null | undefined,
  ): Promise<number[] | null> {
    if (!embedSvc) return null;

    // Avoid remote work for a known BM25-only generation. This metadata read is
    // short and locked; the network call itself deliberately is not.
    const release = await acquireSpecIndexLock(outputDir, true);
    let shouldEmbed = true;
    try {
      const state = readSpecMeta(outputDir);
      const tableExists = hasStoredVectorIndex(specDbPath(outputDir), TABLE_NAME);
      if (!tableExists || state.kind === 'malformed') {
        shouldEmbed = false;
      } else if (state.kind === 'current' || state.kind === 'legacy') {
        shouldEmbed = state.meta.hasEmbeddings
          && (!state.meta.model || !embedSvc.modelName || state.meta.model === embedSvc.modelName);
      }
    } finally {
      await release();
    }
    if (!shouldEmbed) return null;

    try {
      const [queryVector] = await embedSvc.embed([query]);
      return queryVector ?? null;
    } catch {
      return null;
    }
  }

  private static async _searchLocked(
    outputDir: string,
    query: string,
    embedSvc: Embedder | null | undefined,
    queryVector: number[] | null,
    opts: {
      limit?: number;
      domain?: string;
      section?: string;
      traceCandidates?: boolean;
      vocabularyExpansion?: boolean;
      status?: SearchStatus;
    },
  ): Promise<LockedSpecSearchResult> {

    const { limit = 10, domain, section, traceCandidates = false, vocabularyExpansion = true } = opts;

    if (!SpecVectorIndex.exists(outputDir)) {
      if (opts.status) throw new IndexUnavailable('missing-index', 'No saved search index for this table. Run OpenLore analysis to build it.');
      throw new Error('No spec index found. Run "openlore analyze" first.');
    }

    const dbPath = specDbPath(outputDir);
    const stored = usesStoredBackend(dbPath, TABLE_NAME) ? await openStoredVectorIndex(dbPath, TABLE_NAME) : null;
    const table = stored
      ? storedSpecTable(stored)
      : await (await connectIndexDb(dbPath, 'read')).openTable(TABLE_NAME);
    if (stored || opts.status) {
      // Recheck the model and dimensions after reacquiring the generation lock,
      // without issuing a second request to the embedding service.
      const prepared = queryVector;
      queryVector = await searchVector(stored ?? await openStoredVectorIndex(dbPath, TABLE_NAME), query,
        embedSvc && { modelName: embedSvc.modelName, embed: async () => prepared ? [prepared] : [] }, opts.status);
    }

    // ── BM25-only path ─────────────────────────────────────────────────────────
    // Force BM25 when no embedder is available OR the spec index was built
    // without embeddings (no `vector` column). Missing sidecar ⇒ legacy embedded.
    const metaState = readSpecMeta(outputDir);
    const meta = metaState.kind === 'current' || metaState.kind === 'legacy' ? metaState.meta : null;
    if (metaState.kind === 'current'
      && !await SpecVectorIndex._tableMatchesDigest(outputDir, metaState.meta, table)) {
      throw new Error('Spec index content does not match its metadata. Run "openlore analyze" to rebuild it.');
    }
    // Schema-v1 and missing metadata cannot prove table shape. Probe the actual
    // table before selecting ANN so a missing/corrupt sidecar on a BM25-only
    // table never turns into a nearestTo() call against a nonexistent column.
    const indexHasEmbeddings = stored ? stored.identity.dim > 0 : metaState.kind === 'current'
      ? metaState.meta.hasEmbeddings
      : (await table.schema()).fields.some((field: { name: string }) => field.name === 'vector');
    const indexMatchesEmbedder = !!stored || !meta
      || meta.model === (embedSvc?.modelName ?? null);
    if (!embedSvc || !indexHasEmbeddings || !queryVector || !indexMatchesEmbedder) {
      return {
        results: await SpecVectorIndex._bm25Only(outputDir, table, query, limit, domain, section, traceCandidates, vocabularyExpansion),
        retrievalMode: expandVocabularyQuery(outputDir, [], vocabularyExpansion).vocabularyAvailable
          ? 'keyword+vocabulary'
          : 'keyword',
      };
    }

    // Dimension safety-net: a model switch without a spec-index rebuild would make
    // the query vector's dimension disagree with the stored vectors and crash ANN.
    if (meta && meta.dim > 0 && queryVector.length !== meta.dim) {
      return {
        results: await SpecVectorIndex._bm25Only(outputDir, table, query, limit, domain, section, traceCandidates, vocabularyExpansion),
        retrievalMode: expandVocabularyQuery(outputDir, [], vocabularyExpansion).vocabularyAvailable
          ? 'keyword+vocabulary'
          : 'keyword',
      };
    }

    const fetchLimit = Math.min(limit * 10, 500);
    const densePredicate = specSearchPredicate(domain, section);
    let rows: Record<string, unknown>[];
    if (stored) {
      rows = await stored.backend.searchDense(queryVector, fetchLimit, densePredicate,
        row => (!domain || row.domain === domain) && (!section || row.section === section));
    } else {
      const native = await (await connectIndexDb(dbPath, 'read')).openTable(TABLE_NAME);
      let denseQuery = native.query().nearestTo(queryVector).distanceType('cosine');
      if (densePredicate) denseQuery = denseQuery.where(densePredicate);
      rows = await denseQuery.limit(fetchLimit).toArray();
    }

    const filtered = rows
      .filter((row: Record<string, unknown>) => {
        if (domain && (row.domain as string) !== domain) return false;
        if (section && (row.section as string) !== section) return false;
        return true;
      })
      .slice(0, traceCandidates ? undefined : limit);

    const results = filtered.map((row: Record<string, unknown>) => {
      let linkedFiles: string[] = [];
      try {
        linkedFiles = JSON.parse(row.linkedFiles as string) as string[];
      } catch { /* ignore */ }

      return {
        record: {
          id: row.id as string,
          domain: row.domain as string,
          section: row.section as string,
          title: row.title as string,
          text: row.text as string,
          linkedFiles,
        },
        score: row._distance as number,
        scoreKind: 'cosine_distance' as const,
        matchEvidence: vectorMatchEvidence(3),
      };
    });
    if (stored?.identity.hasKeywordOnlyRows) {
      const lexical = await SpecVectorIndex._bm25Only(
        outputDir, table, query, limit, domain, section, traceCandidates, vocabularyExpansion, true,
      );
      return {
        results: [...lexical, ...results].slice(0, traceCandidates ? undefined : limit),
        retrievalMode: 'semantic',
      };
    }
    return { results, retrievalMode: 'semantic' };
  }

  /**
   * BM25-only search over the spec corpus: used when no embedding service is
   * available or the index was built without embeddings. Scores the full
   * corpus with BM25 and returns the top `limit` matching sections.
   */
  private static async _bm25Only(
    outputDir: string,
    table: { query(): { toArray(): Promise<Record<string, unknown>[]> } },
    query: string,
    limit: number,
    domain?: string,
    section?: string,
    traceCandidates = false,
    vocabularyExpansion = true,
    onlyWithoutVectors = false,
  ): Promise<SpecSearchResult[]> {
    const allRows = (await table.query().toArray()).filter(row =>
      isPrimaryEmbeddingRow(row) && (!onlyWithoutVectors || row.vector == null));
    const corpus = buildBm25Corpus(
      allRows.map(r => ({ id: r.id as string, text: r.text as string }))
    );
    const queryTokens = tokenize(query);
    const expandedQuery = expandVocabularyQuery(outputDir, queryTokens, vocabularyExpansion);
    const rowById = new Map(allRows.map(r => [r.id as string, r]));

    return corpus.docs
      .map((doc, i) => ({
        idx: i,
        score: bm25Score(corpus, queryTokens, i),
        expansionScore: bm25Score(corpus, expandedQuery.expansionTokens, i),
        id: doc.id,
      }))
      .filter(({ score, expansionScore }) => score > 0 || expansionScore > 0)
      // Deterministic ordering: score desc, ties broken by id asc.
      .sort(compareVocabularyRank)
      .map(({ idx, score, expansionScore }) => {
        const row = rowById.get(corpus.docs[idx].id);
        return row ? { row, idx, score, expansionScore } : null;
      })
      .filter((x): x is { row: Record<string, unknown>; idx: number; score: number; expansionScore: number } => x !== null)
      .filter(({ row }) => {
        if (domain && (row.domain as string) !== domain) return false;
        if (section && (row.section as string) !== section) return false;
        return true;
      })
      .slice(0, traceCandidates ? limit * 3 : limit)
      .map(({ row, idx, score, expansionScore }) => {
        let linkedFiles: string[] = [];
        try {
          linkedFiles = JSON.parse(row.linkedFiles as string) as string[];
        } catch { /* ignore */ }
        return {
          record: {
            id: row.id as string,
            domain: row.domain as string,
            section: row.section as string,
            title: row.title as string,
            text: row.text as string,
            linkedFiles,
          },
          score: score > 0 ? score : expansionScore,
          scoreKind: 'bm25' as const,
          matchEvidence: bm25MatchEvidence(
            corpus,
            score > 0 ? queryTokens : expandedQuery.expansionTokens,
            idx,
            searchableFieldsForSpecRow(row),
            score > 0 ? 1 : 2,
          ),
          ...(() => {
            const terms = scoredExpansionTerms(expandedQuery.expansionTokens, corpus.docs[idx].tfMap);
            return terms.length > 0 ? { expansionTerms: terms } : {};
          })(),
        };
      });
  }

  /**
   * Record spec files changed since the current index build. The receipt is
   * versioned and tied to builtAt, so a later full build makes an older receipt
   * inert without requiring a racy delete.
   */
  static async noteSpecFilesChanged(outputDir: string, files: string[]): Promise<void> {
    const release = await acquireSpecIndexLock(outputDir);
    try {
      const state = readSpecMeta(outputDir);
      if (state.kind !== 'current' && state.kind !== 'legacy') return;
      const builtAt = state.meta.builtAt;
      const receiptPath = specFreshnessPath(outputDir);
      const previous = readSpecFreshnessReceipt(outputDir);
      // Missing, malformed, oversized, or generation-mismatched history cannot
      // be reconstructed from the current batch. Persist an explicit sticky
      // unavailable state until a full rebuild establishes a new zero point.
      if (!previous || previous.indexBuiltAt !== builtAt) {
        await atomicWriteFile(outputWriteRoot(outputDir), receiptPath, JSON.stringify({
          schemaVersion: 1,
          indexBuiltAt: builtAt,
          changedFiles: [],
          trackingUnavailable: true,
        } satisfies SpecFreshnessReceipt, null, 2) + '\n');
        return;
      }
      const changedFiles = new Set(
        previous.changedFiles,
      );
      for (const file of files) changedFiles.add(file.split('\\').join('/'));
      const nextReceipt: SpecFreshnessReceipt = {
        schemaVersion: 1,
        indexBuiltAt: builtAt,
        changedFiles: [...changedFiles].sort(),
      };
      let payload = JSON.stringify(nextReceipt, null, 2) + '\n';
      if (Buffer.byteLength(payload) > FRESHNESS_MAX_BYTES) {
        payload = JSON.stringify({
          schemaVersion: 1,
          indexBuiltAt: builtAt,
          changedFiles: [],
          trackingUnavailable: true,
        } satisfies SpecFreshnessReceipt, null, 2) + '\n';
      }
      await atomicWriteFile(outputWriteRoot(outputDir), receiptPath, payload);
    } finally {
      await release();
    }
  }

  /** Honest spec-index freshness for serving; malformed/stale receipts report unavailable. */
  static async freshness(outputDir: string): Promise<SpecIndexFreshness | null> {
    const release = await acquireSpecIndexLock(outputDir, true);
    try {
      return SpecVectorIndex._freshnessUnlocked(outputDir);
    } finally {
      await release();
    }
  }

  private static _freshnessUnlocked(outputDir: string): SpecIndexFreshness | null {
    const state = readSpecMeta(outputDir);
    if (state.kind !== 'current' && state.kind !== 'legacy') {
      return hasStoredVectorIndex(specDbPath(outputDir), TABLE_NAME)
        ? { builtAt: null, tracking: 'unavailable', changedFileCount: null, changedFiles: [] }
        : null;
    }
    const receipt = readSpecFreshnessReceipt(outputDir);
    if (!receipt || receipt.indexBuiltAt !== state.meta.builtAt) {
      return {
        builtAt: state.meta.builtAt,
        tracking: 'unavailable',
        changedFileCount: null,
        changedFiles: [],
      };
    }
    const changedFiles = [...receipt.changedFiles].sort();
    return {
      builtAt: state.meta.builtAt,
      tracking: 'tracked',
      changedFileCount: changedFiles.length,
      changedFiles: changedFiles.slice(0, FRESHNESS_RETURNED_FILES),
      ...(changedFiles.length > FRESHNESS_RETURNED_FILES ? { changedFilesTruncated: true } : {}),
    };
  }

  /**
   * Returns true if the spec index table exists.
   */
  static exists(outputDir: string): boolean {
    // LanceDB stores each table as a subfolder inside the DB folder
    if (!hasStoredVectorIndex(specDbPath(outputDir), TABLE_NAME)) return false;
    return readSpecMeta(outputDir).kind !== 'malformed';
  }

  private static async _rememberVerifiedTable(
    outputDir: string,
    table: { version(): Promise<number | string> },
    meta: SpecIndexMeta,
  ): Promise<void> {
    verifiedSpecTables.set(join(outputDir, DB_FOLDER), {
      metaDigest: JSON.stringify(meta),
      tableVersion: await table.version(),
    });
  }

  private static async _tableMatchesDigest(
    outputDir: string,
    meta: SpecIndexMeta,
    existingTable?: { version(): Promise<number | string>; query(): { toArray(): Promise<Record<string, unknown>[]> } },
  ): Promise<boolean> {
    try {
      let table = existingTable;
      if (!table) {
        const path = specDbPath(outputDir);
        table = usesStoredBackend(path, TABLE_NAME)
          ? storedSpecTable(await openStoredVectorIndex(path, TABLE_NAME))
          : await (await connectIndexDb(path, 'read')).openTable(TABLE_NAME);
      }
      const dbPath = join(outputDir, DB_FOLDER);
      const metaDigest = JSON.stringify(meta);
      // Lance publishes supported mutations as immutable table versions. This
      // lookup is constant-cost; recursively statting every fragment made every
      // warm query scale with the physical table layout.
      const tableVersion = await table.version();
      const cached = verifiedSpecTables.get(dbPath);
      if (cached?.metaDigest === metaDigest && cached.tableVersion === tableVersion) return true;

      const rows = await table.query().toArray() as Record<string, unknown>[];
      const originals = rows.filter(isPrimaryEmbeddingRow);
      if (originals.length !== meta.recordCount) return false;
      const vectorLengths = rows.map(row => row.vector == null
        ? null
        : Array.from(row.vector as ArrayLike<number>).length);
      if (meta.hasEmbeddings) {
        if (meta.dim <= 0 || vectorLengths.every(length => length === null)
          || vectorLengths.some(length => length !== meta.dim && !(meta.embeddingKey && length === null))) return false;
      } else if (meta.dim !== 0 || vectorLengths.some(length => length !== null)) {
        return false;
      }
      const records = originals.map(row => ({
        id: String(row.id ?? ''),
        domain: String(row.domain ?? ''),
        section: String(row.section ?? ''),
        title: String(row.title ?? ''),
        text: String(row.text ?? ''),
        linkedFiles: String(row.linkedFiles ?? ''),
      }));
      const matches = digestSpecRecords(records) === meta.recordsDigest
        && digestPersistedSpecRows(rows) === meta.tableDigest;
      if (matches) {
        verifiedSpecTables.set(dbPath, { metaDigest, tableVersion });
      }
      return matches;
    } catch {
      return false;
    }
  }
}

// ============================================================================
// HELPERS
// ============================================================================

async function readSpecSections(specsDir: string, file: string): Promise<ParsedSection[]> {
  const path = relative(specsDir, file);
  let markdown: string;
  try {
    markdown = await readFileConfined(specsDir, path, SPEC_ARTIFACT_MAX_BYTES, false, true);
  } catch (error) {
    throw new Error(
      `Cannot read authoritative spec artifact ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return parseSpecFile(markdown);
}

async function findSpecFiles(specsDir: string): Promise<string[] | null> {
  let entries: string[];
  try {
    entries = await readSpecFolderNames(specsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  const results: string[] = [];
  for (const entry of entries) {
    const specFile = join(specsDir, entry, 'spec.md');
    // Never index a symlink to content outside the repository's spec directory.
    if (!isConfinedPath(specsDir, specFile)) continue;
    try {
      await access(specFile);
      results.push(specFile);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return results;
}
