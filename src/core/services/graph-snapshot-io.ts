/**
 * An analysis artifact, not a second application database. The workspace owner
 * publishes a complete graph by rename. One record per line: the entire graph
 * never has to fit in one V8 string. A reader opens one generation, even if a
 * later analysis replaces the file during the read.
 */
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

const format = 'openlore-graph-v1';

function stamp(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
}

export function generation(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('Expected a regular graph snapshot');
  return stamp(stat);
}

export function readSnapshot(path: string, accept: (key: string, value: unknown) => void): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error('Expected a regular graph snapshot');
    const decoder = new StringDecoder('utf8');
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(128 * 1024);
    let tail = '', header = false, complete = false;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      const lines = (tail + decoder.write(buf.subarray(0, n))).split('\n');
      tail = lines.pop()!;
      for (const line of lines) {
        if (complete) throw new Error('Unexpected data after graph footer');
        if (!header) {
          if (line !== format) throw new Error('Unsupported graph version; run openlore analyze --force');
          header = true;
        } else if (line.startsWith('sha256:')) {
          if (line !== 'sha256:' + hash.digest('hex')) throw new Error('Damaged graph snapshot');
          complete = true;
        } else {
          hash.update(line + '\n');
          const row = JSON.parse(line);
          if (!Array.isArray(row) || row.length !== 2) throw new Error('Invalid graph record');
          accept(row[0], row[1]);
        }
      }
    }
    if (!complete || tail || decoder.end()) throw new Error('Incomplete graph snapshot');
    return stamp(stat);
  } finally { closeSync(fd); }
}

export function publishSnapshot(path: string, previous: string | undefined, tables: Record<string, unknown[]>): string {
  const tmp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(tmp, 'wx', 0o600);
  let published = false;
  try {
    let next: string;
    try {
      const hash = createHash('sha256');
      let chunk = format + '\n';
      for (const [table, records] of Object.entries(tables)) {
        for (const record of records) {
          const line = JSON.stringify([table, record]) + '\n';
          hash.update(line);
          chunk += line;
          if (chunk.length >= 128 * 1024) {
            writeFileSync(fd, chunk);
            chunk = '';
          }
        }
      }
      writeFileSync(fd, chunk + 'sha256:' + hash.digest('hex') + '\n');
      fsyncSync(fd);
      next = stamp(fstatSync(fd, { bigint: true }));
    } finally { closeSync(fd); }
    // The workspace lease serializes writers. Never overwrite an unexpected
    // generation if a second process replaced it during this transaction.
    if (generation(path) !== previous) throw new Error('Graph changed during update; retry reindex');
    renameSync(tmp, path);
    published = true;
    return next;
  } finally {
    if (!published) unlinkSync(tmp);
  }
}
