// The no-window proof's eyes, and a guard on what they cost WindowServer.
//
// On macOS 27.2.1 every process that connects to WindowServer leaves one Mach
// port behind in it, released only when WindowServer restarts, and the kernel
// kills WindowServer when its port table fills (about 305,000 ports), which
// logs the user out. The bench once ran scripts/qa/winid.swift as a new
// process at every 100 ms poll: 279,612 connections over three days of runs,
// and on 2026-11-29 WindowServer was killed and the session with it. Measured
// on this machine: 20 one-shot winid processes added 23 ports, one
// `winid --serve` answering 2,000 queries added 1, and 31 `top` samples none.
//
// So a run starts ONE `winid --serve` and asks it everything over its pipes
// (startWindowWatch), and checks WindowServer's port count before it starts
// and after every process it runs (watchWindowServer): it refuses to start or
// go on above PORT_CEILING, and stops when the count grows past what its own
// processes explain, so a regression to a process per poll ends a run within
// minutes instead of a session within hours.
import { spawn, spawnSync } from 'node:child_process';

/** Far below the kernel's limit (about 305,000): past it, log out or restart to reset the count. */
export const PORT_CEILING = 150000;
/** Growth a run may show beyond what it explains: other programs connect too. */
export const PORT_SLACK = 2000;
/** What one app process may add: its own connection, with room for WebKit's. */
export const PORTS_PER_APP_PROCESS = 10;

/** WindowServer's pid and Mach port count, from top (which itself connects to no window server); null when unreadable. */
export function windowServerPorts() {
  const pid = Number(spawnSync('pgrep', ['-x', 'WindowServer'], { encoding: 'utf8' }).stdout.trim().split('\n')[0]);
  if (!(pid > 0)) return null;
  const r = spawnSync('top', ['-l', '1', '-pid', String(pid), '-stats', 'ports'], { encoding: 'utf8' });
  const ports = parseInt(r.stdout.trim().split('\n').at(-1), 10);
  return Number.isFinite(ports) ? { pid, ports } : null;
}

/**
 * The guard for one run. check(appProcesses) throws when WindowServer holds
 * more than PORT_CEILING ports, or when it grew past PORT_SLACK plus
 * PORTS_PER_APP_PROCESS for each app process the run has started; a
 * WindowServer that restarted (another pid) starts the count again.
 */
export function watchWindowServer(read = windowServerPorts) {
  let start = read();
  if (!start) throw new Error('cannot read WindowServer\'s port count (top): the bench will not run unguarded');
  const samples = [{ at: new Date().toISOString(), ...start, appProcesses: 0 }];
  const check = (appProcesses) => {
    const now = read();
    if (!now) throw new Error('cannot read WindowServer\'s port count (top)');
    if (now.pid !== start.pid) start = { ...now, appProcessesAtStart: appProcesses };
    samples.push({ at: new Date().toISOString(), ...now, appProcesses });
    if (now.ports > PORT_CEILING) {
      throw new Error('WindowServer holds ' + now.ports + ' Mach ports (ceiling ' + PORT_CEILING + '; the kernel kills it near 305,000): log out or restart before benching');
    }
    const allowed = PORT_SLACK + PORTS_PER_APP_PROCESS * (appProcesses - (start.appProcessesAtStart ?? 0));
    if (now.ports - start.ports > allowed) {
      throw new Error('WindowServer gained ' + (now.ports - start.ports) + ' Mach ports during this run (allowed ' + allowed + '): something connects to it once per poll');
    }
    return now;
  };
  check(0);
  return { check, samples };
}

/**
 * One `winid --serve` (scripts/qa/winid.swift) for the whole run (`args`
 * other than the default only for a stand-in that speaks the same lines).
 * windowsOf(pid) answers that process's on-screen windows ('' for none);
 * all() every on-screen window, its owner's pid last. Queries are answered in
 * order; a winid that ends fails every query waiting on it.
 */
export function startWindowWatch(winid, args = ['--serve']) {
  const child = spawn(winid, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const queue = [];
  let current = null;
  let ended = null;
  let buffer = '';
  let stderr = '';
  const failAll = (error) => {
    if (current) current.reject(error);
    current = null;
    for (const waiting of queue.splice(0)) waiting.reject(error);
  };
  const next = () => {
    if (current || !queue.length || ended) return;
    current = queue.shift();
    child.stdin.write(current.request + '\n');
  };
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  child.stdin.on('error', (error) => failAll(new Error('winid --serve: ' + error.message)));
  child.stdout.setEncoding('utf8').on('data', (data) => {
    buffer += data;
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!current) {
        failAll(new Error('winid --serve answered with no query waiting: ' + line));
        continue;
      }
      if (line === '--end') {
        const done = current;
        current = null;
        if (done.error) done.reject(new Error('winid --serve: ' + done.error));
        else done.resolve(done.lines.join('\n'));
        next();
      } else if (line.startsWith('--error ')) {
        current.error = line.slice('--error '.length);
      } else {
        current.lines.push(line);
      }
    }
  });
  child.on('exit', (code, signal) => {
    ended = new Error('winid --serve ended (' + (signal ?? 'exit ' + code) + ')' + (stderr.trim() ? ': ' + stderr.trim() : ''));
    failAll(ended);
  });
  const ask = (request) => new Promise((resolve, reject) => {
    if (ended) return reject(ended);
    queue.push({ request, lines: [], error: null, resolve, reject });
    next();
  });
  return {
    windowsOf: async (pid) => (await ask('pid ' + pid)).trim(),
    all: async () => (await ask('all')).split('\n').filter(Boolean),
    close: () => { if (!ended) child.stdin.end(); }
  };
}
