# Files: reading, saving and identity

Which paths may be read or written, how a save is made, how a replaced file is noticed. Every rule here is a security invariant unless it says otherwise.

## Security invariants

- **No arbitrary-path FS.** The webview renders untrusted DB content; a webview compromise
  must not become an arbitrary file read/write. Reads and in-place writes are restricted to
  session-allowlisted (dialog-picked) paths; `save_file_as` writes only where the user picks.
  A path handed over to be opened (the Open dialog, a drop, a start argument, Finder and
  Apple Events) is the file itself from then on: where its last part is a link,
  `real_file` resolves it once, before anything keeps it, and the real file's canonical path
  is what the allowlist, the recents, the title, both engines and a save have. The link is
  not granted, not looked at again and never written or replaced. The dialogs of GTK and
  Windows hand over the link, macOS's dialog and Finder the real file; so does macOS's
  `open`, but an Apple Event hands over the link (both measured). The same function judges the
  real file a link leads to for every one of those routes, before anything is granted, listed or opened, by one
  read of 16 bytes that waits for no pipe (`contents_of`). A volume can take seconds to answer
  that, so none of the shell's looks into a file is on the main thread (Tauri's own is: it asks `is_file` of every
  dropped path before the drop handler runs, tauri 2.12.7 `manager/window.rs`, so a drop from a share that does not
  answer holds the windows until the system gives up): the dialog's is on the blocking pool, and a
  drop or a start that has a link in it (`names_a_link`, `starts_by_a_link`) and a delivery by
  macOS of any path the session does not hold (`is_looked_into`) does it on a thread of its own and
  comes back for the grant, the recents and the open (`hand_over`). Each window opens in the order things came: what
  comes after a look waits for it (`handed_over::Queue`), `LOOK_WAIT` (10 s) at most; a look that
  answers later opens its file then. What came at once is one look, and its files wait for each other. A look keeps its threads until it ends, so at most
  `MAX_LOOKS` run for one window, the overdue ones included; past that the user is told which files were not opened (`past_the_looks`). A window closed meanwhile gets nothing (`is_current`). A SQLite database is taken whatever
  its name, and an empty file, a new database, if its own name has a database's extension.
  Anything else reached by a link is refused in a sentence with the link and the file it leads
  to (a link to nothing, to a folder or a pipe, and one whose file cannot be read as well); one to a share that
  cannot be reached is not called a link to nothing (`says_gone`). So
  is a file at its own name without that extension that the dialog or macOS hands over: they often resolve the link before
  the shell sees the path. In a drop and among the start arguments such a file, which is no link, is left alone:
  named on stderr, not looked into and not told (`droppable_paths`, `startup_database_paths`,
  `other_files_in_a_drop_or_at_a_start_are_left_alone`), as the `-wal` and `-shm` dropped with a
  database are. A file whose own name has the extension is not read here on any route and opens
  as before: the engine says what is wrong with it. A folder or a pipe at its own name is refused
  in a sentence by macOS's delivery, whatever that name (`delivered_files`, from its entry alone), and by the dialog if
  the name lacks the extension. A drop and a start argument leave both out, on stderr. One message names `TOLD_AT_ONCE`
  refused files and counts the rest. A path the
  session holds is delivered as it is, never resolved or judged again (`opened_file`): a link
  there now was put there since, and is refused with its route; only a pick in the Open dialog
  starts over. A path kept from before is never resolved: an Open Recent entry is an earlier pick and names
  the file itself, so where it is a link at the click, the link was put there since and the user
  has not chosen what it leads to. Nothing opens, nothing is granted, the list stays, and a
  message names the link, its target and File > Open Database (`recent_link_refusal`; the same
  once for an entry 0.5.1 made for a link, which looks no different). A link to nothing is
  told as any entry whose file is gone, "no longer exists", and its entry goes. A new session
  holds no path yet, so the rule cannot rest on the allowlist. A parked open is parked resolved and
  delivered as it is. No command resolves a path the page sends.
  `what_a_path_handed_over_leads_to_is_a_database_or_is_refused_by_name`,
  `a_folder_a_pipe_and_a_file_that_cannot_be_read_are_told_apart_when_handed_over`,
  `a_database_handed_over_by_a_link_is_opened_as_the_real_file`,
  `a_link_put_at_a_path_after_it_was_handed_over_is_not_resolved`,
  `what_has_to_be_looked_into_is_known_without_opening_it`, `a_look_that_does_not_answer_holds_nobody`,
  `an_open_recent_entry_that_is_a_link_now_opens_nothing` and
  `a_link_is_resolved_before_the_path_is_kept_and_never_for_the_page` hold this. A link in a
  folder further up is not resolved but part of the route:
  each allowlisted path keeps the route it reached its file by (`PickedRoute`: the deepest
  component that was a link, and the real names below it), recorded at the pick, or at the
  first read or native open of an OS-delivered path (`picked_location`; a link at the file's
  own name by then is refused). A read or native
  open follows the links the path had then, wherever they point now, and no link swapped in
  since: the path must still resolve where its route says (`ERR_FILE_LINKED`), the WASM read
  opens that canonical location with no link followed on the way (`open_unlinked`:
  `O_NOFOLLOW_ANY` on macOS 11 and later, `openat2` with `RESOLVE_NO_SYMLINKS` on Linux 5.6 and later,
  GetFinalPathNameByHandleW compared but for case on Windows), and the native open is
  `admit_file`'s (below). Compared by the file reached, never by spelling: a folder
  renamed in case only is the same route (`a_folder_renamed_in_case_only_is_still_the_picked_route`).
  A path delivered again (Open Recent, Finder) keeps the route it has. The route also records
  the file the path reached; a file put in its place since that has more than one name is
  refused by both engines (`native::assert_not_relinked`, `ERR_FILE_LINKED`): it may be
  another file's second name, which is no symbolic link (macOS lets a user make a hard link
  to a file they do not own). An ordinary save, download or restore
  puts a file with one name in place, and the picked file itself may have any number.
  `a_link_swapped_into_a_picked_path_after_the_pick_is_not_read`,
  `a_folder_link_swapped_in_after_the_pick_does_not_bind_the_native_engine`,
  `a_path_delivered_again_keeps_the_route_it_was_picked_by` and
  `a_picked_file_replaced_by_another_files_second_name_is_not_opened` hold this.

