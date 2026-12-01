// Whether the process that started this sidecar is gone: the orphan watchdog's
// question (native-host.js). stdin EOF is the primary orphan signal; this is
// the backstop for a stdin write end that another process inherited, which
// keeps the pipe open after the parent died.
//
// Unix reparents an orphan (to init, launchd or a subreaper), so its ppid
// stops naming the parent it started with.
//
// Windows never reparents: an orphan's ppid keeps naming its dead parent, so
// there the watchdog asks whether that PID still names a process. The pinned
// runtime has no signal 0: tjs.kill takes a signal NAME and refuses 0
// ("Invalid signal specified"), and with the signal left out it sends
// SIGTERM. libuv's Windows uv_kill opens the PID first and answers ESRCH when
// no process has it; on a process it could open, SIGWINCH falls to its
// unsupported-signal arm and answers ENOSYS without touching the process
// (SIGINT, SIGQUIT, SIGTERM and SIGKILL would terminate it). Measured with
// the pinned tjs.exe: ENOSYS for a live process (which kept running), ESRCH
// for an exited one and for a PID no process ever had. Only ESRCH counts as
// gone; any other answer, EPERM for a parent this process may not open
// included, keeps the watchdog quiet.
//
// Two limits on Windows, each of which delays the exit and neither of which
// can cause a false one: a dead parent whose process object is still
// referenced still opens (measured: ENOSYS), and Windows reuses PIDs, so a new
// process given the parent's PID reads as the parent. The sidecar then exits
// on stdin EOF, or once that reference goes or that process ends. The first
// is what happened in the app: while another process held a duplicate of the
// shell's end of the sidecar's stdin, the killed shell's PID kept opening
// (exited, exit code 1) for the 30 s watched (Windows 11; what kept its object
// was not identified). There the shell's job object (native.rs) is what ends
// the sidecar; this watch covers a parent whose object goes, as in the native
// lane's watchdog cases.
export const PARENT_PROBE_SIGNAL = 'SIGWINCH';

// The returned check answers null while the parent is there and, once it is
// gone, the reason, for the watchdog's log line.
export function createParentWatch({ windows, bootPpid, readPpid, kill, warn }) {
  if (!windows) {
    return () => {
      const ppid = readPpid();
      return ppid === bootPpid ? null : `ppid now ${ppid}`;
    };
  }
  const present = () => {
    try {
      kill(bootPpid, PARENT_PROBE_SIGNAL);
      return true;
    } catch (error) {
      return error?.code !== 'ESRCH';
    }
  };
  // Armed only once a probe has found the parent: a PID that names no process
  // at boot is not this process's parent (a failed lookup reads as -1, which
  // no process has), so it must not read as the parent's death later.
  let armed = false;
  if (!(Number.isInteger(bootPpid) && bootPpid > 0)) {
    warn(`[native-worker] orphan watchdog off: no parent process id (${bootPpid}); stdin EOF alone ends this process`);
  } else if (!present()) {
    warn(`[native-worker] orphan watchdog off: parent process ${bootPpid} was already gone at start; stdin EOF alone ends this process`);
  } else {
    armed = true;
  }
  return () => (armed && !present() ? `no process has id ${bootPpid}` : null);
}
