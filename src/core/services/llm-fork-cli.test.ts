import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveGenerationProvider } from '../runtime/llm-provider-resolution.js';
import { createLLMService } from './llm-service.js';

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(process.platform === 'win32')('PDLC generation providers with a local CLI', () => {
  for (const name of ['qwen', 'gigacode'] as const) {
    it(name + ' uses isolated stdin without a provider key and redacts failures', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ol-cli-provider-'));
      try {
        const cli = join(dir, name);
        await writeFile(cli, `#!/usr/bin/env node
const input = require('node:fs').readFileSync(0, 'utf8');
if (input === 'fail') { console.error(process.env.OPENAI_API_KEY); process.exit(1); }
console.log(JSON.stringify({args:process.argv.slice(2),input,cwd:process.cwd()}));
`, { mode: 0o700 });
        vi.stubEnv(name.toUpperCase() + '_CLI', cli);
        vi.stubEnv('OPENAI_API_KEY', '');
        const config = resolveGenerationProvider({ generation: { provider: name } });
        expect(config?.provider).toBe(name);
        const service = createLLMService(config!);
        const reply = await service.complete({ systemPrompt: 'instructions', userPrompt: 'task with "quotes"' });
        const result = JSON.parse(reply.content);
        expect(result.args).toEqual(name === 'qwen' ? ['--output-format', 'text'] : []);
        expect(result.input).toBe('instructions\n\n---\n\ntask with "quotes"');
        expect(result.cwd).not.toBe(process.cwd());
        expect(existsSync(result.cwd)).toBe(false);
        vi.stubEnv('OPENAI_API_KEY', 'fake-provider-credential-only-for-this-test');
        const failure = service.complete({ systemPrompt: '', userPrompt: 'fail' });
        await expect(failure).rejects.toThrow(/CLI failed/);
        await expect(failure).rejects.not.toThrow(/fake-provider-credential/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