- **A start while the app runs hands it its files** (Windows, Linux: `running_app.rs`; macOS does it
  itself, `RunEvent::Opened`). The first thing `run` does. The process that holds the address is the
  running app; a later start sends it absolute paths and `file://` URLs (`arguments_to_hand_over`; links
  unresolved, names as the system's own bytes, 64 KiB at most) and ends once they are taken. The app judges them as
  its own start arguments (`startup_database_paths`), so a path that comes this way is granted nothing a
  start would not grant, and opens them as tabs: in the window that has the file, else in the one used last
  (`open_for_a_later_start`). A start with nothing to open gets a new window. What must hold:
  - **No file is lost.** Whatever goes wrong, the start goes on as a copy of its own. The app answers from the
    main thread, once it has the files; it takes none where no window is left, where a page still loading has no
    room for them (`has_room_for`; one that waits there already takes no more), and from
    `take_later_starts(app, false)` on: at the very start of the exit
    (its own restart must find nobody), and while an update has hidden the windows. A request on its way to the
    main thread by then is turned down there (`RunningApp::takes`). Where the app goes on after all (an installer that
    did not start, `RunningApp::go_on`), it asks for the address until 30 s after
    the last start from before is served: on Windows such a start keeps the pipe's name taken. A start that goes on
    as a copy because the app there did not take its files asks for the address too, for 30 s (`RunningApp::beside`):
    a process that crashed answers nothing and keeps the address for as long as the system looks at it (about 5 s on
    Ubuntu), and without it every later start would be one more copy. Later starts go to the copy from then on. An app
    that only hung still holds the address and keeps it, and a copy that ends asks no more. The app looks once more
    right after it has opened a start's files: where it stopped meanwhile (an update hides the windows from another
    thread), the start opens them too. A full window is sent none: they go together
    to another with room, or to a new one (`window_with_room`), counted by what `OpenFiles` holds for it, what
    its page was sent and has not opened yet, what waits for that page to load, and what `handed_over::Queue` holds, looked into or waiting for a look (`databases_in`;
    a look that is overdue is not counted, and what comes of it the page refuses where it has no room). A database that was never saved has no path and is not
    counted: past it, the page says itself that it takes no more. Of more than 16 in one start (or one drop) the
    first 16 open, and a message names the first of the others (`regular_files`).
  - **No file is opened twice.** A start that has waited long enough (`WAITS`: 3 s for a running app, 30 s for
    one still starting) says so and waits for the answer once more; the app looks for that right before it takes
    anything (`take`). Only a process stopped between that look and its answer for over a second would do it.
  - **Nothing waits on the main thread**: each start is served on a thread of its own, where its files are looked at
    too. A file on a volume that does not answer is given back to its start that way. On Linux the work reaches the
    main thread through GTK's loop (`glib::timeout_add_once`), not `run_on_main_thread`: Tauri's stands still while
    GTK has a box open over its file dialog, and the start would give up.
  - **Only this user reaches it, from the same place.** Linux (`running_app_socket.rs`): a socket in
    `XDG_RUNTIME_DIR`, in a folder checked to be private, one for each screen (`DISPLAY`, `WAYLAND_DISPLAY`;
    `:0.0` is `:0`), held with a lock so that a crash leaves nothing in the way; `SO_PEERCRED` on both ends.
    Windows (`running_app_pipe.rs`): a named pipe for the session and the user, with an access list of this user
    alone, from this computer only; each end looks up the other's process, which has to be this user's with the
    rights this one has, the same kind of token at the same integrity level (`is_a_process_like_this`). A copy run
    as administrator takes no part on either side: files opened normally do not get its rights.
  - One byte is all that comes back. No command and no capability belongs to this: the page has no part in it.
  A development or QA build takes no part (`takes_part`), or it would hand its files to the installed app;
  `SQLITE_EXPLORER_QA_RUNNING_APP=1` lets a debug build. The tests of `running_app` run on the system's real
  socket or pipe; the front, the file manager and two real processes need a window.

