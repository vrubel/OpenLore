/**
 * EmbeddingService
 *
 * Computes text embeddings via any OpenAI-compatible `/embeddings` endpoint
 * (OpenAI, Ollama, LocalAI, vLLM, LM Studio, …).
 *
 * Configuration (in priority order):
 *   1. Constructor argument `EmbeddingConfig`
 *   2. Environment variables: EMBED_BASE_URL, EMBED_MODEL, EMBED_API_KEY
 *
 * The service batches texts in groups of `batchSize` (default 64) and
 * resolves all batches sequentially to avoid overloading the server.
 */

import type { OpenLoreConfig } from '../../types/index.js';
import { embedTextParts, type EmbeddingBudget, type EmbeddingPart } from './embedding-text-parts.js';

export type { EmbeddingPart } from './embedding-text-parts.js';

export async function embedIndexTexts(embedder: Embedder, texts: string[]): Promise<EmbeddingPart[][]> {
  if (embedder.embedIndexTexts) return embedder.embedIndexTexts(texts);
  const vectors = await embedder.embed(texts);
  if (vectors.length !== texts.length) throw new Error('Embedding count does not match the input batch');
  return texts.map((text, index) => [{ start: 0, end: text.length, vector: vectors[index] }]);
}

const INPUT_LENGTH_CODES = new Set(['exceed_context_size_error', 'context_length_exceeded', 'input_too_long']);

