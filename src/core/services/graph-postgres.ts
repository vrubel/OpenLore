// PDLC-4066. Only the OpenLore connection owns these tables. No search_path
// lookup or interpolation of paths into SQL. All graph writes use one transaction.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

type Row = { version: string; part: string; records: string };
type Client = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number }>;
  release(discard?: boolean): void;
};
type Tables = Record<string, unknown[]>;
export type Query = {
  key: string;
  op: 'version' | 'read' | 'write' | 'copy';
  expected?: string;
  tables?: Tables;
  target?: string;
};

async function version(db: Client, key: string) {
  return (await db.query('SELECT version FROM maestro_openlore.graph_heads WHERE workspace=$1', [key])).rows[0]?.version;
}

async function replace(db: Client, q: Query) {
  const next = randomUUID();
  const result = q.expected
    ? await db.query('UPDATE maestro_openlore.graph_heads SET version=$3 WHERE workspace=$1 AND version=$2', [q.key, q.expected, next])
    : await db.query('INSERT INTO maestro_openlore.graph_heads(workspace,version) VALUES ($1,$2) ON CONFLICT DO NOTHING', [q.key,next]);
  if (!result.rowCount) throw new Conflict();
  await db.query('DELETE FROM maestro_openlore.graph_parts WHERE workspace=$1', [q.key]);
  // Bound each batch independently of the size of the repository. JSON text,
  // not jsonb: source strings can legitimately contain a NUL escape.
  for (const [part, rows] of Object.entries(q.tables!)) {
    let batch: string[] = [], size = 0, seq = 0;
    const flush = async () => {
      if (!batch.length) return;
      await db.query('INSERT INTO maestro_openlore.graph_parts(workspace,part,seq,records) VALUES ($1,$2,$3,$4)',
        [q.key, part, seq++, '[' + batch.join(',') + ']']);
      batch = []; size = 0;
    };
    for (const row of rows) {
      const encoded = JSON.stringify(row);
      batch.push(encoded);
      size += encoded.length;
      if (size >= 256 * 1024) await flush();
    }
    await flush();
  }
  return next;
}

export class Conflict extends Error {}

async function execute(db: Client, q: Query) {
  if (q.op === 'version') return version(db, q.key);
  if (q.op === 'write') return replace(db, q);
  if (q.op === 'copy') {
    const row = await db.query('SELECT version FROM maestro_openlore.graph_heads WHERE workspace=$1 FOR SHARE', [q.key]);
    if (row.rows[0]?.version !== q.expected || !q.expected) throw new Conflict();
    const result = await db.query('INSERT INTO maestro_openlore.graph_heads(workspace,version) VALUES ($1,$2) ON CONFLICT DO NOTHING', [q.target, q.expected]);
    if (result.rowCount) {
      await db.query('INSERT INTO maestro_openlore.graph_parts(workspace,part,seq,records) SELECT $2,part,seq,records FROM maestro_openlore.graph_parts WHERE workspace=$1', [q.key,q.target]);
    } else if (await version(db, q.target!) !== q.expected) throw new Conflict();
    return q.expected;
  }
  // One statement sees exactly one committed generation, including an empty graph.
  const { rows } = await db.query(
    'SELECT version,part,records FROM maestro_openlore.graph_heads LEFT JOIN maestro_openlore.graph_parts USING (workspace) WHERE workspace=$1 ORDER BY part,seq', [q.key]);
  if (!rows.length) return undefined;
  const tables: Tables = Object.create(null);
  for (const {part,records} of rows) {
    if (part != null) {
      const group = tables[part] ??= [];
      for (const row of JSON.parse(records)) group.push(row);
    }
  }
  return { version: rows[0].version, tables };
}

export function postgresGraphs(url: string) {
  const { Pool } = createRequire(import.meta.url)('pg');
  const pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 5000,
    statement_timeout: 30000, idleTimeoutMillis: 10000 });
  pool.on('error', () => { /* The next request reconnects. */ });

  async function run(q: Query) {
    const db: Client = await pool.connect();
    let broken = false;
    try {
      if (q.op === 'version' || q.op === 'read') return await execute(db, q);
      await db.query('BEGIN');
      const result = await execute(db, q);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try { await db.query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally { db.release(broken); }
  }
  return { run, close: () => pool.end() };
}