- **Atomic, symlink-safe writes.** `write_atomically` creates the temp file exclusively
  (O_EXCL, so a planted symlink at the temp path fails closed), preserves the target's mode,
  group and access list, and `fsync`s before rename. Over an existing file the temp file is
  this user's alone from its creation (`0600`, `Prior::creation_mode`; on Windows an access
  list naming this user alone, `windows_security::create_new_private`), so no one the
  finished file keeps out can open it while the bytes go in. A network share that grants
  Change but not Full Control refuses that open (it asks for WRITE_DAC), and the new file
  can be given no list there. Over a file whose list is all its folder's (not protected, every
  entry inherited: `folder_gives_its_list`) the temp file is then made as any new file is and
  keeps what its folder gives it. Over one with a list of its own, or one that cannot be read,
  the save, Save As or export is refused in a sentence for the user before anything is written
  beside it (`own_list_refusal`), and again before the rename if the file there has one by
  then (`keep_access_list_of`); a new name there works. The pinned export route stages where
  it cannot read the replaced file's list, and the staged file stays this user's alone.
  The private open and the read of the replaced file's list take the path verbatim
  (`windows_security::wide_verbatim`), since the temp file's can pass MAX_PATH where the
  file's own does not. On Unix it opens the target's
  folder ONCE (`folder.rs`) and creates (`openat`, O_NOFOLLOW), gives attributes (through
  the temp file's descriptor) and renames (`renameat`, refusing a temp name swapped since)
  relative to that descriptor (one that only searches the folder where it may not be read:
  a drop box, EACCES, or a folder macOS's privacy settings keep from the app, EPERM; an
  export whose folder made there cannot be opened either is staged,
  `writes_into_a_folder_the_system_refuses_to_read_still_land`), with the temp file identified through its own descriptor
  after the write (FAT32 and exFAT give an empty file a stand-in inode number and its own
  once it holds data: `live_saves_and_exports_reach_fat32_and_exfat`), so a rename or link
  swapped in along the path after the open redirects nothing. The attributes come from the
  replaced file as identified (device + inode) when the write began (`folder::Prior`; on
  Linux held by an `O_PATH` descriptor so ext4 cannot hand its inode number to a file put
  there meanwhile; on macOS only looked up, `stat` and `getattrlistat`, since APFS never
  reuses one and an open could download an evicted iCloud file), read when the bytes are in,
  never from another file put at the name (`Prior::give_attributes_to`): its group
  (`fchown`, where this user may give it; where not, the mode gives the group the folder
  gave the new file nothing), its access list (the macOS extended ACL, Linux's
  `system.posix_acl_access`; none where it had none) and its mode, in that order;
  set-user/group-ID only from a file this user owns. A file with this user's own group and
  no access list comes out as before. On Windows the read-only attribute and the DACL
  (`windows_security::Dacl`: the replaced file's descriptor copied as it is, with its
  protected and automatically-inherited marks) go through the temp file's handle.
  A native export takes the first route its destination folder admits
  (`native::ExportRoutes`, `ExportStage::create`); a check that fails picks the next
  route, never an error. **Direct**: on Unix, when `folder::open_closed` finds no account
  but this user and root able to rename or remove anything along dest's folder (on macOS
  each folder on dest's path, which the system gives from a descriptor opened on dest's
  folder, judged from `/` down by a lookup that follows no final link, before the next
  lookup goes through it, and dest's folder alone opened, tied to the last lookup by its
  identity: `open_closed_by_lookup`, an open costing 6-15 us there; elsewhere reached
  from `/` one folder at a time without following a link; every folder root's or this
  user's, on a volume that enforces its owners and modes (`volume_refusal`: macOS refuses a
  network volume, one mounted to ignore ownership and one another user mounted; Linux takes
  local disk and memory file systems, and a gocryptfs, CryFS, securefs or Cryptomator vault
  the mount table gives as this user's without `allow_other` (`on_private_fuse_mount`,
  `VAULTS`): the kernel keeps every other account out of the mount, and what the vault keeps
  behind it is encrypted and authenticated, where another FUSE file system (sshfs, bindfs,
  mergerfs, rclone) may show files other accounts also reach; an export into a vault is so
  written in it, not staged unencrypted), and none, dest's folder included, letting anyone
  else rename or remove this user's entries: no write for others unless sticky, a Linux
  group that is this user's private group proven from the local account files
  (`is_private_group`), no macOS access entry letting others change its entries or remove
  the next folder); on Windows, a FAT32 or exFAT volume reached by its drive letter, which
  keeps no access lists, links, junctions or mount points (judged, as on the pinned route,
  on dest's folder as the system resolves it from a handle held on it from the start,
  sharing no deletion). The export is written by path
  in a folder made in dest's folder as 0.4.1 made it (`.sqlite-export-<pid>-<seq>-<nanos>`,
  0700) and renamed over dest from there (Unix: between the two folders' descriptors), as
  0.4.1 did: no probe, no copy. **Pinned**: on macOS, on a local APFS or HFS+ volume that
  enforces ownership and that this user or root mounted (`Folder::reachable_by_identity`),
  the folder made in dest's folder is handed to the sidecar by its identity
  (`/.vol/<device>/<inode>/export`), so no rename or link along the path redirects the
  write; on Windows, on a local volume that keeps access lists (NTFS, ReFS), dest's folder
  is held from the start sharing no deletion (`windows_security::hold_dest_folder`), the
  folder made in it has an access list naming this user alone, protected from inheritance,
  and is held the same way, the sidecar is told its path as the system resolves it from that
  handle, the export, opened there without following a link and found there by the path the
  system resolves from its handle, is renamed into dest's folder relative to the held handle, to the name
  Win32 makes of dest's (`win32_final_name`: that call takes a trailing dot or space as part of the name)
  (`rename_by_handle`: `NtSetInformationFile`'s FileRenameInformationEx relative to that handle, which `SetFileInformationByHandle` refuses; POSIX semantics where the volume has them) and the
  folder's files and the folder are removed through handles (`dispose`). `EXPORT_PINNED`
  turns the pinned route off. On both routes the folder made in dest's folder admits no one
  else (one that inherits an access entry letting others in is removed and the next route
  taken); over an existing file the export takes that file's group, access list and mode
  (Windows: its access list, read at the start) before the rename, as a save does.
  **Held** (macOS, a database export on a local APFS or HFS+ volume mounted to ignore
  ownership by this user or root, as macOS mounts an external disk,
  `Folder::ignores_ownership_locally`, asked first of dest's folder's path so an export to
  another volume opens nothing for it; `native::HeldExport`): any account can rename,
  replace or link anything there, so the sidecar writes the export in dest's folder itself
  through a descriptor of its own on it (the runtime's `vacuumIntoFolder`): opened with no
  link followed on its canonical path and checked against the identity of the descriptor
  the shell holds on that folder, the file made under a name no one can guess
  (`.sqlite-export-<32 hex>`, from `getentropy`) exclusively and never through a link, and
  SQLite's journal beside it through the same descriptor. The export frame then carries
  `held: {folder, dev, ino, name}` in place of a path. Before it is sent an empty file is
  made in dest's folder and removed, as on the staged route, so a folder that cannot take a
  file (a read-only volume) refuses the export with the words it always had. The shell checks the file and
  renames it over dest through its own descriptor, as on the routes above; on every exit
  it removes those two names, and nothing else, from dest's folder. A runtime without
  `vacuumIntoFolder` answers `ERR_EXPORT_FOLDER_UNSUPPORTED` before it makes anything
  (remembered for the sidecar's later exports), and one whose open of the folder fails or
  reaches another folder `ERR_EXPORT_FOLDER_REFUSED`: the export is then staged. Read from
  the answer's `error.code`; any other failure, a timeout or a failing sidecar is the
  export's error. Table exports are staged there.
  **Staged**, otherwise (Linux: a folder others can change, a network volume, any other
  FUSE mount; macOS: volumes that ignore ownership where the held route does not apply, FAT32 and exFAT among them, which also
  keep links, and network volumes; Windows: network shares and volumes mounted in a
  folder): in a folder where no other
  account can reach (`native::StagingRoot`): the
  app's cache folder's `exports` (`~/Library/Caches/<id>`, `$XDG_CACHE_HOME/<id>`,
  `%LOCALAPPDATA%\<id>`), else `<temp>/<id>-exports-<user>`, on Linux then
  `/tmp/<id>-exports-<user>` and `/var/tmp/<id>-exports-<user>`: the first that has room for
  the export at that moment (`StagingRoot::open`; a database export takes at most the size of
  its file and of the `-wal` beside it, `export_size`; a table's size is not known, so the
  first), and with room in none the one with the most, since that size is an upper bound.
  Only the candidates looked at are made. When the disk fills up all the same
  (`answer_says_disk_full`: SQLITE_FULL or ENOSPC in the answer's `error.errno` and
  `error.code`) the user is told that this computer's own disk is too full to prepare the
  export on, how much it needs where that is known, and in which folder
  (`staging_disk_full`); a full destination keeps its own words. On Unix a candidate is taken
  only as `folder::open_private` finds it: reached from `/` one folder at a time without
  following a link, every folder on the way root's or this user's, on a volume that
  enforces its owners and modes, and closed to everyone else's writes unless sticky (a
  Linux group that is this user's private group is no one else's), on macOS with no access
  entry letting anyone else change its entries or remove the next, the folder itself this
  user's, then set to 0700 with no access list; on Windows it is made with, or given, an access list naming this user
  alone, protected from inheritance (`windows_security::open_private_folder`), and refused
  when another account owns it. None passing refuses the export. Each export gets a
  fresh 0700 folder there (`export-<pid>-<seq>-<nanos>`, made by `mkdirat` and opened
  without following a link; `flock`ed on Unix, held open sharing no deletion on Windows,
  for as long as it lives), and the sidecar is handed `<that folder>/export`, so the
  sidecar, and SQLite's VACUUM INTO with its journal and folder flush, write by path
  where no other account can rename, replace or link anything. The export frame carries
  that path alone (`tempPath`). Before the sidecar runs, dest's folder is opened once and an empty file
  is made there and removed (`.sqlite-export-*`), so a folder that is gone or cannot take
  a file refuses the export with the words it always had. The staged file must be a
  regular file of the reported size with one name, opened through the staging folder's
  descriptor; it reaches dest only through dest's folder's descriptor. On the staging
  root's file system it is moved by `renameat` from the staging folder (no copy) when it
  has what a file made in dest's folder would (the mode and group the folder gives, no
  access list), measured on the probe file, or, over an existing file, once it has taken
  that file's group, access list and mode there, as a save does
  (`ExportStage::rename_into_place`). Otherwise the file is made in dest's folder: on
  macOS as a clone (`fclonefileat`; APFS shares the data, so it costs no copy, and the
  clone takes the group and access entries that folder gives a new file, as an export made
  there did), taken for the clone only when it carries the random mark set on the staged
  file just before (an extended attribute, then removed) and is this user's, with one
  name and the export's size; elsewhere (another volume, FAT32, exFAT, HFS+ and network
  volumes, a folder handing out a group or an access list, or a group this user cannot
  give the file) as a copy into a file made there exclusively (`fcopyfile`,
  `copy_file_range`); over an existing file that file then takes the replaced file's
  group, access list and mode (the staged file is `0600` before it is cloned). Then
  `fsync`, `renameat` over dest and a folder flush, as a save. On Windows
  (`crate::publish_export`) the staged file is opened in the export's own folder and, through
  that handle, given the DACL a file made in dest's folder gets (read from the empty file
  made there at the start, which is removed when its handle closes), or over an existing
  file that file's DACL, and flushed; then renamed over dest (which Windows refuses where
  dest is read-only, as it always did). On another volume (the volume serial numbers of that empty file and of the staging folder
  differ) it is copied into a file made in dest's folder exclusively. A
  timed-out export's staging folder (or one whose sidecar is failing) stays parked on the
  sidecar (`SidecarCore::park`) until the late answer (also one that took the request just
  before the timeout, `settle_timed_out_export`) or until the process is reaped
  (`release_parked`, after `wait_or_kill`), since the sidecar may still write to it; a
  close waits at most `EXPORT_SETTLE_WAIT` (500 ms) for the folders its exports, the reader
  thread or a late answer are removing (`settle_exports`). What an app that ended
  mid-export left in the staging root (a crash, a forced quit, a close past that wait) is
  removed at the next start (`StagingRoot::sweep`, once at start and once a minute later:
  only folders named as an export's, a minute old, not held by a running export, and
  only the files in them). The staging folder is emptied and removed only through its
  own descriptor and its identity (never `remove_dir_all` by name). Folders are flushed
  with `File::sync_all` (`F_FULLFSYNC` on Apple), as before. Failures an ordinary user can
  meet keep the path-based code's messages.

