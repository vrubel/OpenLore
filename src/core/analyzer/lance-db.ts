import type { Connection } from '@lancedb/lancedb';
import { assertDatabaseConfined } from '../../utils/path-confinement.js';
import { quietNativeLoggingOnce } from './lance-logging.js';

/**
 * Open the LanceDB index at `dbPath`. This is the only place that connects to LanceDB.
 *
 * LanceDB writes with its own native code, so the confined primitives cannot guard each file. It
 * follows a linked folder anywhere inside its database, so a repository that commits
 * `.openlore/analysis/vector-index/functions.lance/data -> /somewhere` would receive the new
 * fragments there. Every index folder is therefore checked before the native layer sees it: the
 * folder stays inside its state root and holds no link at any depth. LanceDB never creates one.
 */
export function connectIndexDb(dbPath: string, mode: 'read'): Promise<Pick<Connection, 'openTable'>>;
export function connectIndexDb(dbPath: string, mode?: 'write'): Promise<Connection>;
export async function connectIndexDb(dbPath: string, mode: 'read' | 'write' = 'write'): Promise<Connection> {
  if (mode === 'write' && process.env.OPENLORE_PINNED_INDEX === '1') {
    throw new Error('A pinned index reader cannot modify LanceDB.');
  }
  quietNativeLoggingOnce();
  const { connect } = await import('@lancedb/lancedb');
  assertDatabaseConfined(dbPath, mode);
  return connect(dbPath);
}