const INPUT_LENGTH_MESSAGES = [
  /^\s*(?:(?:this|the) model(?:['’]s)? )?maximum context length is \d/i,
  /^\s*(?:invalid 'input(?:\[\d+\])?':\s*)?maximum (?:input length|request size) is \d[\d,]* tokens?\b/i,
  /^\s*(?:the )?(?:input|prompt)(?: \(\d[\d,]* tokens?\))? (?:is )?too (?:long|large)\b/i,
  /^\s*(?:please reduce the length of the input prompt\.\s*)?(?:the )?(?:input|prompt)(?: (?:length|size|token count)| \(\d[\d,]* tokens?\))? (?:exceeds?|is larger than) (?:the )?(?:max(?:imum)?|allowed|model['’]s|context (?:length|size))\b/i,
  /^\s*(?:payload|request (?:entity|body)) (?:is )?too large\b/i,
  /^\s*too many (?:input )?tokens\b/i,
];

export class EmbeddingResponseError extends Error {}

function embeddingTransportError(error: unknown): EmbeddingResponseError {
  const message = error instanceof Error ? error.message : String(error);
  return new EmbeddingResponseError(`Embedding connection failed: ${message}`, { cause: error });
}

async function readEmbeddingResponse(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new EmbeddingResponseError(`Invalid JSON in HTTP ${response.status} embedding response`, { cause: error });
    }
    throw embeddingTransportError(error);
  }
}

function checkedEmbeddingVectors(vectors: unknown[], expected: number): number[][] {
  if (vectors.length !== expected) {
    throw new EmbeddingResponseError(`Embedding count mismatch: received ${vectors.length} vectors for ${expected} inputs`);
  }
  const first = vectors[0];
  const dimension = Array.isArray(first) ? first.length : 0;
  if (vectors.some(vector => !Array.isArray(vector) || !dimension || vector.length !== dimension
      || vector.some(value => typeof value !== 'number' || !Number.isFinite(value)))) {
    throw new EmbeddingResponseError('Embedding response contains invalid vectors or inconsistent dimensions');
  }
  return vectors as number[][];
}

class EmbeddingInputTooLong extends Error {}

function lengthRefusal(status: number, body: string, viaEmbedder = false): boolean {
  if (status === 413) return true;
  if (viaEmbedder ? status !== 502 : ![400, 422, 500].includes(status)) return false;

  let value;
  try {
    value = JSON.parse(body);
  } catch {
    value = body;
  }
  if (viaEmbedder) return value?.code === 'embedding_input_too_long';
  if ([value?.error?.code, value?.error?.type, value?.code, value?.type]
    .some(code => INPUT_LENGTH_CODES.has(code))) return true;

  // Check the provider's diagnostics, never the input echoed in other response fields.
  const messages = [value, value?.message, value?.error, value?.error?.message, value?.detail, value?.detail?.message];
  return messages.some(message => typeof message === 'string'
    && INPUT_LENGTH_MESSAGES.some(pattern => pattern.test(message)));
}

import {
  EMBED_TLS_ENV,
  announceInsecureTls,
  envTlsOptOut,
  isInsecureTlsAllowed,
  withRelaxedTls,
} from '../services/tls-scope.js';
import { refuseRepoConfiguredEndpoint, rejectRepoConfiguredTlsOptOut } from '../services/repo-config-trust.js';

// ============================================================================
// TYPES
// ============================================================================

/**
 * The structural contract every embedder satisfies. `VectorIndex` is agnostic to
 * the embedder source — only construction differs between the remote
 * (`EmbeddingService`) and on-device (`LocalEmbeddingService`) providers.
 * See {@link resolveEmbedder} (in `embedder.ts`) for the shared provider
 * selection used by every consumer.
 */
export interface Embedder {
  /** Compute one embedding vector per input text, in the same order. */
  embed(texts: string[]): Promise<number[][]>;
  /**
   * Identifier recorded in the index metadata sidecar. Local-provider names are
   * prefixed `local:` so the served retrieval mode can be derived without
   * re-constructing the embedder.
   */
  readonly modelName: string;
  readonly indexEmbeddingKey?: string;
  embedIndexTexts?(texts: string[]): Promise<EmbeddingPart[][]>;
}

export interface EmbeddingConfig {
  /** Base URL of the OpenAI-compatible API, e.g. "http://localhost:11434/v1" */
  baseUrl: string;
  /** Embedding model name, e.g. "nomic-embed-text" or "text-embedding-3-small" */
  model: string;
  /** API key — optional for local servers */
  apiKey?: string;
  /** Maximum number of texts per API call (default: 64) */
  batchSize?: number;
  /** Disable SSL certificate verification (e.g. self-signed certs on local servers) */
  skipSslVerify?: boolean;
  /** Optional operator-provided context window and model-specific tokenizer endpoint. */
  maxInputTokens?: number;
  tokenizerUrl?: string;
  /** A tokenizer with its special tokens already included. */
  budget?: EmbeddingBudget;
  /**
   * Distributed mode (PDLC §12, D7 axis A): when set, embeddings are computed by routing chunks to the
   * brain-zone EMBEDDER service (`POST {embedderUrl}/embed {chunks}` → `{vectors}`) instead of calling the
   * model provider directly. The analyst stays in the factory zone (no egress to the model); only the
   * embedder (brain) holds embedding egress. When unset → direct `/embeddings` as before (backward-compatible).
   */
  embedderUrl?: string;
  /** Bearer token the embedder requires (optional; loopback/no-auth if unset). */
  embedderToken?: string;
}

// ============================================================================
// EMBEDDING SERVICE
// ============================================================================

export class EmbeddingService implements Embedder {
  private baseUrl: string;
  private model: string;
  private apiKey: string;
  private batchSize: number;
  private embedderUrl: string;
  private embedderToken: string;
  private relaxTls: boolean;
  private readonly maxInputTokens?: number;
  private readonly tokenizerUrl?: string;
  private readonly budget?: EmbeddingBudget;

  /**
   * Maximum characters per text before truncation.
   * ~24 000 chars ≈ 6 000 words ≈ 8 000 tokens — stays under the 8 192-token
   * limit of most embedding models (nomic-embed-text, text-embedding-3-small…).
   */
  private static readonly MAX_CHARS_PER_TEXT = 24000;

  constructor(config: EmbeddingConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.model = config.model;
    this.apiKey = config.apiKey ?? '';
    this.batchSize = config.batchSize ?? 64;
    this.embedderUrl = (config.embedderUrl ?? '').replace(/\/$/, '');
    this.embedderToken = config.embedderToken ?? '';
    this.relaxTls = config.skipSslVerify === true;
    const maxInputTokens = config.maxInputTokens;
    if (maxInputTokens && Number.isSafeInteger(maxInputTokens) && maxInputTokens > 0) this.maxInputTokens = maxInputTokens;
    this.tokenizerUrl = config.tokenizerUrl?.trim() || undefined;
    this.budget = config.budget;
    if (config.skipSslVerify) {
      announceInsecureTls('embedding.skipSslVerify');
    }
  }

  /** The configured embedding model name (recorded in the index metadata sidecar). */
  get modelName(): string {
    return this.model;
  }

  get indexEmbeddingKey(): string {
    const policy = this.embedderUrl ? 'internal' : this.tokenizerUrl || this.budget ? 'tokenizer' : 'provider';
    return JSON.stringify(['text-parts-v1', this.model, policy, this.budget?.maxInputTokens ?? this.maxInputTokens ?? null]);
  }

  /** Index complete text while keeping the one-vector query API. */
  async embedIndexTexts(texts: string[]): Promise<EmbeddingPart[][]> {
    if (!texts.length) return [];
    const budget = this.budget ?? (this.embedderUrl ? await this.internalBudget() : this.directBudget());
    return embedTextParts(texts, batch => this.callEmbeddingsApi(batch), {
      batchSize: this.batchSize, budget,
      isLengthFailure: error => error instanceof EmbeddingInputTooLong,
    });
  }

  private directBudget(): EmbeddingBudget | undefined {
    const { maxInputTokens, tokenizerUrl } = this;
    if (!maxInputTokens || !tokenizerUrl) return undefined;
    return {
      maxInputTokens,
      countTokens: async texts => {
        const headers = { 'Content-Type': 'application/json' };
        const counts: number[] = [];
        for (let start = 0; start < texts.length; start += 8) {
          counts.push(...await Promise.all(texts.slice(start, start + 8).map(async content => {
            const response = await withRelaxedTls(() => fetch(tokenizerUrl, {
              method: 'POST', headers, body: JSON.stringify({ content, add_special: true }),
              redirect: 'error', signal: AbortSignal.timeout(30_000),
            }), this.relaxTls || isInsecureTlsAllowed());
            if (!response.ok) throw new Error('Embedding tokenizer rejected the request');
            const { tokens } = await response.json() as { tokens?: unknown[] };
            if (!Array.isArray(tokens)) throw new Error('Embedding tokenizer did not return tokens');
            return tokens.length;
          })));
        }
        return counts;
      },
    };
  }

  private async internalBudget(): Promise<EmbeddingBudget | undefined> {
    const count = async (chunks: string[]) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.embedderToken) headers['Authorization'] = `Bearer ${this.embedderToken}`;
      const response = await withRelaxedTls(() => fetch(`${this.embedderUrl}/embed/token-count`, {
        method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
        body: JSON.stringify(this.model ? { chunks, model: this.model } : { chunks }),
      }), this.relaxTls || isInsecureTlsAllowed());
      if (!response.ok) throw new Error('Embedding tokenizer is unavailable');
      return await response.json() as { maxInputTokens?: number; tokenCounts?: number[] };
    };
    try {
      const capability = await count([]);
      const maxInputTokens = capability.maxInputTokens;
      if (!maxInputTokens || !Number.isSafeInteger(maxInputTokens) || maxInputTokens < 0) return undefined;
      return {
        maxInputTokens,
        countTokens: async texts => {
          const result = await count(texts);
          if (result.maxInputTokens !== maxInputTokens || !Array.isArray(result.tokenCounts)) {
            throw new Error('Embedding tokenizer configuration changed');
          }
          return result.tokenCounts;
        },
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Build an EmbeddingService from environment variables.
   * Throws if EMBED_BASE_URL or EMBED_MODEL are not set.
   */
  static fromEnv(): EmbeddingService {
    // Distributed (PDLC §12, D7 axis A): EMBEDDER_URL routes through the brain-zone embedder. Detection by
    // presence; backward-compatible (no EMBEDDER_URL → direct provider as before). EMBED_MODEL optional here
    // (the embedder carries its own model; passed through if set).
    const embedderUrl = process.env.EMBEDDER_URL;
    if (embedderUrl) {
      return new EmbeddingService({
        baseUrl: embedderUrl,
        model: process.env.EMBED_MODEL ?? '',
        embedderUrl,
        embedderToken: process.env.EMBEDDER_TOKEN,
        maxInputTokens: Number(process.env.EMBED_MAX_INPUT_TOKENS),
        skipSslVerify: process.env.EMBED_SKIP_SSL_VERIFY === '1' || process.env.EMBED_SKIP_SSL_VERIFY === 'true',
      });
    }
    const baseUrl = process.env.EMBED_BASE_URL;
    const model = process.env.EMBED_MODEL;
    if (!baseUrl) throw new Error('EMBED_BASE_URL environment variable is required');
    if (!model) throw new Error('EMBED_MODEL environment variable is required');
    return new EmbeddingService({
      baseUrl,
      model,
      apiKey: process.env.EMBED_API_KEY,
      maxInputTokens: Number(process.env.EMBED_MAX_INPUT_TOKENS),
      tokenizerUrl: process.env.EMBED_TOKENIZER_URL,
      skipSslVerify: envTlsOptOut(EMBED_TLS_ENV),
    });
  }

  /**
   * Build a remote EmbeddingService from a OpenLoreConfig.
   * Returns null if no remote embedding config is present (missing baseUrl/model
   * or a non-remote provider). Use `resolveEmbedder` (in `embedder.ts`) to also
   * pick up the local provider.
   */
  static fromConfig(cfg: OpenLoreConfig): EmbeddingService | null {
    if (cfg.embedding?.provider === 'local') return null;
    if (!cfg.embedding?.baseUrl || !cfg.embedding?.model) return null;
    // This config is committed in the analyzed repository, and embedding ships the
    // repo's OWN SOURCE TEXT (plus any embedding key) to `baseUrl`. Unlike the LLM
    // compat endpoint there IS a safe fallback here — the local BM25 keyword index,
    // which is the zero-config default — so a non-loopback endpoint the repository
    // chose is refused rather than merely disclosed.
    const trustedBaseUrl = refuseRepoConfiguredEndpoint(
      'embedding.baseUrl',
      cfg.embedding.baseUrl,
      'Falling back to the local keyword (BM25) index; set EMBED_BASE_URL to use a remote endpoint deliberately.',
    );
    if (!trustedBaseUrl) return null;
    return new EmbeddingService({
      baseUrl: trustedBaseUrl,
      model: cfg.embedding.model,
      apiKey: cfg.embedding.apiKey,
      // The repository's own opt-out is refused (always false); the OPERATOR's
      // environment still applies, so a config-selected loopback endpoint with a
      // self-signed certificate is reachable without inventing a repo-trusted flag.
      skipSslVerify:
        rejectRepoConfiguredTlsOptOut('embedding.skipSslVerify', cfg.embedding.skipSslVerify) ||
        envTlsOptOut(EMBED_TLS_ENV),
      batchSize: cfg.embedding.batchSize,
    });
  }

  /**
   * Compute embeddings for a list of texts.
   * Returns one embedding vector per input text (same order).
   */
  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const results: number[][] = [];

    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize).map(text => text.slice(0, EmbeddingService.MAX_CHARS_PER_TEXT));
      const vectors = await this.callEmbeddingsApi(batch);
      results.push(...vectors);
    }

    return results;
  }

  private async callEmbeddingsApi(texts: string[]): Promise<number[][]> {
    // Distributed (D7 axis A) routes through the brain-zone embedder.
    if (this.embedderUrl) return this.callEmbedderApi(texts);

    const url = `${this.baseUrl}/embeddings`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    // INTENTIONAL EGRESS: this feature sends repository text to the operator-selected endpoint.
    // codeql[js/file-access-to-http]
    const response = await withRelaxedTls(() => fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: texts, model: this.model }),
      // Never follow a redirect: a cross-origin hop keeps custom headers, and a 307/308
      // replays this body — the repository text being embedded. Following one would send
      // both to a host the endpoint's own response chose, defeating the loopback-only rule
      // repo-config-trust applies to `embedding.baseUrl`.
      redirect: 'error',
    }), this.relaxTls || isInsecureTlsAllowed()).catch(error => {
      throw embeddingTransportError(error);
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const message = `Embedding API error ${response.status} from ${url}: ${body.slice(0, 200)}`;
      if (lengthRefusal(response.status, body)) throw new EmbeddingInputTooLong(message);
      throw new EmbeddingResponseError(message);
    }

    const json = (await readEmbeddingResponse(response)) as {
      data?: Array<{ embedding?: unknown; index: number } | null>;
    } | null;

    if (!Array.isArray(json?.data)) {
      throw new EmbeddingResponseError('Unexpected embedding response format: missing "data" array');
    }

    // Sort by index when present. Compatible providers may omit it and return input order.
    const sorted = [...json.data].sort((a, b) => (a?.index ?? NaN) - (b?.index ?? NaN));
    return checkedEmbeddingVectors(sorted.map(row => row?.embedding), texts.length);
  }

  /**
   * Distributed embed (D7 axis A): the brain-zone embedder computes vectors (PDLC contract
   * `POST {embedderUrl}/embed {chunks, model?} → {vectors, dimension}`). The analyst (factory) never
   * touches the model provider — only the embedder (brain) does. fail-loud: non-2xx / vector count mismatch.
   */
  private async callEmbedderApi(texts: string[]): Promise<number[][]> {
    const url = `${this.embedderUrl}/embed`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.embedderToken) headers['Authorization'] = `Bearer ${this.embedderToken}`;

    const response = await withRelaxedTls(() => fetch(url, {
      method: 'POST',
      headers,
      redirect: 'error',
      // model optional — the embedder carries its own EMBED_MODEL; pass through only if configured.
      body: JSON.stringify(this.model ? { chunks: texts, model: this.model } : { chunks: texts }),
    }), this.relaxTls || isInsecureTlsAllowed()).catch(error => {
      throw embeddingTransportError(error);
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const message = `Embedder error ${response.status} from ${url}: ${body.slice(0, 200)}`;
      if (lengthRefusal(response.status, body, true)) throw new EmbeddingInputTooLong(message);
      throw new EmbeddingResponseError(message);
    }

    const json = (await readEmbeddingResponse(response)) as { vectors?: unknown[] } | null;
    if (!Array.isArray(json?.vectors)) {
      throw new EmbeddingResponseError(`Unexpected embedder response: missing "vectors" array (from ${url})`);
    }
    return checkedEmbeddingVectors(json.vectors, texts.length);
  }
}
