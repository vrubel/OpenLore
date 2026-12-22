/**
 * Synchronous, catch-proof termination of a child process and all of its descendants.
 *
 * Used where a process must not leave its own children behind when it closes (the
 * background decision consolidation of the MCP server, PDLC-3414). It is synchronous
 * so it can run from a signal handler or the `exit` event.
 *
 * POSIX: freeze, then kill. The root is stopped with SIGSTOP first, so it cannot start
 * new children while the tree is being read; every descendant found is stopped too, and
 * the table is read again until a pass finds nobody new. Then every frozen pid gets
 * SIGKILL. A descendant that handles or ignores SIGTERM (an agent CLI) is still killed,
 * and a parent killed first cannot orphan a child the walk has not reached yet.
 * Only the root and processes whose parent chain leads to it are signalled. When reading
 * the table throws, every pid frozen so far still gets SIGKILL before the error goes on.
 *
 * Windows: `taskkill /T /F` on the root, which walks the tree by parent pid.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/** A pass that finds nobody new ends the walk; this bounds a tree that keeps forking. */
const MAX_PASSES = 8;

/** pid → its direct children, from one reading of the process table. */
function readChildren(): Map<number, number[]> {
  const children = new Map<number, number[]>();
  const add = (pid: number, ppid: number): void => {
    const list = children.get(ppid);
    if (list) list.push(pid); else children.set(ppid, [pid]);
  };
  if (process.platform === 'linux') {
    // /proc, not `ps`: slim container images ship without procps.
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let stat: string;
      try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }   // exited while reading
      // `pid (comm) state ppid …` — comm may contain spaces and parentheses.
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (Number.isInteger(ppid)) add(Number(name), ppid);
    }
    return children;
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', windowsHide: true });
  for (const line of (r.stdout ?? '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) add(pid, ppid);
  }
  return children;
}

export function killProcessTreeSync(rootPid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(rootPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  const frozen = new Set<number>();
  const freeze = (pid: number): void => {
    try { process.kill(pid, 'SIGSTOP'); frozen.add(pid); } catch { /* already gone */ }
  };
  freeze(rootPid);
  try {
    for (let pass = 0; pass < MAX_PASSES && frozen.size > 0; pass++) {
      const children = readChildren();
      const before = frozen.size;
      const queue = [...frozen];
      while (queue.length) {
        for (const child of children.get(queue.shift()!) ?? []) {
          if (frozen.has(child)) continue;
          freeze(child);
          if (frozen.has(child)) queue.push(child);
        }
      }
      if (frozen.size === before) break;
    }
  } finally {
    // Also when reading the process table throws (EMFILE): nothing frozen stays stopped.
    for (const pid of frozen) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
}