- **One editable copy per file, app-wide, on EVERY engine** (`native::OpenFiles`).
  Per-window registries and the page-side host both dedupe within one window only (the host by the
  path as asked for and by the canonical one the shell bound a sidecar to, kept on a database that then
  moved to WebAssembly: `findEntryByPath`); two
  windows opening one file is silent data loss. One app-global registry, canonical path →
  owning window, fed by two kinds of evidence: the shell OBSERVES the native open/close
  pair, so `native_open` takes a `NativeHold` released by `Drop` on the sidecar handle (no
  teardown path has to remember to unwind it); it sees no such pair for WASM, so each page
  PUSHES its whole open-path set on `set_unsaved_state` and `sync_reported` installs it
  wholesale — a close is simply an absence in the next push. `read_database_bytes` takes a
  TTL-bounded provisional hold to cover the gap before that first push (and to refuse the
  host's WASM fallback, which would otherwise launder a refused native open into the same
  pair). A push can only ever narrow or widen its OWN window's set, never touch another's,
  and never the native flag. Never claim on a read without an expiry: the shell has no
  "the page closed this database" signal, and a hold with no release breaks
  close-then-reopen-elsewhere for the session. A push looks up no path the window named before, on the main thread as it is; a WASM read that
  went through does, and the window's next push holds the file read there (`follow_read`,
  `a_window_holds_the_file_it_read_last_under_a_path_it_has_open`): a folder link on the path can
  have moved since the open. Hold and record name the file the read opened (`admit_database_read`), not
  where the path leads once it is done. The registry and the WASM save's
  generations go by the canonical path, so a file whose location the volume will not
  resolve (`canonicalize` failing with anything but NotFound: some Windows RAM disks never
  answer) cannot be guarded and is refused by name (`resolved_for_guard`,
  `ERR_FILE_UNRESOLVABLE`) at the WASM read, its in-place save and a Save As adoption; a
  launch argument or a page-reported open path that cannot be resolved is told to the user
  in a dialog rather than dropped on stderr. A Save As or export destination is refused
  (`destination_refusal`) when its volume resolves it to an open database or to a journal
  file (`-wal`, `-shm`, `-journal`) one has now, or resolves it minus a journal suffix to
  an open database; and, whatever is open, when its name ends in a journal suffix (the
  spelling rule below) and the name that suffix leaves is a regular file, or a link to
  one (`ERR_DESTINATION_JOURNAL_NAME`), since SQLite reads such a file as part of that
  database. Nothing there, a folder, or a link to nothing admits it (`trip-journal` with
  no `trip`, `notes-journal` beside a folder `notes`); any other lookup failure refuses. Entries are looked up with no final-component follow and compared by
  identity (device + inode, volume serial + file id; FAT32 and exFAT, which refuse
  `FileIdInfo`, give the 32-bit serial + 64-bit file index instead), so for every EXISTING file the
  volume's own case and Unicode folding decide (APFS folds U+017F onto s: `x.db-ſhm` is
  the live `x.db-shm`). A journal name that does not exist yet is matched by
  spelling: the suffix in any ASCII case, with U+017F also taken as s (the one non-ASCII
  spelling APFS folds onto a suffix letter); why is in
  `open_database_refusal`'s comment. On Windows every one of these rules judges the name
  Win32 will write (`win32_final_name`): trailing dots and spaces dropped and a trailing
  `::$DATA` taken as the file, so `x.db-shm.` is `x.db-shm`; a name with any other `:`
  names a data stream and is refused (`ERR_DESTINATION_STREAM`); and when something is
  already at the name, its long name (`GetLongPathNameW`) is judged too, so an 8.3 short
  name of a journal file draws the journal file's refusal. Not on Unix, where those
  characters are part of the name. Only NotFound clears a name; any
  other lookup failure refuses (`ERR_DESTINATION_UNCHECKED`).

- **Import sources are a READ-ONLY grant on their own list.** CSV/JSON import
  (`pick_import_source` / `read_import_text`, `viewer/core/ui/modules/import-data.js`) keeps picked
  files on `ImportSourceAllowlist`, never `SessionAllowlist` and never the recents: the
  session list is a read-AND-write grant (`save_database` overwrites any path on it),
  and an import source must not become a file a compromised page can rewrite or reopen
  as a database. `read_import_text` reads only paths the import dialog returned, at
  most `IMPORT_MAX_BYTES` (64 MiB, checked from the descriptor before allocating),
  UTF-8-validated, through the same `O_NONBLOCK`+`fstat` gate as the database read.
  The worker method behind it, `importRows`, carries a table name, the rows (as one JSON
  text with their column names, or as row objects: `import-request.ts`, `engines.md`) and
  byte budgets — no path — which is why layer 3 admits it. `an_import_pick_never_
  widens_the_database_allowlist` and `the_import_cap_matches_the_viewer_parser` hold
  this.

- **`settings.json` is the ONLY webview-writable file.** `recents.json` and
  `window-state.json` are shell-written only — never add a command that writes them, and
  never fold their contents into `settings.json`. The reason is an attack path, not
  tidiness: a compromised page that could write a recent entry would only need one
  innocent user click on the Open Recent menu to launder an arbitrary path (`/etc/…`)
  into the read allowlist. Recent/association opens allowlist only OS- or
  native-menu-delivered paths. A dialog lists what the user picked in it (`list_picked`): the Open
  dialog, and Save As once it has made the file the database's; an export is not listed. The only webview-reachable commands added for all of this
  are `viewer_ready` — no arguments, its sole effect is flushing a path the OS already
  delivered — and `opens_waiting`, which takes none, changes nothing and answers one bit:
  whether `viewer_ready` will release an open for the calling window.
  A page sends `save_settings` only what it changed (a value, or null for a setting back at
  its default), and the shell puts that into the file as it is now (`merge_settings`): every
  window holds a copy of the settings, and one that wrote its whole copy would write back
  what another window, or the user in the file by hand, had changed. Only the keys of the
  page's `DEFAULT_SETTINGS` are taken (`SETTINGS_KEYS`); any other key in the file stays.
  A file that is no JSON object starts the app with the defaults, without a word, and is
  renamed to `settings-unreadable-<n>.json` beside it before the first change replaces it,
  never over an earlier one; one that cannot be read at all refuses the change. Two
  processes of the app share the file without a lock, so of two saves in the same instant
  one can be lost.

- **`recents.json` and `window-state.json` are written by a thread of their own**
  (`state_writer.rs`, `StateWriter`), still through `write_atomically` with both its
  flushes. The list and the menu change at
  once and the open goes on: the page's own open comes back through the main thread, so a
  flush there held it as well. Every change goes through `change_recents`, which queues the
  list under `RecentsStore`'s lock; one thread writes at a time, and a newer list takes the
  place of one still waiting, so the file ends with the list the app holds and a cleared
  list stays cleared (`the_last_list_written_is_the_one_the_app_holds`). A list the file
  already holds is not written again, which is asked of the file, so a failed save (told on
  stderr) is made up for by the next open. `finish_app_exit` and the Windows updater's
  `on_before_exit` wait for what is queued (`finish_state_writes`), after the sidecars are
  stopped. A crash in the milliseconds after an open can lose that one entry. The zoom is
  queued the same way by each step (a held key saves the last), and a new window waits for
  it before it reads the file. `settings.json` is not: see "Where command bodies run" in
  `page-and-shell.md`.

