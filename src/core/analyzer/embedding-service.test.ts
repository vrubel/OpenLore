import { describe, it, expect, vi, afterEach } from 'vitest';
import { EmbeddingResponseError, EmbeddingService } from './embedding-service.js';
import type { OpenLoreConfig } from '../../types/index.js';

// ============================================================================
// HELPERS
// ============================================================================

function makeEmbedResponse(texts: string[], dim = 8): object {
  return {
    data: texts.map((_, i) => ({
      index: i,
      embedding: Array.from({ length: dim }, (_, j) => (i + j) * 0.1),
    })),
  };
}

function mockFetch(response: object, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => response,
      text: async () => JSON.stringify(response),
    })
  );
}

// ============================================================================
// TESTS
// ============================================================================

describe('EmbeddingService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe('embedding index parts', () => {
    function serve(maxTokens: number) {
      const sent: string[][] = [];
      let tokenCalls = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        const data = JSON.parse(String(init.body));
        if (url.endsWith('/tokenize')) {
          tokenCalls++;
          expect(data.add_special).toBe(true);
          return Response.json({ tokens: Array.from(data.content + '□□') });
        }
        const texts: string[] = data.input;
        sent.push(texts);
        if (texts.some(text => text === 'unavailable')) {
          return Response.json({ error: { code: 'model_not_ready' } }, { status: 503 });
        }
        if (texts.some(text => Array.from(text).length + 2 > maxTokens)) {
          return Response.json({ error: { type: 'exceed_context_size_error' } }, { status: 400 });
        }
        return Response.json(makeEmbedResponse(texts));
      }));
      return { sent, tokenCalls: () => tokenCalls };
    }

    it.each([9, 12])('counts special tokens and changes parts with limit %i', async (maxTokens) => {
      const { sent, tokenCalls } = serve(maxTokens);
      const svc = new EmbeddingService({
        baseUrl: 'http://localhost:11434/v1', model: 'test-model',
        maxInputTokens: maxTokens, tokenizerUrl: 'http://localhost:11434/tokenize',
      });
      const texts = ['корот', 'ю'.repeat(maxTokens - 2), '🙂'.repeat(maxTokens - 1), 'начало' + 'р'.repeat(25100) + 'конец'];
      const result = await svc.embedIndexTexts(texts);
      expect(tokenCalls()).toBeGreaterThan(0);
      expect(result.map(parts => parts.length).slice(0, 3)).toEqual([1, 1, 2]);
      result.forEach((parts, input) => {
        expect(parts.map(part => texts[input].slice(part.start, part.end)).join('')).toBe(texts[input]);
        let start = 0;
        for (const part of parts) {
          expect(part.start).toBe(start);
          expect(Array.from(texts[input].slice(part.start, part.end)).length + 2).toBeLessThanOrEqual(maxTokens);
          start = part.end;
        }
      });
      expect(sent.flat().some(text => text.endsWith('конец'))).toBe(true);
    });

    it('isolates a rejected record without discarding either adjacent short one', async () => {
      const { sent } = serve(7);
      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'test-model' });
      const texts = ['лево', 'большой текст с концом', 'право'];
      const result = await svc.embedIndexTexts(texts);
      expect(sent[0]).toEqual(texts);
      expect(result.map(parts => parts.length).slice(0, 1)).toEqual([1]);
      expect(result[1].length).toBeGreaterThan(1);
      expect(result[2]).toHaveLength(1);
      expect(result[1].map(part => texts[1].slice(part.start, part.end)).join('')).toBe(texts[1]);
    });

    it.each([false, true])('classifies invalid HTTP 200 as a provider refusal (internal = %s)', async internal => {
      const valid = internal ? { vectors: [[1, 1], [1, 2]] } : makeEmbedResponse(['left', 'right']);
      const failures = [
        new Response('model gateway returned invalid JSON'),
        Response.json({ unexpected: [] }),
        Response.json(internal ? { vectors: [] } : { data: [] }),
        Response.json(internal ? { vectors: [[1, 1], []] } : { data: [{ index: 0, embedding: [1, 1] }, null] }),
      ];
      const svc = new EmbeddingService({
        baseUrl: 'http://localhost/v1', model: 'test-model', ...(internal && { embedderUrl: 'http://brain' }),
      });
      for (const failure of failures) {
        const send = vi.fn(async (url: string) => url.endsWith('/token-count')
          ? new Response(null, { status: 404 }) : failure);
        vi.stubGlobal('fetch', send);
        await expect(svc.embedIndexTexts(['left', 'right'])).rejects.toBeInstanceOf(EmbeddingResponseError);
        expect(send.mock.calls.filter(([url]) => !url.endsWith('/token-count'))).toHaveLength(1);
      }
      vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/token-count')
        ? new Response(null, { status: 404 }) : Response.json(valid)));
      expect((await svc.embedIndexTexts(['left', 'right'])).map(parts => parts.length)).toEqual([1, 1]);
    });

    it.each([false, true])('recovers a rejected batch and preserves both neighbors (internal = %s)', async (internal) => {
      const sent: string[][] = [];
      const limit = 8_000;
      const texts = ['лево', '🙂' + 'я'.repeat(25_100) + ' с концом', 'право'];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith('/token-count')) return new Response('', { status: 502 });
        const body = JSON.parse(String(init.body));
        const batch: string[] = internal ? body.chunks : body.input;
        sent.push(batch);
        if (batch.length > 2) return new Response(null, { status: 413 });
        if (batch.some(text => Array.from(text).length > limit)) {
          return internal
            ? Response.json({ code: 'embedding_input_too_long' }, { status: 502 })
            : Response.json({ error: { type: 'invalid_request_error', code: null,
                message: "This model's maximum context length is 8000 tokens. However, you requested 25110 tokens." } }, { status: 400 });
        }
        return Response.json(internal ? { vectors: batch.map(text => [text.length]) } : makeEmbedResponse(batch));
      }));
      const svc = new EmbeddingService({
        baseUrl: 'http://localhost/v1', model: 'test-model',
        ...(internal && { embedderUrl: 'http://brain' }),
      });
      const result = await svc.embedIndexTexts(texts);
      expect(sent[0]).toEqual(texts);
      expect(sent.length).toBeLessThan(20);
      expect(result[0]).toHaveLength(1);
      expect(result[1].length).toBeGreaterThan(1);
      expect(result[2]).toHaveLength(1);
      result.forEach((parts, index) => {
        let offset = 0;
        for (const part of parts) {
          expect(part.start).toBe(offset);
          expect(part.end).toBeGreaterThan(offset);
          offset = part.end;
        }
        expect(offset).toBe(texts[index].length);
      });
      expect(sent.flat().some(text => text.endsWith('концом') && Array.from(text).length <= limit)).toBe(true);
    });

    it.each([
      [500, 'input (562 tokens) is too large to process. increase the physical batch size (current batch size: 512)', false],
      [400, 'the input length exceeds the context length', false],
      [400, "Invalid 'input[0]': maximum input length is 8192 tokens.", false],
      [400, "Invalid 'input': maximum request size is 300000 tokens per request.", true],
    ])('adapts to a provider length diagnostic without a code (%i %s)', async (status, message, batchLimit) => {
      const limit = batchLimit ? 300_000 : 8_192;
      const long = 'я'.repeat(batchLimit ? 160_000 : 28_844) + 'distinctive tail';
      const inputs = batchLimit ? [long, long + ' second'] : ['left', long, 'right'];
      const send = vi.fn(async (_url: string, init: RequestInit) => {
        const { input } = JSON.parse(String(init.body)) as { input: string[] };
        const exceeds = batchLimit
          ? input.reduce((size, text) => size + text.length, 0) > limit
          : input.some(text => text.length > limit);
        return exceeds
          ? Response.json({ error: { message, code: null } }, { status })
          : Response.json(makeEmbedResponse(input));
      });
      vi.stubGlobal('fetch', send);
      const svc = new EmbeddingService({ baseUrl: 'http://localhost/v1', model: 'test-model' });
      const result = await svc.embedIndexTexts(inputs);
      expect(result.map(parts => parts.length)).toEqual(batchLimit ? [1, 1] : [1, 4, 1]);
      expect(result.map((parts, i) => parts.map(part => inputs[i].slice(part.start, part.end)).join(''))).toEqual(inputs);
      expect(send.mock.calls.length).toBeLessThan(20);
    });

    it.each([
      'Model server temporarily unavailable',
      "Engine is warming up while processing the input 'input is too long'.",
    ])('does not split an ordinary provider 500 (%s)', async (message) => {
      const send = vi.fn(async () => Response.json({
        error: { message, input: 'maximum context length is 8192 tokens' },
      }, { status: 500 }));
      vi.stubGlobal('fetch', send);
      const svc = new EmbeddingService({ baseUrl: 'http://localhost/v1', model: 'test-model' });
      await expect(svc.embedIndexTexts(['one', 'two'])).rejects.toThrow('500');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('uses the internal brain-side tokenizer without sending source to a direct provider', async () => {
      const requests: Array<{ url: string; chunks: string[] }> = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer fixture');
        const { chunks }: { chunks: string[] } = JSON.parse(String(init.body));
        requests.push({ url, chunks });
        const tokenCounts = chunks.map(text => Array.from(text).length + 2);
        if (url.endsWith('/token-count')) return Response.json({ maxInputTokens: 7, tokenCounts });
        expect(tokenCounts.every(count => count <= 7)).toBe(true);
        return Response.json({ vectors: chunks.map(text => [text.length]) });
      }));
      const svc = new EmbeddingService({
        baseUrl: 'http://unused', model: 'test-model', embedderUrl: 'http://brain', embedderToken: 'fixture',
      });
      const texts = ['абвгде', 'кор'];
      expect((await svc.embedIndexTexts(texts)).map(parts => parts.length)).toEqual([2, 1]);
      expect(requests[0]).toEqual({ url: 'http://brain/embed/token-count', chunks: [] });
      expect(requests.every(request => request.url.startsWith('http://brain/embed'))).toBe(true);
    });

    it('preserves short neighbors when one input cannot be embedded even as a single code point', async () => {
      serve(4);
      const svc = new EmbeddingService({
        baseUrl: 'http://localhost:11434/v1', model: 'test-model',
      });
      const fetchTokens = fetch;
      vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
        const { input } = JSON.parse(String(init.body));
        if (input.includes('🙂')) {
          return Promise.resolve(Response.json({ error: { type: 'exceed_context_size_error' } }, { status: 400 }));
        }
        return fetchTokens(url, init);
      }));
      const result = await svc.embedIndexTexts(['да', '🙂', 'мы']);
      expect(result.map(parts => parts.length)).toEqual([1, 0, 1]);
    });

    it('does not split a batch rejected for an unavailable model', async () => {
      const { sent } = serve(30);
      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'test-model' });
      await expect(svc.embedIndexTexts(['ok', 'unavailable'])).rejects.toThrow('503');
      expect(sent).toEqual([['ok', 'unavailable']]);
    });
  });

  describe('constructor + embed', () => {
    it('returns one vector per input text', async () => {
      mockFetch(makeEmbedResponse(['hello', 'world']));

      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'test-model' });
      const result = await svc.embed(['hello', 'world']);

      expect(result).toHaveLength(2);
      expect(result[0]).toHaveLength(8);
      expect(result[1]).toHaveLength(8);
    });

    it('returns empty array for empty input', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'test-model' });
      const result = await svc.embed([]);
      expect(result).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends Authorization header when apiKey is set', async () => {
      mockFetch(makeEmbedResponse(['text']));

      const svc = new EmbeddingService({
        baseUrl: 'http://localhost:11434/v1',
        model: 'test-model',
        apiKey: 'sk-test',
      });
      await svc.embed(['text']);

      const callArgs = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      const init = callArgs[1] as RequestInit;
      expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer sk-test');
    });

    it('does NOT send Authorization header when apiKey is absent', async () => {
      mockFetch(makeEmbedResponse(['text']));

      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'test-model' });
      await svc.embed(['text']);

      const callArgs = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      const init = callArgs[1] as RequestInit;
      expect((init.headers as Record<string, string>)['Authorization']).toBeUndefined();
    });

    it('batches texts according to batchSize', async () => {
      // Three texts, batchSize=2 → 2 calls
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => makeEmbedResponse(['a', 'b']),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => makeEmbedResponse(['c']),
        });
      vi.stubGlobal('fetch', fetchMock);

      const svc = new EmbeddingService({
        baseUrl: 'http://localhost:11434/v1',
        model: 'test-model',
        batchSize: 2,
      });
      const result = await svc.embed(['a', 'b', 'c']);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result).toHaveLength(3);
    });

    it('uses default batchSize of 64 when not specified', async () => {
      // Create 100 texts to test default batching
      const texts = Array.from({ length: 100 }, (_, i) => `text${i}`);
      const fetchMock = vi.fn()
        .mockResolvedValue({
          ok: true,
          json: async () => makeEmbedResponse(texts.slice(0, 64)), // First batch
        });
      vi.stubGlobal('fetch', fetchMock);

      const svc = new EmbeddingService({
        baseUrl: 'http://localhost:11434/v1',
        model: 'test-model',
        // No batchSize specified
      });
      await svc.embed(texts.slice(0, 64)); // Only first batch

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('throws on non-ok HTTP response', async () => {
      mockFetch({ error: 'model not found' }, 404);

      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'bad-model' });
      await expect(svc.embed(['text'])).rejects.toThrow('404');
    });

    it('throws when response has no data array', async () => {
      mockFetch({ result: [] });

      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'test-model' });
      await expect(svc.embed(['text'])).rejects.toThrow('missing "data" array');
    });

    it('sorts embeddings by index to preserve order', async () => {
      // Return data in reversed order
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            data: [
              { index: 1, embedding: [0.9, 0.9] },
              { index: 0, embedding: [0.1, 0.1] },
            ],
          }),
        })
      );

      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1', model: 'test-model' });
      const result = await svc.embed(['first', 'second']);

      expect(result[0]).toEqual([0.1, 0.1]);
      expect(result[1]).toEqual([0.9, 0.9]);
    });

    it('strips trailing slash from baseUrl', async () => {
      mockFetch(makeEmbedResponse(['text']));

      const svc = new EmbeddingService({ baseUrl: 'http://localhost:11434/v1/', model: 'test-model' });
      await svc.embed(['text']);

      const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(url).toBe('http://localhost:11434/v1/embeddings');
    });
  });

  describe('fromEnv', () => {
    it('creates service from env vars', () => {
      vi.stubEnv('EMBED_BASE_URL', 'http://localhost:11434/v1');
      vi.stubEnv('EMBED_MODEL', 'nomic-embed-text');
      vi.stubEnv('EMBED_API_KEY', 'my-key');

      const svc = EmbeddingService.fromEnv();
      expect(svc).toBeInstanceOf(EmbeddingService);
    });

    it('throws if EMBED_BASE_URL is missing', () => {
      vi.stubEnv('EMBED_BASE_URL', '');
      vi.stubEnv('EMBED_MODEL', 'nomic-embed-text');

      expect(() => EmbeddingService.fromEnv()).toThrow('EMBED_BASE_URL');
    });

    it('throws if EMBED_MODEL is missing', () => {
      vi.stubEnv('EMBED_BASE_URL', 'http://localhost:11434/v1');
      vi.stubEnv('EMBED_MODEL', '');

      expect(() => EmbeddingService.fromEnv()).toThrow('EMBED_MODEL');
    });
  });

  describe('fromConfig', () => {
    const baseConfig: OpenLoreConfig = {
      version: '1.0.0',
      projectType: 'nodejs',
      openspecPath: './openspec',
      analysis: { maxFiles: 500, includePatterns: [], excludePatterns: [] },
      generation: { domains: 'auto' },
      createdAt: '2026-01-01T00:00:00Z',
      lastRun: null,
    };

    it('returns service when embedding config is present', () => {
      const cfg = {
        ...baseConfig,
        embedding: { baseUrl: 'http://localhost:11434/v1', model: 'nomic-embed-text' },
      };
      const svc = EmbeddingService.fromConfig(cfg);
      expect(svc).toBeInstanceOf(EmbeddingService);
    });

    it('returns null when embedding config is absent', () => {
      const svc = EmbeddingService.fromConfig(baseConfig);
      expect(svc).toBeNull();
    });

    it('returns null when baseUrl is missing', () => {
      const cfg = { ...baseConfig, embedding: { baseUrl: '', model: 'nomic-embed-text' } };
      const svc = EmbeddingService.fromConfig(cfg);
      expect(svc).toBeNull();
    });

    it('returns null when model is missing', () => {
      const cfg = { ...baseConfig, embedding: { baseUrl: 'http://localhost:11434/v1', model: '' } };
      const svc = EmbeddingService.fromConfig(cfg);
      expect(svc).toBeNull();
    });
  });

  // D7 ось A (PDLC §12): при EMBEDDER_URL embed маршрутизируется через brain-зонный ЭМБЕДДЕР
  // (POST {embedderUrl}/embed {chunks}→{vectors}) вместо прямого {baseUrl}/embeddings. Аналитик (фабрика)
  // к модели не ходит. Обратносовместимо: без embedderUrl — прямой провайдер как раньше.
  describe('D7 axis A — embedder indirection', () => {
    it('routes embed via {embedderUrl}/embed (not /embeddings) and returns json.vectors', async () => {
      mockFetch({ model: 'embedder', dimension: 3, vectors: [[1, 1, 1], [1, 1, 1]], usage: { total_tokens: 1 } });
      const svc = new EmbeddingService({ baseUrl: 'http://provider/v1', model: 'm', embedderUrl: 'http://embedder:7991' });
      const vecs = await svc.embed(['a', 'b']);
      expect(vecs).toEqual([[1, 1, 1], [1, 1, 1]]);
      const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe('http://embedder:7991/embed');
      expect(JSON.parse((init as RequestInit).body as string).chunks).toEqual(['a', 'b']);
    });

    it('sends Bearer embedderToken to the embedder', async () => {
      mockFetch({ vectors: [[1, 1, 1]] });
      const svc = new EmbeddingService({ baseUrl: 'http://p/v1', model: 'm', embedderUrl: 'http://e:7991', embedderToken: 'tok-x' });
      await svc.embed(['a']);
      const init = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
      expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer tok-x');
      expect(init.redirect).toBe('error');
    });

    it('strips trailing slash from embedderUrl', async () => {
      mockFetch({ vectors: [[1, 1, 1]] });
      const svc = new EmbeddingService({ baseUrl: 'http://p/v1', model: 'm', embedderUrl: 'http://e:7991/' });
      await svc.embed(['a']);
      expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('http://e:7991/embed');
    });

    it('fromEnv: EMBEDDER_URL selects the embedder branch', async () => {
      vi.stubEnv('EMBEDDER_URL', 'http://e:7991');
      vi.stubEnv('EMBEDDER_TOKEN', 'tok-env');
      mockFetch({ vectors: [[1, 1, 1]] });
      const svc = EmbeddingService.fromEnv();
      await svc.embed(['x']);
      const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe('http://e:7991/embed');
      expect(((init as RequestInit).headers as Record<string, string>)['Authorization']).toBe('Bearer tok-env');
    });

    it('fail-loud: vector count mismatch → throws', async () => {
      mockFetch({ vectors: [[1, 1, 1]] });   // 1 вектор на 2 чанка
      const svc = new EmbeddingService({ baseUrl: 'http://p/v1', model: 'm', embedderUrl: 'http://e:7991' });
      await expect(svc.embed(['a', 'b'])).rejects.toThrow(/mismatch/i);
    });

    it('fail-loud: missing vectors array → throws', async () => {
      mockFetch({ data: [] });
      const svc = new EmbeddingService({ baseUrl: 'http://p/v1', model: 'm', embedderUrl: 'http://e:7991' });
      await expect(svc.embed(['a'])).rejects.toThrow(/vectors/i);
    });

    it('backward-compatible: without embedderUrl uses /embeddings', async () => {
      mockFetch(makeEmbedResponse(['a']));
      const svc = new EmbeddingService({ baseUrl: 'http://p/v1', model: 'm' });
      await svc.embed(['a']);
      expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('http://p/v1/embeddings');
    });
  });
});
