# Updates and release artifacts

Who may update the app, what is trusted, and what is checked before a release.

## Security invariants

- **Updates are the shell's alone** (`updater.rs`, tauri-plugin-updater). No capability
  grants an updater permission and no app command reaches it; its setting lives in the
  shell-written `updater.json`, never `settings.json`, and stays off until the user
  agrees at first launch (the code signing policy's privacy statement depends on it).
  The trusted key is `plugins.updater.pubkey`, pinned by
  `the_updater_trusts_the_release_key_not_the_qa_key`; its private half is offline and
  `scripts/release/sign-update.mjs` signs a draft before it is published. It signs only
  after `gh attestation verify` accepted each of the three packages as built by
  `release.yml` in this repository, for the release's tag, from the commit the maintainer
  has checked out (`requireAttestation`; the release job attests all of `dist/` before it
  drafts the release, and a test holds that order). A package is
  requested only from the configured endpoint's origin and releases path
  (`allowed_download`: the manifest is unsigned; GitHub's redirect to its download
  server is followed, and the signature decides what installs), and the manifest and the
  package each within
  `UPDATE_REQUEST_TIMEOUT` (the package's is set on the update in `run`: the plugin
  gives it none); a download past `MAX_UPDATE_BYTES` is dropped mid-transfer
  (`within_cap`: the plugin holds the package in memory to verify it). After an install
  whose restart the user put off, no check runs until the app restarts
  (`AWAITING_RESTART`); until then a file opened from outside goes to the version that runs, on every
  system. An
  install asks Quit's unsaved-changes question before, and again before restarting
  (Linux and macOS wait on an authorization prompt meanwhile). Windows hides the windows after the
  unsaved-work answer, and takes no files from later starts from then on: such a start is a copy of its own, which the
  installer waits for (a window that fails to hide or still reads visible fails the handoff: the
  windows come back, nothing is closed, the user is told) and asks again before the handoff when a
  window with unsaved work has reported since the answer (`out_of_reach_for_install`; the shell
  keeps a count per window, not which databases), stops every sidecar and waits for the
  shell's own files still to be written (`finish_state_writes`, `files.md`) in the
  plugin's `on_before_exit` (it exits the process with no `RunEvent::Exit`), and when
  the installer then fails to start, Restart relaunches from `finish_app_exit`
  (`relaunch_requested`); macOS
  installs only from inside an `.app` (the plugin swaps the directory three levels above
  the executable, which for a bare binary is the checkout); Linux installs itself, only
  for a copy dpkg installed (never the plugin's .deb path, which on a failed pkexec asks
  for the password itself and pipes it to sudo), through the UPDATE HELPER, a program of
  its own that the .deb installs beside the app (`/usr/bin/sqlite-explorer-install-update`,
  `UPDATE_HELPER`): the Cargo `[[bin]]` `src/bin/sqlite-explorer-install-update.rs`, which
  compiles `src/update_root.rs` and nothing else of the app (std, minisign-verify, base64,
  semver, libc), so no library of Tauri, GTK or WebKit loads as root
  (`the_root_side_loads_nothing_of_the_app`; the release job checks its ELF needs glibc's
  libraries and libgcc_s alone). Tauri bundles every binary target, so the helper is
  behind the `linux-update-helper` feature, which only `tauri.linux.conf.json` turns on
  (`build.features`), and `default-run` keeps the app the main binary
  (`the_update_helper_ships_in_the_linux_package_alone`). It has no Tauri context, so
  build.rs reads `plugins.updater.pubkey` as tauri does (tauri.conf.json, the platform
  file, the CLI's `TAURI_CONFIG`, each a merge patch: `src/update_key.rs`), fails the
  build when the helper is built and no key is configured, and hands the key to the
  helper as `SQLX_UPDATE_PUBKEY`; `the_update_helper_trusts_the_key_the_plugin_does`
  holds it to the app context's key. `install_with_dpkg` checks the helper is root's
  alone (`root_alone`: root owns it and every folder above it, none writable by group or
  others) and runs `/usr/bin/pkexec /usr/bin/sqlite-explorer-install-update` (`PKEXEC`
  by its full path: on PATH, a program of the user's would run instead), with the
  version, the signature and the package on its standard input (`write_install_request`).
  The polkit prompt names that command. The helper takes no argument (`no_argument`); it
  runs only as root under pkexec (`PKEXEC_UID`), clears the environment, checks that its
  own binary is one dpkg lists for our package (`listed_by_dpkg`) and root's alone,
  reads the request once (bounded: `ROOT_LINE_CAP`, `MAX_UPDATE_BYTES`), verifies the
  minisign signature over those bytes against that key as the plugin does
  (`verify_package`), requires the signed `version:` to be the one announced and not
  older than dpkg's record, and only then writes the bytes it checked into a new 0700
  root folder in `/tmp` (made by mkdir under a random name, never one already there), in
  a file made exclusively, 0600 (`stage`), and runs `/usr/bin/dpkg -i` on it with a
  fixed PATH alone (`run_dpkg`). Nothing the user's side passes is trusted, and no path
  of the user's reaches root. Its own refusals exit 65 (not signed for the version), 66
  (older), 64 (not root under pkexec, or an argument) and 74 (the package could not be
  staged, or dpkg not started: the user is told to check `/tmp`'s free space); dpkg's status
  passes through, and pkexec's 126 and 127 keep their words (`install_outcome`). Every
  platform reads the installed copy's version (Info.plist, dpkg's status, the NSIS
  uninstall entry under HKCU; an entry without its `DisplayVersion` refuses:
  `registered_entry`) after the last question, with nothing asked between that read and
  the install: on Windows after `out_of_reach_for_install`, whose unsaved-work question
  can come again; on Linux the polkit prompt comes after it, and the update helper reads
  dpkg's record again once it has read the whole request, just before it checks the
  package (`install_verified`). dpkg's status file is read as bytes, since other packages'
  fields need not be UTF-8, and our package counts in every state in which its files are
  unpacked, and half-installed, where dpkg was ended while replacing it and its record keeps
  the version of the copy being replaced, so installing again repairs an install dpkg left
  unfinished (`dpkg_installed_version`). It
  refuses an older release (`not_older_than_installed`); the same version installs
  again. Development builds never check.

- **The Windows installer and uninstaller wait for an open app**
  (`src-tauri/windows/installer-hooks.nsh`, named by `installerHooks` in
  `tauri.windows.conf.json`). Tauri's own check offers to end the app, unsaved edits
  included, so `WaitUntilAppIsClosed` asks first: save, close the app, Retry; Cancel stops
  and changes nothing. It asks at the start (`MUI_CUSTOMFUNCTION_GUIINIT`: the page that
  removes an older version runs that version's own uninstaller, which can have only Tauri's
  question), before files are copied (`NSIS_HOOK_PREINSTALL`) and before they are removed
  (`NSIS_HOOK_PREUNINSTALL`). It finds the app as Tauri does, through the Restart Manager on
  the installed executable, and Tauri's check still runs after it. In an update the app
  starts (`/P /UPDATE`) the start is not asked: the app asked about its own unsaved work and
  is exiting. What is still open about three seconds later, before the files are copied, is
  another copy (`WaitForTheUpdatedApp`): a file opened from Explorer runs in a process of its
  own, whose edits the updating one does not know. The installer says so on its own page and
  goes on once the app is closed; Cancel, off on that page otherwise, ends it with nothing
  changed (`StopTheWait` only sets a flag, so NSIS does not end the installer under its
  running section). No message box there: the other copy comes to the front when the updating
  one hides its windows, Windows can then refuse the front to the installer, and a box it
  opens lies behind the active window. Its page can be put above that window
  (`ShowInFront`), and does not stay on top: the user has to reach the copy to save and close
  it. A silent run (`/S`) is not asked and ends the app, as Tauri's does. The template
  includes the file before it sets its names, so the executable's name is written out there;
  `the_windows_installer_waits_for_an_open_app_to_be_closed` holds it to the package's.

- Viewer artifacts are sha256-manifested — run `node scripts/build-viewer.mjs --verify` and
  `npm run check:viewer` before building a release.