- **External replacement is detected by the shell, keyed on the DbId — never by a
  webview path.** `native_open` pins the bound file's identity (device + inode, from the
  same lookup that enforces the size bound, which follows no link anywhere on the canonical
  bound path: `admit_file`, `fstatat` with `AT_SYMLINK_NOFOLLOW_ANY` on macOS, an
  `O_PATH` descriptor opened with `RESOLVE_NO_SYMLINKS` on Linux 5.6 and later, a handle whose final path
  must be the bound path but for case on Windows) into the sidecar's `SidecarCore`, and hands
  the pin to the sidecar (`--identity=<dev>:<ino>`, or the bind's `identity`). On Unix the
  same lookup is made through the folder the file is in, opened to search only with no link
  followed anywhere on its path (`folder::Folder::open_unlinked`), and the shell keeps that
  folder's descriptor for the sidecar's life (`FolderPin`) and hands its identity on too
  (`--folder=<dev>:<ino>`, the bind's `folder`); on Linux this takes `openat2` (5.6 and
  later). A runtime whose
  `tjs:sqlite` has `pinFolder` (feature-detected; the pinned runtime has it) is handed the
  folder instead, except on macOS (the folder is named by its identity there: opening a
  folder the privacy settings guard, Documents or Desktop, to pin it asks the user for the
  whole folder, where opening the picked file in it does not; measured): the sidecar opens it (by `/.vol/<dev>/<ino>` where that answers, else by
  path), checks it is the one the shell pinned, and pins it, so SQLite reaches the bound path
  and its journals through that descriptor (openat, fstatat, faccessat, unlinkat) and keeps
  the bound path as the name (native-host.js `pinDatabaseFolder`; a folder it cannot open to
  read, or one the runtime does not pin, `pinFolder` answering false, takes the route below:
  native lane `sidecar/opened-file-route/pin-declined-*`). Otherwise, where the system names a
  folder by its identity (macOS volfs: APFS and HFS+) and the runtime's `tjs:sqlite` has
  `pinFolderByIdentity` (feature-detected; the pinned runtime has it), the runtime holds the
  folder by `/.vol/<dev>/<ino>` before the open (native-host.js `databaseOpenPath`,
  `holdFolderByIdentity`; the folder lookup's rules are the ones below): SQLite opens, looks up
  and removes the bound path and its `-wal`, `-shm` and `-journal` through that name, keeps
  the bound path as the name (`PRAGMA database_list`, the journal names), and does not follow
  a link at a name inside the folder (the held names are not resolved, and os_unix.c opens
  every file `O_NOFOLLOW`); its flush of a journal's folder opens the bound folder by its path
  (native lane `sidecar/opened-file-route/first-write-flush/the-folder-is-held-by-its-identity-*`).
  The runtime makes no call on the folder's identity name alone (only the lookup does, as on
  the route below) and picks each database's locking from a statfs of its own name under it,
  as SQLite does for a database opened at that name: none on a read-only volume, POSIX locks
  otherwise. A refused hold (logged) takes the next route. A folder on the bound path renamed,
  or swapped for a link to another folder, after the open or between the shell's pin and the
  open, sends neither a read nor a journal there (native lane `sidecar/journal-folder/*`, which
  runs this route on the pinned runtime).
  Otherwise (the pinned runtime comes here only when the hold is refused; native lane
  `sidecar/opened-file-route/first-write-flush/hold-refused/*` forces that refusal on it and
  checks this route's opens), with a runtime whose
  `tjs:sqlite` has `mapFolderFlush` (a runtime without it opens the bound path, as 0.4.1 did:
  native lane `sidecar/opened-file-route/first-write-flush/without-mapfolderflush-*`), where the system
  names a folder by its identity (macOS volfs: APFS and HFS+), the sidecar opens the database as
  `/.vol/<dev>/<ino>/<name>` (native-host.js `databaseOpenPath`, with opened-file.js
  `folderByIdentity`'s rules: EACCES or another folder there refuses the open, every other
  failure opens the bound path; a lookup that found the folder is kept while opens through
  it succeed, `folderIdentityLookup`, and each open is still made and checked). SQLite keeps that name (it resolves each component and finds
  no link) and names the `-wal`, `-shm` and `-journal` after it, so a folder on the bound
  path renamed, or swapped for a link to another folder, after the open sends none of them
  there: native lane `sidecar/journal-folder/*` on a runtime without `pinFolderByIdentity` (a read during such a swap gets the picked
  rows, not the other folder's `-wal`; a write transaction's journal stays in the pinned
  folder). Locking is SQLite's usual one on the same files, so another program using the
  ordinary path shares it, WAL included (measured). SQLite flushes the folder of a journal
  it has just made by opening the folder by name, read-only; on this route that flush opens
  the bound folder by its path (`mapFolderFlush`), as for a database opened at the bound path, and
  never the identity name (native-host.js `databaseOpenPath`; native lane
  `sidecar/opened-file-route/first-write-flush/*`, which records the sidecar's opens).
  The console's `PRAGMA database_list`
  shows that name. The sidecar opens the database without creating it (`create: false`)
  and, before any statement reads the file, refuses with `ERR_NATIVE_FILE_CHANGED` unless
  the file SQLite opened is the pinned one (`opened-file.js`), and unless SQLite kept the
  name it was handed (`PRAGMA database_list`,
  `assertOpenedAtItsName`): a file or folder link swapped in for the open and back after it,
  the pinned file hard-linked as another database's `-wal`, or a link at the file's name to a
  second name of the pinned file, cannot bind the session elsewhere (native lane
  `sidecar/opened-file/*`). The sidecar asks the runtime's `tjs:sqlite` `Database#mainFileIdentity` which file SQLite's
  own descriptor holds (an `fstat` of that descriptor) and opens nothing for the check
  (`openNamedFile`; native lane `sidecar/opened-file-route/*` records every file the sidecar
  opens itself during an open). The runtime must have it: the build refuses a runtime binary
  that does not name it (`viewer/scripts/build.mjs` `assertRuntimeNamesOpenedFile`, a byte
  search, so it holds for every target), the native lane requires it
  (`sidecar/runtime/names-the-file-sqlite-opened`), and an open on a runtime without it is
  `ERR_NATIVE_FILE_UNCHECKED`, never passed. Ordinary concurrent opens all open
  (`sidecar/opened-file/concurrent-opens-all-open`). The open of a file that stopped answering
  (`worker.js` `openAgain`) is held to all of this (native lane `file-away/opened-file/*`). On Windows,
  where the sidecar gets no pin to compare, the shell's handle on the file is what proves that an open
  reached it (`PinHold`, below). The sidecar also compares that open with the first one, by a `stat`
  of the bound path behind each (`assertSameFileAsFirst`; unit-tested, not run on a drive that went):
  a second look at the name, not at the file SQLite has.
  SQLite opens the database's `-wal`, `-shm` and `-journal` BY NAME later (a rollback
  database looks for a `-wal` at the start of every read and keeps the one it finds; a write
  transaction creates its `-journal`), so after every answer, before the page sees it, the
  shell audits the files the sidecar holds (`assert_holds_only_its_files`, in `rpc_awaited`,
  `page_awaited` and the export, before the identity re-`stat`): each regular file open in
  it must be the pinned database, the database's own `-wal`, `-shm` or `-journal` with one
  name, as a lookup that follows no link finds it in the pinned folder, through the
  descriptor the shell holds (`SidecarCore::own_log`; beside the bound path where no folder
  is pinned), or with one name more when that is its 8.3 short name on an NTFS volume, which
  ntfs-3g counts as a name of the file (`Folder::has_only_a_short_name_more`: the attribute
  `system.ntfs_dos_name`, read through a descriptor on the log, gives another name than the
  log's own, which leads in the pinned folder to the same file, of two names in all; any
  further name, or a second one that is not that, stays refused), one of SQLite's
  own temporary files (no name left, the user's, mode 0600: os_unix.c's delete-on-close
  files, as with `temp_store = FILE`; a volume that shows them otherwise, FAT32 or an NFS or
  CIFS mount, is not given them: `sidecar_env` makes such a file once per app run in the
  folder SQLite would take, TMPDIR or a system one, judges it by the same rule
  (`HeldFile::is_temporary_of`), and where it fails hands every sidecar the first of the
  staging root's folders that passes as its TMPDIR; otherwise TMPDIR stays the user's), a file the sidecar held when the shell started it
  (inherited: a library in the shell can open one without close-on-exec; read before the
  sidecar is registered, so before it opens any database), the session's journal once an
  audit found it so (`SidecarCore::own_logs`: by identity for as long as the sidecar holds
  it, whatever another program does to its name, since the edits are in the database file at
  the commit; a `-wal` or `-shm` found so may be given more names but is refused once it is
  not at its own, where a commit into it would be lost;
  `live_a_session_whose_journal_is_deleted_moved_or_linked_still_saves`), or, while an
  export runs, the file it writes in that export's own staging folder and the journal VACUUM INTO keeps
  beside it (`export`, `export-journal`; on the held route the export's own name and that
  name's `-journal` in dest's folder), each with one name, as a lookup through the
  folder's descriptor finds them (`SidecarCore::exporting`: from before the export
  frame is sent until its answer, which the sidecar sends after closing them; a timed-out
  export's until its late answer or the reap). Without that, an answer audited while an
  export queued behind it ran killed the sidecar (5 of 20 database exports, measured),
  and so did a tab closed during an export; a close now shuts it down as before
  (`live_an_export_in_flight_keeps_its_files_through_the_audit`,
  `the_audit_admits_an_exports_own_files_only_while_it_runs`). macOS reads them with
  `proc_pidfdinfo`, Linux through `/proc/<pid>/fd` (run on Ubuntu 24.04, kernel 6.8: the cargo
  and live-sidecar tests and the native lane pass). A sidecar whose list cannot be read when it
  starts (a ptrace or security-module setup that keeps the shell out of its child's
  descriptors) is not used: its handshake refuses it before its DbId exists, as
  `ERR_NATIVE_UNAVAILABLE`, and the page opens the database in the WebAssembly engine, whose
  own size refusal then applies
  (`a_sidecar_whose_files_cannot_be_listed_at_its_start_is_not_used`). A list that read at the
  start and cannot be read later refuses each answer as `ERR_NATIVE_FILE_UNCHECKED` without
  retiring anything (a write applied before such an answer is reported as failed and stays in
  the session's transaction): the system changed under a running session, and admitting
  answers unread would switch the audit off for it. A descriptor whose volume was unmounted
  under it reaches no file any more, also once the volume is back, and is not among the files
  held: macOS says ENOENT of it, while a deleted file that is still open answers (both
  measured). A held file on the database's own volume whose names cannot be looked up because
  that volume does not answer (`drive_is_silent`, `Foreign::unanswered`: EIO, ESTALE, a
  timeout; no other failure) refuses the answer as `ERR_NATIVE_FILE_UNCHECKED` and stops
  nothing; at a close that sidecar is killed like any that holds a foreign file
  (`the_audit_stops_no_sidecar_for_a_drive_that_does_not_answer`). A sidecar holding
  anything else is KILLED, not shut down (on stdin EOF it closes its connection, and SQLite's
  close of a WAL connection checkpoints the `-wal` it holds into the database file and
  deletes the log by name: from SQLite's source), and the answer is refused with
  `ERR_NATIVE_FILE_CHANGED`; a close audits the same first (`shutdown_handle`), for an answer
  the shell stopped waiting for (`RPC_TIMEOUT`) or a call in flight. So an answer reaches the
  page only from a sidecar whose open files are the ones listed above.
  Measured: 6.5-7.5 us an answer for a WAL database's sidecar (debug build, macOS).
  `live_a_session_caught_holding_another_databases_logs_is_stopped` holds this. Windows cannot ask that of a process, so there the shell keeps
  a handle on the file (`PinHold`), first the one the pin was read from, shared read and write but not
  delete as SQLite's own is, while the sidecar is registered: the file cannot be renamed or deleted, nor
  a folder above it renamed (measured on NTFS, Windows 11 build 26200), before the sidecar's open has it.
  **Each frame on which the sidecar may open the file goes under a handle taken for it**
  (`OPENING_METHODS`: `initializeDatabase`, Refresh From Disk's too, and `restoreUnsavedChanges`), by the
  lookup and checks of the first open (`submit_opening`, `hold_anew`). A handle dies with its drive and
  stays dead once the drive is back (measured with disk images on macOS, HFS+ and exFAT), so the one of an
  earlier open says nothing of a later one, and none is asked whether it does:
  - before: the file at the path must be the pinned one, or the call is `ERR_NATIVE_FILE_CHANGED`. Where
    it cannot be opened, or a link leads to it, the call is `ERR_NATIVE_FILE_UNREACHABLE`. Either way
    nothing is sent, and the sidecar keeps the unsaved changes. `maxFileSize` is not asked: it is for
    opening a database, and this one may have grown past it by its own edits;
  - after: that handle has to answer once more, with the pinned identity and the path (`assert_held_through`). One
    that does was alive all along, and held the name for whatever the sidecar opened meanwhile. That says nothing of a
    connection that stayed, so the sidecar says beside the content of its answer what became of it in the frame
    (`connection`: `new`, `none` or `kept`; `native-host.js` `withConnectionWord`, from what `createNativeEngine` did, also
    where the call failed before the worker saw it). One that stayed is believed only if it was before the frame; no word
    counts as `kept`. Where the handle does not answer, the connection is not believed or the call was never answered,
    the page gets `ERR_NATIVE_FILE_UNREACHABLE`, the sidecar's own refusal or the timeout, and nothing is queued from
    then on (`submit_with`) but another such frame and the console's stop. A restore then carries the shell's
    `openAgain`, on which the sidecar opens the file again however well its connection answers. The host asks for
    the restore again, including on a clean tab (`engines.md`, `retryOpening`). After a Refresh on a clean tab
    that the shell could not confirm, the next call first asks for a ping. If the shell still refuses ordinary
    calls the host repeats the open on the same bound path, with the same checks.

  `the_sidecar_opens_its_file_only_under_a_handle_taken_for_that`,
  `an_answer_vouches_for_no_connection_that_stayed_and_was_not_known` and the test behind them hold this on every
  system, the lane's `file-away/the answer to an open or a restore` the sidecar's word, `a_later_open_takes_the_file_at_its_own_path_and_holds_its_folders` with the handles of Windows,
  `live_unsaved_changes_are_put_back_once_their_drive_is_back` with a real sidecar on macOS. Every
  `native_rpc`/`native_read_page` re-`stat`s the bound path BEFORE forwarding and AFTER the answer (an export
  once, before its dialog) and refuses with `ERR_NATIVE_FILE_CHANGED` on a mismatch, so a sidecar whose
  descriptor points at an orphaned inode (atomic rename over the path, move, delete)
  never executes another statement a request sends — least of all a COMMIT the user
  would see reported as saved. The page retires the database on that refusal and offers Reload Database;
  a refused `initializeDatabase` retires nothing, since the open or reload that sent it falls
  back to WebAssembly. Refresh From Disk, whose `ROLLBACK` or `initializeDatabase` may be the first to
  meet that refusal, retires the database and opens the new file at once (`refreshFile`), as it does
  when another program has the file locked (`engines.md`, `openNotice`).
  A look BEFORE a call that fails is that change only when the file is gone from its name or
  something else is there (`unsent_error`, on `says_gone` as in `save_database`). Any other failure
  (a folder that cannot be searched for now) says nothing of the file: the call is refused as
  `ERR_NATIVE_FILE_UNREACHABLE`, the sidecar never sees it, and nothing is retired, so the session
  keeps its unsaved edits and the next call looks again
  (`a_file_that_cannot_be_looked_at_refuses_the_call_and_keeps_the_session`). When the shell can send ordinary
  calls again, the host first asks the sidecar to read the file through its own handle (`engines.md`,
  `retryOpening`). The path may be back while that handle is still dead.
  **A name that is not found says that the file is gone only while the folder it was opened in is
  still at its path** (`FolderMark`, pinned at the open by the lookup that pins the file;
  `FolderMark::judge`). With that folder gone or another one there, the drive was pulled out, the
  share is away or the folder was moved, and nobody knows about the file:
  - the file deleted, moved or replaced in its folder: changed;
  - the folder gone, or another one at its path without that name (the mount point an unmount
    leaves empty): unreachable, and the calls go on once the folder is back;
  - another file under the name, whichever folder is there: changed
    (`a_file_whose_folder_is_away_is_not_gone`).

  So a folder the user renames, moves or deletes is unreachable too: its unsaved edits stay in the
  session and can be saved once it is put back under its name. Before, each of these retired the
  database with its edits. A database whose drive is mounted at another path is unreachable at the
  old one: nothing follows the drive there.
  Device and inode tell two files apart only while both volumes are there. Once one is unmounted
  macOS gives its device number to the next, and a stick or an image attached in its place had the
  device and inode numbers of the file and of its folder on HFS+, APFS, exFAT and FAT (4 of 4,
  measured). So the mark also holds the volume's UUID (`folder::Folder::volume`; for a share, its
  type and what it is mounted from). The shell's descriptor on the folder dies with the volume; the
  next look then holds the folder anew, and only if it is the same one on the same volume
  (`FolderPin::held`), else the file has changed
  (`live_a_drive_pulled_out_is_away_until_the_same_one_is_back`, with disk images). The sidecar's
  connection stays dead all the same: `restoreUnsavedChanges` opens the file again, by the same path,
  pins and checks as the first open (`engines.md`, A file that stopped answering;
  `live_unsaved_changes_are_put_back_once_their_drive_is_back`). A volume that
  gives no UUID (UDF) has changed once it was away, and a block-for-block copy of a drive cannot be
  told from it. On Linux the held descriptor keeps the device number from another volume, so a
  drive that comes back does so under another number, or its FAT inode numbers are new, and its file
  is told as changed (from the kernel's rules, not measured). On Windows the identity holds the volume's
  serial number, and the folder's is pinned beside the file's. Not measured: SMB and NFS shares
  that go away on macOS, and a drive pulled out on Windows or Linux. The page takes it as a call
  that did not run (`fileUnreachable`): it asks the engine nothing about it, and an auto-commit that
  meets it leaves the change unsaved with a notice. A Refresh From Disk that meets it leaves the
  database as it was, or, when its `ROLLBACK` went through first, reloads it as a retired one, which it
  stays beside Reload Database when the file cannot be opened. A look AFTER an answer that fails
  so lets the answer stand (`assert_file_current`, `says_changed`): the statement ran, and a refusal would cost every
  unsaved edit, or call a Save that went through a loss. The next call looks before it is sent.
  A network drive that went away need not fail either look: over SMB on Linux both went on answering
  while SQLite's reads failed (cifs 3.1.1, soft mount, the server stopped); SQLite then ends the session itself
  (`engines.md`, `sessionsLost`).
  Device + inode ONLY: size and mtime change on every ordinary SQLite write (another
  process's DML, a WAL checkpoint, VACUUM), none of which orphan the handle. The WASM
  lane is the opposite by design: it holds a SNAPSHOT, so `read_database_bytes` records
  the descriptor's full generation (dev, ino, size, mtime, ctime) per window
  (`GenerationRecord`; a Save or Save As adoption records what it wrote, as no read's). The
  record is kept under the path the page asked with, and holds the canonical path that led to
  then: a save asks with the same path, and finds what was read or written under it wherever a
  folder link on the path leads now. `save_database` refuses (`ERR_FILE_CHANGED`) unless the path leads to that same
  file (`a_save_writes_only_over_the_file_its_database_was_read_from`; one file open under two
  spellings: `a_save_under_another_spelling_of_the_file_does_not_undo_the_last`) and the file
  is still exactly that generation — writing a stale image back would discard another writer's changes — or
  differs from it in its times alone and still holds the bytes it describes, the VS Code
  host's rule for ctime, here for mtime as well: a change to the metadata alone (an extended
  attribute, which LaunchServices writes on each open it delivers; a permission) moves
  ctime, and a CIFS client that closes a saved file up to a second after the save moves
  both, with nothing written; so each record also carries the
  digest of its bytes (`ContentDigest`: SHA-256 over 1 MiB pieces on up to 8 threads, 2.7 ms
  for 57 MiB, in the read's and the save's own blocking body) taken of the very bytes the read
  handed the page or the
  Save or Save As adoption wrote, never of the file afterwards: a hash taken after the command
  answered missed every metadata change that came first and, within one tick of a coarse
  clock, hashed a write the read never saw. A difference in the times alone passes when the
  file hashes the same through a descriptor whose generation held (`holds_recorded_bytes`,
  which `database_unchanged` applies too), read again at most `RECORDED_BYTES_READS` times
  in all while the times still move; the record then takes the new generation. An equal
  generation is checked by the bytes as well where the record was taken within
  `COARSE_TICK` (10 s: FAT32's 2, and room for a server's clock) of a write time in whole
  seconds, since a volume that keeps such times can give a later write the same one
  (`GenerationRecord::tick_open`); a volume with finer times reads nothing for it
  (`an_untouched_file_is_not_read_again_where_its_times_answer`). So is a save after one
  that found, when it recorded the file at the path, another file, size or write time than
  the written file had right before the rename (`Published`, `record_written`; taken from the
  descriptor on Unix, and on Windows from the closed temp file opened again, since the write
  time settles at the close): another program wrote the new file at once, or the folder was
  moved while it was written and the path names another
  (`a_write_between_the_rename_and_the_record_of_a_save_is_found_by_the_next`). The
  connection is not retired there; Export, then Refresh From Disk, are the remedies. Only a file gone
  from its name, or something other than a file there, is said to have changed when the look
  at it fails (`unlooked_error`, on the `io::Error`): a sharing violation on Windows (a
  program that opened the file sharing it with no one) is that program's hold, in the words
  of `held_open_error`, and any other failure is `ERR_FILE_UNCHECKED`, since the advice to
  reload would drop the edits for a file nobody changed. On Windows a network share that
  cannot be reached is one of those, though Rust calls it `NotFound` (`gone`): only
  ERROR_FILE_NOT_FOUND and ERROR_PATH_NOT_FOUND can mean a file that is gone, and then, as on
  every system and for the native engine, the folder decides: the record holds the one the file
  was in (`GenerationRecord::folder`, `judged`), and with that gone or replaced the save is
  `ERR_FILE_UNCHECKED` and goes through once it is back
  (`a_save_whose_folder_is_away_does_not_call_the_file_changed`,
  `a_windows_drive_or_share_that_is_away_does_not_say_the_file_is_gone`, which lists Microsoft's
  codes). That holds for every look of a save:
  the generation, the bytes behind times that moved, and the one for a write lock right before
  the rename. The log check that comes before that one has its own words
  (`ERR_DATABASE_LOG_UNCHECKED`). A look that fails right after a save (`record_written`) records the file as the
  write left it, where the record before had it if the path cannot be resolved by then, and the next save goes by its bytes. `database_unchanged` answers false
  for one, and the page's read then says why
  (`a_save_that_cannot_look_at_the_file_does_not_call_it_changed`,
  `a_save_names_a_program_that_shares_the_file_with_no_one` on Windows). A WAL writer
  changes only its `-wal` until it checkpoints, which no generation sees, so the WASM
  read and save also refuse a file with a log beside it (`log_beside`: a `-wal` holding
  frames, another process's WAL-mode connection — its shared lock on byte 128 of the
  `-shm`, which a TRUNCATE checkpoint's empty `-wal` cannot show, or in EXCLUSIVE
  locking mode, which keeps no `-shm`, a write lock on SQLite's shared byte range of
  the main file (`0x40000002`, 510 bytes) under a header whose version bytes say WAL —
  or a journal whose
  header still has the magic; every log is opened without blocking and judged by its
  descriptor), and `destination_refusal` refuses the same beside a Save As or export
  destination's own name (`log_beside_destination`: the write replaces a link rather
  than follow it): SQLite applies such a log to whatever file is next opened under that
  name. The logs are looked for where SQLite names them: beside the canonical path on
  Unix, beside the absolute path as given on Windows (`GetFullPathNameW`, which resolves
  no link; `canonicalize` fails outright on some Windows volumes), and for a Windows
  read through a file link beside its target as well, where a program that opened the
  target by its own name keeps them (the read takes the target's bytes either way). Only NotFound means "no log": a log that exists but cannot be opened, a main
  file that exists but cannot be opened for its lock probe, or (Unix) a destination
  folder that cannot be resolved refuses as unchecked (`ERR_DATABASE_LOG_UNCHECKED`,
  `ERR_DESTINATION_UNCHECKED`) wherever SQLite would read it (on the WASM read and save
  a file whose location cannot be resolved is refused first, as `ERR_FILE_UNRESOLVABLE`); where sqlite3 3.54.1
  ignores one (an empty `-wal` or `-journal`, or a `-shm` beside no non-empty `-wal`,
  under a rollback header) it passes
  (`a_log_that_cannot_be_opened_is_judged_as_sqlite_judges_it`). A lock query the volume
  itself cannot answer is different: a failed `F_GETLK`, or a `LockFileEx` try that fails
  with anything but a lock violation (logged on stderr), reads as "no lock held", because
  SQLite needs those same locks to run a connection there, so no WAL-mode or EXCLUSIVE
  connection can be holding one. The read takes none of SQLite's locks, so another program's
  transaction can change the file under it. With the bytes in, it looks again
  (`written_while_read`): for a log beside the file, then at the length and write time of the
  descriptor, in that order, since a transaction keeps its journal until its last page is in
  the file. If either shows a write, the bytes may be part of one state and part of the next:
  the page never gets them, and the file is read again after `DATABASE_READ_PAUSE`, looked at
  `DATABASE_READS` times in all and no more once `DATABASE_READS_WITHIN` has passed. Then the
  open, reopen or Refresh From Disk is refused, with the log's sentence or as
  `ERR_DATABASE_LOCKED`, and the record stays that of the last read the page was handed. A
  change time alone is no write, and a file nobody writes is read once
  (`a_database_written_while_it_is_read_is_read_again`,
  `a_database_that_is_written_all_the_time_is_refused_in_words`). A save asks more than a
  read: a program inside a transaction that writes, or one that keeps a rollback-journal file in EXCLUSIVE locking
  mode, leaves a file that can be read, but the save puts a new file at the name and what
  that program commits goes to the old one. So right before the rename, with the image
  written and flushed, the save (`write_over_database`) looks again for a log beside the
  file (`snapshot_refusal`: a program that opened a WAL-mode database meanwhile writes only
  its log, and leaves the file and its generation as they were), then for any write lock on
  SQLite's lock bytes (RESERVED, PENDING, EXCLUSIVE; `write_lock_refusal`,
  `ERR_DATABASE_LOCKED`; Windows leaves PENDING out, which a reader takes for a moment) and
  then at the generation once more, for a program that wrote the file and committed. Those looks
  go by the path. The last one is in the folder the save writes in: what is at the name there,
  looked up without following a link, has to be the file the record names (device and inode, or
  volume and file id; `assert_replaces`,
  `a_save_replaces_only_the_recorded_file_in_the_folder_it_opened`), else the save is refused as for
  a changed file. On Unix that
  folder is the open descriptor; on Windows the save holds it as the pinned export does and
  writes by the path the system resolves from the handle (`hold_save_folder`), or by its path as
  given on a network share and where the folder cannot be held. Save As, exports and the shell's
  own files replace what is at the name. The save holds no lock itself, so a write begun between
  that look and the rename is not seen. Windows
  replaces no file another program has open without sharing its deletion, as SQLite opens a
  database, even one that only reads it: there the rename fails, and the save says so
  (`in_place_write_error`, `windows_security::held_open`, `held_open_error`), also as `ERR_DATABASE_LOCKED`.
  Export and Save As still go ahead. `a_save_is_refused_while_another_program_writes_the_file` holds this.

- **A file this process may not write opens read-only on both engines.** The native engine
  finds out from SQLite. For WebAssembly, which holds a copy, the page asks the shell beside
  every read, and beside every reopen from a kept image, which reads nothing
  (`database_writable`, bridge `databaseWritable`; `desktop-host.js` `writeAccess`): never
  after the read, so it adds no wait. The command checks the session allowlist, then opens the
  file where the read does (`picked_location`, `open_unlinked`) for writing, which changes
  nothing in it (`cannot_be_written`). Only a refusal of permission or a read-only volume
  counts; a sharing violation or any other failure answers "writable" and is left to the read
  or the save to report, and so are a bridge without the method and a failed call. The same
  check runs in `save_database` before the write (`read_only_refusal`: the file became
  read-only while it was open; the edits stay), and in a Save As that would keep the database
  at an existing read-only file (`adoption_refusal`), both as `ERR_FILE_READ_ONLY`. A plain
  export over such a file is not checked: the user picked it in the system's dialog and the
  database does not stay there. A folder that cannot be written is found only by the save,
  which then writes nothing. No database is opened by a link to it (`real_file`, above), but
  one can be put at an open database's name. The native engine binds no such path
  (`resolve_bound_path`), and the WebAssembly save refuses it as a changed file, since the path
  leads to another one than it did. The save's own look for a link (`read_only_refusal`: it
  would put a new file in place of the link and leave the file it leads to as it was) is
  behind that, for a path whose route could not be worked out
  (`a_link_put_at_an_open_databases_name_is_not_saved_over`).
  `a_read_only_file_is_known_before_an_edit_and_never_replaced_in_place` and
  `wasm_reopen.test.ts` hold this.

- **A WebAssembly reopen of an unchanged file opens the bytes its read took**
  (`database_unchanged`, bridge `databaseUnchanged`; desktop-host.js `keptImages`,
  `src/core/file-image.ts`). The worker keeps the bytes `read_database_bytes` handed the open
  (sql.js opens a copy) and hands them back by transfer, on its own channel, at a close with
  nothing unsaved and no transaction open; the page keeps them for the path as it opened it.
  A reopen of that path asks the shell first. `database_unchanged` runs the read's own gate
  (`admit_database_read`, which `read_database_bytes` runs too: the session allowlist, then
  `admit_wasm_read` (another window's hold, a log beside the file, a location the volume will
  not resolve, this window's provisional hold), then the descriptor open and the size bound),
  so it refuses what the read refuses, with the read's sentence, and takes the same hold; then
  it answers true only when this window's record for the file is a READ of the path spelled
  exactly as asked, at the generation the file has now (or by the bytes the read took, where
  the times alone do not answer: `still_recorded`). A Save or Save As adoption since, a
  read through another spelling of the file, another program's or window's write, a
  replacement, or no record (never read here; a new window) is false, and the page reads the
  file as before; so is any refusal and a bridge without the method. One bit, which the read
  already gives the page: no contents, generation or path. The reopened database is a new
  connection (`initializeDatabase` on the kept bytes, in whichever worker the open takes): no
  TEMP objects, history, pragmas, console state or stop words carry over. Memory: one image at
  most 64 MiB and 128 MiB a window, open and closed together (the oldest closed one goes
  first; past that an open keeps none), held by the worker while the database is open (one
  more copy of the file: this sql.js build exports no exact copy of what it holds, since its
  `export()` is a backup into a new file with a rewritten header (change counter, schema
  cookie, version fields) and it has neither the `sqlite_dbpage` table nor its filesystem to
  read the file through, and no header check proves an image unwritten: a journal_mode=OFF
  write rolled back keeps its changes with no commit) and by the page for 5 minutes after the
  close; a close with a call or console run in flight on the database takes nothing, and
  otherwise waits at most 250 ms for the worker to hand it back. Dropped when the path
  is read, opened or saved again, by a Refresh From Disk before its read (that read's record is not of
  this image). Opens in flight count against the budget from their admission
  (`imageHolders`), so a Finder multi-selection cannot exceed it. In the shipped app the kept
  bytes serve every reopen that reaches the WebAssembly engine: the native engine is absent or
  its open fails, or it hands an FTS3/FTS4 file over (`wasmEntryForMissingModules`); a file
  that stays native keeps nothing. `whether_a_database_is_unchanged_is_asked_behind_the_reads_own_gate`,
  `a_database_is_unchanged_only_for_this_windows_read_of_it_under_the_same_spelling` and
  `wasm_reopen.test.ts` hold this.

- **maxFileSize is the shell's to enforce, on BOTH engines.** `native_open` (before
  spawning) and `read_database_bytes` (on the open descriptor, before allocating) take
  the page's bound and refuse with one `ERR_FILE_TOO_LARGE` sentence; the host never
  falls back to WASM past it (a user-selected limit that changing engine cannot lift —
  the VS Code host refuses before choosing an engine for the same reason). The desktop's
  default is the setting's ceiling, 4000 MiB, not the extension's 200: the primary engine
  maps the file, so a 400 MiB database is the flagship case (smoke 37). 0 = unlimited.
