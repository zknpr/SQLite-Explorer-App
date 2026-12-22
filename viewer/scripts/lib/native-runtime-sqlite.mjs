/**
 * The SQLite the pinned native runtime carries (the fork's deps/sqlite3 at
 * refresh-natives.mjs SOURCE_COMMIT): its version, and the amalgamation
 * sqlite.org publishes for it, with the SHA3-256 its download page gives.
 *
 * The native lane holds the pinned binary to this version
 * (runtime/sqlite-is-the-release-the-sanitizer-lane-tests), and the sanitizer
 * lane (test-runtime-sanitizers.mjs) compiles the runtime helpers against this
 * amalgamation as well as the WebAssembly engine's (build-query-plan.mjs),
 * which can be another release: sql.js is built from its own pin.
 */
export const NATIVE_RUNTIME_SQLITE = Object.freeze({
  version: '3.55.0',
  url: 'https://sqlite.org/2026/sqlite-amalgamation-3550000.zip',
  name: 'sqlite-amalgamation-3550000',
  sha3: 'd1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214'
});
