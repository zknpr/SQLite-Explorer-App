# SQLite Explorer: desktop app

Tauri v2 shell (`src-tauri/`, Rust) around a web viewer (`viewer/`) with two engines: a native `tjs` sidecar first, sql.js as WebAssembly where that cannot be used. The viewer came from the VS Code extension's desktop port of v1.9.0 and is developed here since; nothing syncs from the extension.

This file holds what every change needs. The details are in `docs/internals/`. **Before you change something named below, read the document named beside it**, or the entry in it that names your file or function (`grep -n '^- \*\*' docs/internals/<name>.md` lists most entries; they are long, so read from the line `grep -n '<name>'` gives). When a rule described there changes, change its text in the same commit.

## Which document to read first

| Before you touch | Read |
|---|---|
| Any read or write of a file, the allowlists, `PickedRoute`, `write_atomically`, `src-tauri/src/folder.rs`, `windows_file_info.rs`, `windows_security.rs`, `native::OpenFiles`, file identity and replacement, `opened-file.js`, imports, `settings.json`, `recents.json`, `maxFileSize` | `files.md` |
| CSP, `app.security.headers`, capabilities, `bridge.js`, navigation and request pins, `shell_keys.rs`, `clipboard.rs`, a `#[tauri::command]`, `gate_envelope`, what a payload may hold, binding or stopping a sidecar | `page-and-shell.md` |
| `viewer/worker/`, `viewer/core/native/native-host.js`, the sidecar's bytecode image, a natives re-pin, sessions and transactions, key order, undo history, a SQLite version | `engines.md` |
| `updater.rs`, `update_key.rs`, `update_root.rs`, `scripts/release/`, signing | `updates.md` |
| Anything else: the parts, menus, themes, every command in detail, GUI checks, repository history | `architecture.md` |

## Do not

- **Built viewer:** do not edit `viewer-dist/`. Change `viewer/`, run `npm run build:viewer`, and commit both together: CI builds it again and compares it byte for byte.
- **Paths:** a path from the page is never trusted. Read and write only what a dialog or the system gave the session (`SessionAllowlist`); import sources stay on their own read-only list. Do not add a command that takes a path without that check.
- **Files the page may write:** `settings.json` only. Do not add a command that writes `recents.json`, `window-state.json` or `updater.json`, and do not move their contents into `settings.json`.
- **Capabilities:** do not add one, nor `core:default` or `dialog:default`, without a call in `bridge.js` that needs it. They are the boundary; `bridge.js` is not.
- **CSP and pins:** do not weaken the CSP, the isolation headers or the navigation pin, also not to debug.
- **Commands:** do not block in a command's body, sync or async. Make it an `async fn` that hands the work to `crate::blocking`.
- **Identity:** a replaced or second file is noticed by the shell, by DbId and file identity, never by a path the page sends.
- **Undo:** the page sends ids and, only to be compared, the rows it showed; never a value that is written. SQL is built only from ids the engine minted and quoted identifiers.
- **Dialogs:** do not use `window.confirm`; confirmations are the app's own modals.
- **Public text:** no unfixed weakness, and no account of how a security bug worked, in comments, test names, commits, pull requests or the changelog.
- **Local files:** `docs/superpowers/`, `.superpowers/` and `.playwright-mcp/` are never committed.

## Always

- **Databases are untrusted**, and so is the page once it shows one: assume a compromised page and ask what the shell would let it do.
- **Both engines:** a change to one usually needs the same change in the other.
- **New worker method:** it needs its entry in `KNOWN_METHODS` in `src-tauri/src/native.rs`, and a check of its payload there; the viewer build fails without the entry.
- **Edits stay pending until Save**, natively in one session transaction. Nothing but a Save may put them in the file.
- **`npm run tauri dev` has no CSP.** Check a CSP or asset-protocol change with `cargo run --features tauri/custom-protocol`.

## Commands

Node 24 and the pinned lockfiles.

```bash
npm ci
npm run build:viewer            # viewer/ into viewer-dist/ for this machine
npm run check:viewer            # viewer/ builds the committed viewer-dist/
npm run typecheck:viewer
npm test                        # script tests and viewer unit tests
cd viewer && npx tsx --tsconfig tsconfig.test.json --import ./tests/no-sparkplug.mjs --test tests/unit/<name>.test.ts
npm run native-lane             # the real sidecar
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

## Tests: run what the change can break

| Change | Run |
|---|---|
| While you work | The test files of the code you change |
| Before a commit to `viewer/` | `npm run build:viewer`, `npm run typecheck:viewer`, `npm test`, once |
| Before a commit to `src-tauri/` | `cargo test --lib` and clippy, once |
| `viewer/core/native/`, `viewer/worker/`, `viewer/natives/` | also `npm run native-lane` |
| Opening, saving or closing through a sidecar | also `cargo test --lib -- --ignored` |
| `viewer/src/runtime/query-plan.c` | `npm run test:query-plan-sanitizers` |
| The page's behaviour | `npm run test:gui` |
| Menus, dialogs, keys, session end, packaging | That one scenario in a real window, on the system it concerns |
| A release candidate | `docs/qa/` in full, once |

- CI runs the viewer check, the unit tests, the shell's tests and clippy on macOS, Linux and Windows for each pull request. Do not repeat them on a virtual machine.
- A bug fix has a test that fails without it.
- Do not run a whole suite again to look for a flaky test. Report it, unless it blocks a gate.

## Keeping this file short

It is loaded into every session and every agent. Add a line here only when every change needs it. Everything else goes into `docs/internals/`.
