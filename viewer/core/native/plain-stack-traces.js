/**
 * Stack traces in the sidecar, formatted by the engine itself.
 *
 * The runtime installs an `Error.prepareStackTrace` (tjs's sourcemap.js) that
 * maps each frame through the source map of the file it names: the first stack
 * built in a process whose frames name this bundle reads the whole bundle and
 * scans it for a sourceMappingURL (about 0.75 ms on macOS, measured), and keeps
 * the answer. The bundle carries no source map, so that answer is always none and
 * the frames come out as the engine formats them anyway: `    at name
 * (file:line:col)`, `    at name (native)`. With no prepareStackTrace the engine
 * formats them so itself, reading nothing. Messages are not part of a stack.
 *
 * Imported first by native-host.js, the first module of the bundle to run, so
 * it is in place before any other module's code does.
 */
Error.prepareStackTrace = undefined;
