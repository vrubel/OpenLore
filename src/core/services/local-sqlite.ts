import { createRequire } from 'node:module';
import { SNAPSHOT_GRAPH } from '../../constants.js';

// A static import links the builtin even when the only graph is in PostgreSQL.
// Keep the synchronous SQLite API for local stores, including read-only opens.
export function localSqlite(): typeof import('node:sqlite') {
  if (SNAPSHOT_GRAPH) throw new Error('Local SQLite graph access is unavailable in distributed mode');
  return createRequire(import.meta.url)('node:sqlite');
}
