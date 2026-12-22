// The existing EdgeStore has a synchronous API (including transaction callbacks).
// Run the asynchronous PostgreSQL driver off that thread. No per-query process,
// temporary data file, or driver import on the standalone path.
import { bindGraphKey, legacyGraphKey, savedGraphKey } from './graph-identity.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { childEnvWithoutScopedTlsRelaxation, isInsecureTlsAllowed } from './tls-scope.js';
import type { Query } from './graph-postgres.js';

function connect(url: string, token?: string) {
  const { port1, port2 } = new MessageChannel();
  const entry = import.meta.url.endsWith('.ts') ? '../../../dist/core/services/graph-worker.js' : './graph-worker.js';
  const worker = new Worker(fileURLToPath(new URL(entry, import.meta.url)), {
    env: childEnvWithoutScopedTlsRelaxation(),
    workerData: { port: port2, url, token }, transferList: [port2], execArgv: [],
  });
  worker.on('error', () => { if (connection?.worker === worker) connection = undefined; });
  worker.unref();
  port1.unref();
  return { worker, port: port1, url, token };
}
let connection: ReturnType<typeof connect> | undefined;

export function graphKey(path: string, create = false) {
  const dir = dirname(resolve(path));
  const saved = savedGraphKey(dir);
  if (saved) return saved;
  const old = legacyGraphKey(dir);
  if (request<string | undefined>({ key: old, op: 'version' })) return create ? bindGraphKey(dir, old) : old;
  return create ? bindGraphKey(dir) : savedGraphKey(dir) ?? old;
}

function request<T>(query: Query): T {
  const token = process.env.OPENLORE_GRAPH_TOKEN;
  const url = token ? process.env.OPENLORE_GRAPH_URL : process.env.OPENLORE_PG_URL;
  if (!url) throw new Error('OpenLore PostgreSQL: OPENLORE_PG_URL is required in distributed mode');
  if (connection?.url !== url || connection.token !== token) {
    if (connection) void connection.worker.terminate();
    connection = connect(url, token);
  }
  const ready = new Int32Array(new SharedArrayBuffer(4));
  const { port, worker } = connection;
  port.postMessage({ request: query, ready, relaxTls: isInsecureTlsAllowed() });
  if (Atomics.wait(ready, 0, 0, 60000) === 'timed-out') {
    connection = undefined;
    port.close();
    void worker.terminate();
    throw new Error('OpenLore PostgreSQL: graph operation timed out');
  }
  const answer = receiveMessageOnPort(port)?.message as { value?: T; error?: string } | undefined;
  if (!answer || answer.error) throw new Error(answer?.error ?? 'Missing graph response from PostgreSQL');
  return answer.value as T;
}

export function generation(path: string) {
  return request<string | undefined>({ key: graphKey(path), op: 'version' });
}
export function readSnapshot(path: string, accept: (key: string, row: unknown) => void) {
  const snapshot = request<{ version: string; tables: Record<string, unknown[]> }>({ key: graphKey(path), op: 'read' });
  if (!snapshot) throw new Error('Missing PostgreSQL graph');
  for (const [part, rows] of Object.entries(snapshot.tables)) {
    for (const row of rows) accept(part, row);
  }
  return snapshot.version;
}
export function publishSnapshot(path: string, expected: string | undefined, tables: Record<string, unknown[]>) {
  return request<string>({ key: graphKey(path, true), op: 'write', expected, tables });
}
