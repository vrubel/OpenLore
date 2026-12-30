import { logger } from '../../utils/logger.js';

export type EmbeddingPart = { start: number; end: number; vector: number[] };

export interface EmbeddingBudget {
  maxInputTokens: number;
  countTokens: (texts: string[]) => Promise<number[]>;
}

type Span = { input: number; start: number; end: number; depth: number };
const MAX_SPLIT_DEPTH = 24;
const MAX_LENGTH_REFUSALS = 512;

/** Never split the two UTF-16 units of a character. */
function midpoint(text: string, start: number, end: number): number | null {
  let mid = start + Math.floor((end - start) / 2);
  const lead = text.charCodeAt(mid - 1), tail = text.charCodeAt(mid);
  if (lead >= 0xd800 && lead <= 0xdbff && tail >= 0xdc00 && tail <= 0xdfff) mid++;
  if (mid <= start || mid >= end) return null;
  return mid;
}

function divide(text: string, span: Span): [Span, Span] | null {
  const mid = midpoint(text, span.start, span.end);
  if (mid === null || span.depth >= MAX_SPLIT_DEPTH) return null;
  return [
    { ...span, end: mid, depth: span.depth + 1 },
    { ...span, start: mid, depth: span.depth + 1 },
  ];
}

/**
 * Work in rounds so a known tokenizer can count candidate parts in batches.
 * Count the actual substring as sent, including the model's special tokens.
 */
async function sizedSpans(
  texts: string[], initial: Span[], budget: EmbeddingBudget, batchSize: number,
  reject: (input: number) => void,
): Promise<Span[]> {
  const accepted: Span[] = [];
  let pending = initial;
  while (pending.length > 0) {
    const divided: Span[] = [];
    for (let i = 0; i < pending.length; i += batchSize) {
      const spans = pending.slice(i, i + batchSize);
      const counts = await budget.countTokens(spans.map(s => texts[s.input].slice(s.start, s.end)));
      if (counts.length !== spans.length || counts.some(n => !Number.isSafeInteger(n) || n < 0)) {
        throw new Error('Unexpected embedding tokenizer response');
      }
      for (const [index, span] of spans.entries()) {
        if (counts[index] <= budget.maxInputTokens) {
          accepted.push(span);
          continue;
        }
        const parts = divide(texts[span.input], span);
        if (parts) divided.push(...parts);
        else reject(span.input);
      }
    }
    pending = divided;
  }
  return accepted.sort((a, b) => a.input - b.input || a.start - b.start);
}

export async function embedTextParts(
  texts: string[],
  send: (texts: string[]) => Promise<number[][]>,
  { batchSize, sendBatchSize = batchSize, budget, tokenizerRequired, isLengthFailure }: {
    batchSize: number;
    sendBatchSize?: number;
    budget?: EmbeddingBudget;
    tokenizerRequired?: boolean;
    isLengthFailure: (error: unknown) => boolean;
  },
): Promise<EmbeddingPart[][]> {
  const result: EmbeddingPart[][] = texts.map(() => []);
  const rejected = new Set<number>();
  const refusals = new Map<number, number>();
  const reject = (input: number) => {
    if (rejected.has(input)) return;
    rejected.add(input);
    result[input] = [];
    logger.warning(`Embedding input ${input + 1} could not fit the model after splitting. Its text remains available to keyword search.`);
  };
  const initial = texts.map((text, input) => ({ input, start: 0, end: text.length, depth: 0 }));
  let spans = initial;
  if (budget) {
    const tooLong = new Set<number>();
    try {
      spans = await sizedSpans(texts, initial, budget, batchSize, input => tooLong.add(input));
      for (const input of tooLong) reject(input);
    } catch (error) {
      if (tokenizerRequired) throw error;
      // Capabilities can be unavailable while the embedding endpoint is healthy.
      // A confirmed length rejection remains sufficient to isolate the input.
      logger.warning('The embedding tokenizer is unavailable. Using provider length responses.');
    }
  }

  async function resolve(batch: Span[]): Promise<void> {
    batch = batch.filter(span => !rejected.has(span.input));
    if (batch.length === 0) return;
    let vectors: number[][];
    try {
      vectors = await send(batch.map(span => texts[span.input].slice(span.start, span.end)));
    } catch (error) {
      if (!isLengthFailure(error)) throw error;
      if (batch.length > 1) {
        const mid = Math.floor(batch.length / 2);
        await resolve(batch.slice(0, mid));
        await resolve(batch.slice(mid));
        return;
      }
      const [span] = batch;
      const count = (refusals.get(span.input) ?? 0) + 1;
      refusals.set(span.input, count);
      const parts = count <= MAX_LENGTH_REFUSALS && divide(texts[span.input], span);
      if (!parts) {
        reject(span.input);
        return;
      }
      await resolve(parts);
      return;
    }
    if (vectors.length !== batch.length) throw new Error('Embedding count does not match the input batch');
    for (const [index, { input, start, end }] of batch.entries()) {
      result[input].push({ start, end, vector: vectors[index] });
    }
  }
  for (let i = 0; i < spans.length; i += sendBatchSize) await resolve(spans.slice(i, i + sendBatchSize));
  return result;
}
