import { workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { withRelaxedTls } from './tls-scope.js';
import { Conflict, postgresGraphs, type Query } from './graph-postgres.js';

const { port, url, token } = workerData as { port: MessagePort; url: string; token?: string };
const database = token ? undefined : postgresGraphs(url);

async function transact(request: Query, relaxTls: boolean) {
  if (database) return database.run(request);
  const response = await withRelaxedTls(() => fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(55000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(request),
  }), relaxTls);
  if (response.status === 409) throw new Conflict();
  if (!response.ok) throw new Error('OpenLore graph service unavailable');
  const data = await response.json() as { value?: unknown };
  return data.value;
}

port.on('message', async ({ request, ready, relaxTls }: { request: Query; ready: Int32Array; relaxTls: boolean }) => {
  try {
    port.postMessage({ value: await transact(request, relaxTls) });
  } catch (error) {
    // Never return connection options, a failed statement or a row with source text.
    port.postMessage({ error: error instanceof Conflict ? 'Graph changed during update; retry reindex'
      : 'OpenLore PostgreSQL: cannot access maestro_openlore graph' });
  } finally {
    Atomics.store(ready, 0, 1);
    Atomics.notify(ready, 0);
  }
});
