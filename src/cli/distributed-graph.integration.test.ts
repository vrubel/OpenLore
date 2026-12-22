import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT_UNSUPPORTED_NODE } from './node-version-guard.js';

const cli = resolve(import.meta.dirname, '../../dist/cli/index.js');

// Run in a fresh process to exercise ESM linking before the CLI guard runs.
// No database connection is needed to initialise a project or inspect Node.
describe('CLI with SQLite disabled', () => {
  function run(cwd: string, mode: 'local' | 'distributed', ...args: string[]) {
    return spawnSync(process.execPath, ['--no-experimental-sqlite', cli, ...args], {
      cwd, encoding: 'utf8', timeout: 30_000,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd,
        PDLC_TRANSPORT: mode, OPENLORE_NO_AUTO_HEAP: '1', OPENLORE_TELEMETRY: '0',
      },
    });
  }

  it('initialises in distributed mode and reports Node as usable without SQLite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openlore-pg-cli-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"pg-test","version":"1.0.0"}');
      const init = run(dir, 'distributed', 'init');
      expect(init.status, init.stderr).toBe(0);
      expect(existsSync(join(dir, '.openlore/config.json'))).toBe(true);
      const doctor = run(dir, 'distributed', 'doctor', '--json');
      expect(JSON.parse(doctor.stdout), doctor.stderr).toContainEqual(
        expect.objectContaining({ name: 'Node.js version', status: 'ok' }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the local capability check and exits before writing any files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openlore-local-cli-'));
    try {
      const init = run(dir, 'local', 'init');
      expect(init.status, init.stderr).toBe(EXIT_UNSUPPORTED_NODE);
      expect(init.stderr).toContain('node:sqlite');
      expect(existsSync(join(dir, '.openlore'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
