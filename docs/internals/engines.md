# Engines, SQLite versions and undo history

The native sidecar and the WebAssembly worker: sessions, key order, reads and writes, and what the engine keeps for undo.

## Engine

- Engine: native `tjs` sidecar first, with a sql.js WASM worker fallback. Both keep
  edits pending until Save; natively in one session transaction, which a change's own frame
  asks the sidecar to open when none is open (`inSession`, `native-host.js` `dispatchFrame`), so a
  console ROLLBACK, Stop and discard or a Save's COMMIT queued ahead of it cannot put it on the file
  before Save. While such a frame, a console run or a restore is served, the connection refuses every statement that
  writes once the transaction is gone and no statement asked for that (`sqljs-shim.js` `holdSession`): SQLite can end
  it at a failure that is caught on purpose (the column probe's, a clean-up's), and what ran after it would be on the
  file at once. For the same reason a console frame opens one the same way (`runConsoleInFrame`; the page always asks, since it takes the
  session for open until a Save's COMMIT is answered) and commits only a transaction that holds nothing unsaved: the one it
  began, or one a script left open after it had ended the session itself. A script that ends the
  session itself (its `COMMIT`, `END` or `ROLLBACK`) has it opened again before its next change (`worker.js`
  `openSessionAgain`), which waits for Save like any console change; what counts as one is a list
  (`src/core/console-session.ts`, which reads a pragma's name, in quotes too, for this and for what counts as unsaved).
  Where no counter sees what a pragma sets in the file's header (`auto_vacuum` between FULL and INCREMENTAL,
  `default_cache_size`, which only the WebAssembly engine has, and the first page any of them gives an empty file), its
  value is read before the statement compiles and after it ran (`headerMeasure`, `trackConsoleTransaction`): a value the
  file has already is no change. SQLite holds a new `auto_vacuum` value past a `ROLLBACK TO` and a failure, and its `COMMIT` goes
  by it, so until that transaction ends each such pragma counts as a change, and a `ROLLBACK TO` behind one leaves the run
  unsaved (`autoVacuumInDoubt`). Everything else right behind that `COMMIT` or `ROLLBACK` runs in autocommit, as it is
  written, and a change that left nothing in the session ends it at once (`endUnusedSession`). So no run leaves a
  transaction that it opened, or that a script opened behind its own end of the session, open with nothing unsaved in it,
  and with it a lock: a `BEGIN` or `SAVEPOINT` left there is gone for the next run. A program that reads a rollback-journal file refuses
  the `COMMIT` that ends one: it is rolled back then, TEMP with it (`endUnusedTransaction`), and the refusal is the
  error of the statement, or of the run where the frame ends it (`commitError`, `desktop-host.js` `withCommitRefused`),
  beside the results so far. A run refused before its first statement leaves nothing open either. After a
  write in the same run, statements that cannot run in an open transaction (`VACUUM`, `BEGIN`, some pragmas) are refused
  or have no effect, as in a run that starts with that write: they belong right behind a `COMMIT`. A `page_size`, or an
  `auto_vacuum` that only a `VACUUM` brings about, is no such write, and the `VACUUM` behind it runs. SQLite ignores
  `PRAGMA foreign_keys` without a word in any open transaction, the session's or, on WebAssembly, the user's own
  `BEGIN`: the run then says so in its `notice` (`worker.js` `ignoredForeignKeysNotice`), judged by the value after the
  statement against the one asked for (`src/core/foreign-keys-pragma.ts`). Natively it names Configuration as the way,
  which refuses while something is unsaved, never a `COMMIT`, which would save that. When such a script fails or is stopped,
  its answer says whether what it changed since was taken back (`rolledBackLater`), and the host says what was kept
  (`desktop-host.js` `changedAfterOwnEnd`). The WebAssembly engine has no session, and opens none. SQLite ends the whole
  transaction with some failures (`SQLITE_FULL`, `SQLITE_IOERR`), so a refused change and a refused
  `COMMIT` say in their own answer whether one is still open (`refusalNamesSession`): asked after it,
  the engine could answer for the one a change queued behind had opened. A refused change in a transaction
  that holds nothing leaves none open: the sidecar ends it as it answers (`withSessionState`, `worker.js`
  `endEmptyTransaction`) and says that nothing went with it (`heldNothing`, on which the host keeps its
  history), so nothing is held against other programs with nothing for the user to save, and the next
  change starts from the file as it is. It stays open where a change made in it holds work (one undone since
  included, where its undo did not end the transaction), or a console run or a pragma change ran in it.
  An undo or a redo that leaves nothing in the transaction ends it too (`worker.js` `endUndoneTransaction`):
  every entry made, undone or redone in it is back where the transaction found it (`transactionHistory` counts
  them by id), and nothing else ran in it. A console statement that is not a read, a pragma, a schema or view
  change, any other message that is not known to leave nothing (`countsInHistory`), an applied entry that was
  dropped, and an open cell read keep it open. A console read does not, also where it fails or is stopped:
  SQLite refuses its writes (`readRefusingWritesAsync`). Nor does a statement the console explains, which never
  runs. Every other statement counts before it compiles (`runConsole`), also one that changed no row, a pragma
  that only reads and a typed `EXPLAIN`. It is ended by `ROLLBACK`, never `COMMIT`. TEMP goes back with it, so the history of the
  entries made in it, which a redo needs, is written again after, under no more than a read lock while that runs
  (SQLite takes one for `json_each`): from the copy beside the connection (Kept changes, below), up to 64 MiB
  (`MAX_KEPT_HISTORY_BYTES`), or, for an entry the copy lacks, as it was read before, checked value by value against
  what stands there (`engine-history.js` `carryEntries`, `restoreCarried`). A history past the 64 MiB, one the copy
  lacks past `MAX_CARRIED_BYTES` (1 MiB) or `MAX_CARRIED_STEPS` (about 1,600 cells, or 70 rows of 50 columns), or one
  that would not come back exactly, leaves the transaction open and other programs locked out, as an unsaved change does. A history that cannot
  be written again is lost whole, and the answer says so (`historyLost`), on which the host forgets what could
  be redone. The answer's `nativeSession` tells the host that no transaction is open. A change whose failure ended the
  transaction, where they are not put back, says that the unsaved changes before it were discarded with it (`unsavedDiscarded`). The host has
  the page loaded again before it answers, which closes the dialogs, so the page says it in a message that stays,
  with what was typed in the dialog (`unsaved-notice.js` `showChangeFailed`). A change whose answer was lost
  (`ERR_MUTATION_OUTCOME_UNKNOWN`) may have been made, so that message does not call it failed. When the host
  still needs to know whether a transaction is open, it asks once (`probeTxnOpen`). A native `ping` carries
  `nativeSession.open` from SQLite in the same frame and leaves the transaction alone. An edit may be in line
  behind it. A read ahead of the check may be the first to report a loss. Until the answer, even a first change
  or console run with no reply can be among the changes to keep (`checkingChanges`). If the restore has to wait,
  the tab stays marked Edited and the history stops at that change. A statement that meets a damaged page
  (`SQLITE_CORRUPT`) keeps the transaction open, but SQLite then
  refuses its writes and rolls it back at the `COMMIT`: with unsaved changes, that statement's error
  says so (`damageWarning`). A console SELECT still reads the changes, which is why the native column
  probe goes on answering "no columns" there. A Save whose transaction ended
  without committing takes the history back to the last Save at once (`commitEndedTransaction`); a table
  that could not be reloaded then still shows the lost changes, so the next Save repeats the failure until
  it is (`failedCommit`). A `COMMIT` that finds none open while the history holds unsaved changes is a
  failed Save, never "Saved".
  A plain read that meets such a failure takes the unsaved changes with it too, and no change and no Save says so: a
  grid page, a count, an export (its answer goes to the shell), a key-order read between frames, a read whose answer
  came too late. So the sidecar counts the transactions that ended without a frame that may end one
  (`native-host.js` `noteLostSession`; a change that succeeded leaves its transaction open or says that it ended it,
  and a read of `runQuery` ends none, so a loss behind their answers is counted too), and every answer after the first carries the count (`sessionsLost`), a packed
  page and an answer in pieces included (one that only the count would push over the frame limit goes without it, and
  the next one says it: `onlyLostSessionsOver`). The host compares it with what it knows before it settles the call
  (`desktop-host.js` `hearOfLoss`), or a change made next would be recorded beside the lost ones and the Save
  after it, which commits only that one, would say that all are saved. This is the one way a loss is noticed, also where
  the answer names its own, and what the host does then is below (The host and a lost session). A console run may end the transaction itself, so its frame counts only an end no statement of
  it asked for (a failed or an explained statement, a run refused before its first). A statement can lose it as it
  compiles, before it runs: a virtual table is opened then and reads its own tables (`trackConsoleTransaction`
  `settle`). It can also go around a statement that succeeded, at a read of the run's own, including its
  last check of the console mark and the history it dropped. Only after these reads does the run answer.
  Between statements the native worker stops as soon as the transaction disappears without an explicit
  end (`assertContinues`). It checks before a statement can write, including a pragma that acts while it
  compiles. Only after a deliberate end can a later write begin a new transaction in the same run.
  It reports an error and says `rolledBackBy: 'error'` for the first transaction, or `rolledBackLater` for
  changes after the run's own COMMIT or ROLLBACK. The transaction a cell read session's own savepoint began holds no change, so its end is no loss
  (`readBeganSession`); one that ends while the session only sits inside the unsaved changes' transaction is.
  A `COMMIT` that arrives before the host knows waits for recovery (below). A Save waits for what was asked for
  before it, and with the changes lost meanwhile nothing would be unsaved and it would answer "Saved". So a loss that
  was not put back, or only in part, leaves its error on the database (`noteLoss`, `putBack`, `commitEndedTransaction`), and a Save, or the Save before an export, compares
  it with the one it found as it was asked for (`saveToDisk` `loss`, `saveAsked`). The table counts as loaded again only
  when the page says so (`reloadGrid`). Until then, the wait for that answer included, a Save says that the changes are
  gone, whether a read, a change that failed, a console run or its `ROLLBACK` took them (`reloadWithout`,
  `entry.failedCommit`); a tab behind another is read, and the mark taken off, when it comes forward (`activateEntry`). The native lane's `lost-session` cases provoke it: a
  `-wal` cut short under the sidecar. The WebAssembly engine has no session transaction, and its file is in memory.
  A WebAssembly Save writes the image the worker exports, and marks as saved the history as it stood when
  that image was taken (`exportForSave`): a change made while the file is written, or while the user
  picks one, stays unsaved. One image is written at a time (`fileWrite`), so the newest ends in the file.
  The history gets a change only once the engine has answered it, so undo, redo and a Save the user asks
  for wait for the changes and Saves asked for before them, a console run included, and what is asked for
  after an undo or redo waits for it (`desktop-host.js` `takeTurn`, per database). A grid edit reads its
  cell before it asks for the change, and says so first (`host.changeComing`), so they wait for it too.
  So does a console run, which would otherwise be sent ahead of a change that still waits for that read, or for
  its own `BEGIN`. While it waits it is announced as they are (`announceChange`), or a Save asked for after it
  would take its turn first.
  What waited is refused if the database was closed, retired or reloaded meanwhile. Refresh From Disk
  discards every change, so it waits for them as well before it asks, and what is asked for after it waits
  until the engine holds the file again: a WebAssembly Save sent while the file is read would write the old
  image over it, and the shell, which has just recorded that read, would admit it. Opening a retired file
  again takes the same turn, as both bind an engine to the one entry. A tab's close waits for no turn: a
  reload looks after each wait whether its database is still open, and ends what it bound if not
  (`endReloadIfClosed`, `moveCopyToNative`). A Save on every change
  is part of that change and waits for no other.
  The session begins with
  a deferred `BEGIN`, the page's (`desktop-host.js` `ensureSessionTxn`) or the frame's, as on
  0.4.1. Changes asked for at once share the page's one `BEGIN`: with one each, a change asked for between
  two of their answers was sent ahead of the ones still waiting. A change waits for a `BEGIN` on its way even
  where another change's own frame has opened the session. A write by key on a WITHOUT ROWID table first
  reads the table's key order (`worker.js` `primaryKeyOrder`) unless that is kept (below): one
  statement that walks the key's own b-tree in its order and hands each row to the runtime's
  `sqlite_explorer_key_order` (`src/runtime/query-plan.c`, both engines; DIRECTONLY, and it allocates
  nothing outside SQLite's allocator), an aggregate that compares each row with the one before as
  SQLite's `sqlite3MemCompare` does (BINARY in the database's encoding, NOCASE and RTRIM as UTF-8) and
  answers whether one is out of order: 31 ms of CPU a million rows natively, 56 ms in sql.js (a TEXT
  key). The aggregate stands directly over the walk of the key's index, which SQLite steps from its
  first entry to its last (`Rewind`, `Next`; nothing sorts, and the tests hold that plan). Only
  `PRAGMA reverse_unordered_selects` walks a SELECT with no ORDER BY backwards, where a sound table
  reads out of order and one stored backwards in order: `primaryKeyOrderScanSql` reads the pragma, and
  with it on hands the aggregate the rows of a subquery with the key's ORDER BY, as every read did
  before (a coroutine, 47 and 77 ms). A key under
  any other collation is read through a window over the same walk, as before.
  `scripts/test-runtime-sanitizers.mjs` fuzzes the aggregate against that window read under ASan and
  UBSan, `key_order_aggregate.test.ts` in the shipped WebAssembly build. The read waits for the change's first write to main (`keyOrderBeforeWrite`,
  which every such write calls first: worker.js's own and engine-history.js's `beforeMainWrite`),
  so a change refused before it writes (a trigger guard, an oversized cell, a missing row, the undo
  budget) takes no write lock. An ordered write that moves keys makes the TEMP table it
  follows its rows in after that call, which ends a read still part way through on WebAssembly
  (SQLite drops no table beside one): of what can refuse such a change before its first write, only
  a TEMP object a console gave that table's own name (`__sqlx_at`) does so after the lock. At that first write, in a transaction that holds no write
  lock yet, the
  change takes the lock first (`lockBeforeKeyOrderScan`: a `DELETE` whose `WHERE` is false, which
  deletes no row and fires nothing), so another program's commit cannot land between that read and
  the write; it meets a lock another program holds as 0.4.1's write did, at once. Refused, the
  change goes on without it: the read, then the write, which meets the lock as 0.4.1's did (in WAL
  a commit during the read leaves the transaction's snapshot behind and SQLite refuses the write;
  under a rollback journal the read's shared lock keeps every commit out). A read
  by key never takes it. The key order of a WITHOUT ROWID table a page showed (the last four,
  `noteKeyOrderShown`) is also read between requests, once the engine has been idle 100 ms
  (`worker.js` `startKeyOrderBackground`), so that the edit after finds it kept; never on a
  read-only connection nor under `query_only` (which a console can set), where no edit can be made
  (`keyOrderBackgroundCandidate`). Natively it runs
  on the runtime's thread pool with no lock wait (`sqljs-shim.js` `backgroundReadAsync`; the reads
  that choose it run under `runQuietly`, and a read refused with the transaction as it was is no
  failed run); every frame interrupts it and waits for it to stop before it runs (`native-host.js`
  `frameChain`), as does the exit's close; never while an answer transfer is open, nor while a cell
  read session is, whose expiry ends its savepoint on a timer, outside any frame. With no
  transaction open it reads every such table in WAL mode, which `journalModeUnlocked` asks without
  a lock at each start, so a console's `PRAGMA journal_mode` holds from the next start on. Under a
  rollback journal (any other mode, or a mode that cannot be read) a read's shared lock holds another
  program's commit for as long as it reads, so there only the page's word (below) starts one, of the
  table it names, `KEY_ORDER_NOW_STARTS` (3) times a table per connection, counted as each read
  starts (`keyOrderIntent`'s `starts`), and a request that stops that read starts it again as it
  ends (`restartNow`, `restartWord`), within the same count: no first page or idle time starts one,
  and a page that is only viewed holds no lock between its requests. A
  first edit with no such read kept reads the key order itself. Measured on macOS (release builds,
  the 3.55 runtime against 0.4.1's, alternating, 10 runs, load under 5), a program committing every
  5 ms while a page is viewed (its first page, count and two more pages, 1.5 s) had a median 4 commits
  refused at a million rows (0-7; 0.4.1 3, 1-6) and 9 at ten million (8-11; 0.4.1 9, 7-11) with no busy
  timeout, and with a 1 s busy timeout a longest wait of 11 ms (2-65; 0.4.1 13, 3-13) and 49 ms (45-76;
  0.4.1 50, 44-74). The word's read holds such a commit while it runs (a metadata read sent with the
  word answered in 39-41 ms at a million rows, 155-164 ms at four million and 382-390 ms at ten
  million, medians of four series): from the word to Save, with the edit 300 ms after the word,
  that program had 18 commits refused at a million rows (15-26; 0.4.1 4, 2-6), 45 at four million
  (42-94; 0.4.1 4, 2-6) and 100 at ten million (96-200; 0.4.1 4, 2-6), and with a 1 s busy timeout a
  longest wait of 76 ms (71-103; 0.4.1 28, 23-47), 219 ms (169-229; 0.4.1 27, 24-47) and 402 ms
  (392-1049; 0.4.1 28, 23-48); 0.4.1 read no key order. An edit sent during the word's read waits for
  it to end (its metadata read joins it, below): with no other program writing, an edit sent at the
  word was done 47 ms after it at a million rows (42-83; 0.4.1 11.5, 7-16), 161 ms at four million
  (154-185; 0.4.1 6) and 391 ms at ten million (360-413; 0.4.1 7); sent 100 ms after the word, 5 ms
  (0.4.1 7), 60 ms (0.4.1 6) and 295 ms (0.4.1 6); 300 ms after, 5, 5 and 87 ms (0.4.1 5 each); 1 s
  after, 5.6, 6.7 and 6.4 ms (0.4.1 5.5, 5.9 and 5.2; at ten million one run in ten took 535 ms, the
  metadata read sent with its word 1,528 ms, and the 100 ms series ran to 1,346 ms). Those are 0.5.0's
  figures. Since the aggregate stands directly over the walk (0.5.1), the edit sent at the word took 30,
  107 and 263 ms at one, four and ten million rows against 0.5.0's 39, 144 and 357, sent 100 ms after it
  4, 5 and 159 ms against 4, 42 and 252, and 300 ms after it 9, 5 and 4 ms against 9, 4 and 54 (the
  host and the sidecar outside the app, rollback journal, medians of 10 alternating runs, load under 4). In a
  transaction that holds work it runs in either mode. On WebAssembly, in a worker holding the page's
  pending word (below), a table's first
  `KEY_ORDER_NOW_STARTS` reads are the edit's own statement, stepped once under a progress handler
  that stops it as soon as the page has posted a message that does not join it (`keyOrderAggregateSlice`; a statement that
  only reads ends with the transaction as it was; a write by key, or a read of a cell's metadata by key,
  of the table it reads joins it: the page marks such a message as it counts it, `countPendingMessage`,
  from `KEY_ORDER_JOINING_WRITES` and `KEY_ORDER_JOINING_READS`, which a unit test holds to
  `keyOrderReadJoinedBy`): the message goes first, and the read starts again
  from the beginning as it ends while the table has starts left (`restartNow`). Otherwise it is one statement (the window read, which answers between rows) stepped between messages in slices of at most 50 ms, one
  slice set at a time (`scheduleKeyOrderSlice`), that yields at once to a message the page has
  posted: the page counts each message it posts to a worker on that worker's pending word
  (`desktop-host.js` `postToWorker`; three words of the console stop's shared memory,
  `PENDING_WORD_LENGTH`, handed over on their own channel, `PENDING_WORD_CHANNEL`, once the worker's
  check found that memory shared, and given back when the worker is terminated: 64 a window), the
  worker counts each off as it arrives, and the slice reads the word between steps of 64 rows
  (`KEY_ORDER_HEARTBEAT_ROWS`). The words carry that count, how many of those messages join the read,
  and a tag of the table the read reads (`keyOrderTableTag`; two tables with one tag only make such a
  message wait for that read), which the worker writes while it steps one: whatever the page writes
  there makes the read yield or step on. Without a word (memory not
  shared, the words used up, or a count found wrong) the slices are 0.25 ms, each posted on a
  MessageChannel of the worker's own (`keyOrderSliceChannel`) rather than set on a timer, which a
  worker holds about 6 ms once timers nest (a worker with no MessageChannel steps 1 ms on timers);
  after 50 ms of posted slices one is set on a timer (`KEY_ORDER_POSTED_RUN_MS`), so a host that runs
  the worker's own posted messages before the page's (Node's worker_threads ran 1,000 first) reaches
  the page's within about that long.
  The read is kept across the
  reads that may run beside it and freed by any other message, then read again. Natively (in WAL mode, or
  in a transaction that holds work), and in a worker holding the word, a table's first page starts
  its read as its message ends, with no idle wait (`noteKeyOrderFirstShown`); natively a request
  that stops that read, or the word's, starts it again as it ends while the table has starts left
  (`restartNow`; under a rollback journal with no transaction open, only the word's). At a million
  rows on macOS (WAL natively; measured as above) a first edit 100 ms after the first page took 5.0 ms
  natively (4.2-6.5; 0.4.1 4.6, 4.3-8.6) and 14.6 ms in WKWebView (12.6-18.1; 0.4.1 14.9, 12.7-19.6),
  300 ms after 6.1 ms (4.5-11.3; 0.4.1 5.3, 4.6-11.8) and 12.0 ms (11.1-17.4; 0.4.1 14.0, 13.2-17.8);
  sooner, it waits for the read or reads the key order itself (at once: natively 24 ms, 19-42, 0.4.1
  10, 9-12; in WKWebView 76 ms, 68-89, 0.4.1 14, 11-19). In WebKitGTK
  2.52.6 (2 vCPU) the median matched 0.4.1 from 150 ms, with 1 or 2 of 10 runs at 100-200 ms up to
  300 ms. The page also says
  when a WITHOUT ROWID grid is about to be edited (`edit-intent.js` `noteEditIntent`: a cell
  editor opened, rows selected, a value clear or a row delete begun; once per grid load, fire and
  forget) with the worker method `startKeyOrderRead` (one table name; it runs no statement, changes
  no session state, answers at once): that table's read starts as soon as the message ends, first and
  with no idle wait, and with no transaction open under a rollback journal too, while the table has
  starts left (`keyOrderIntent`). A write by key of the table being read, a read of a cell's metadata by
  key of it (which the page's cell edit sends first), a replay of a history entry this connection minted
  for it (`historyEntryTables`), and natively the host's BEGIN after the word wait for the read to end
  instead of stopping it (`keyOrderReadJoinedBy`; on WebAssembly the
  request steps it to its end, `keyOrderSlicesBeforeWrite`, `keyOrderSlicesFinishedFor`, when that
  costs less than reading the table itself, `keyOrderSlicesWorthEnding`: the sliced statement costs
  about 23 times the request's own a row (`KEY_ORDER_HEARTBEAT_COST`, 23), so a read less than about 96%
  along is freed and the request reads the table),
  and the word for that same table is answered without touching the connection
  (`answerKeyOrderIntentWhileReading`). A key order read natively without the write lock (a read
  between requests with no transaction open, a read by key in autocommit) carries the
  `data_version` it was read under, in the read's own statement (`provisional`); the first write
  it serves compares it, once it holds the write lock, with the connection's `data_version`
  (`sqljs-shim.js` `dataVersion`) and reads the key order again under the lock when another
  program committed since (or, in WAL mode, checkpointed: measured on SQLite 3.54.1). These reads
  read no other index of the table: a page read through one (`statementReadsAnIndex`) checks that the
  key b-tree holds its own rows' keys exactly, every time (`fetchTableData`, `unheldKeyRowsOf`), and a
  row whose key it does not hold is read-only. What these reads find is kept only
  under the facts they started under, and is dropped with the key order
  (`settleKeyOrderBackground`). The key order a write read is kept per connection, across the host's
  BEGIN and Save's COMMIT (`keepsKeyOrder`), a read query, a cell read session, another program's
  commit of rows, and a console run whose statements cannot change a key b-tree
  (`consoleStatementKeepsKeyOrder`: reads, writes of rows while `writable_schema` is off, plans of
  either, pragmas that read, a transaction or savepoint begun or committed; neither engine build has
  `sqlite_dbpage`). Any other console statement drops it (a ROLLBACK, a schema statement, a pragma that
  sets something), as do a console statement that fails or ends its transaction other than by a commit,
  another program's schema change (`schema_version`), and any
  failure but three (`worker.js` `keyOrderAfterFailure`): the host's deferred `BEGIN` refused inside
  a transaction (`ensureSessionTxn` for a change or a console run outside its
  frame), a Save's `COMMIT` that another program's lock refused, and a
  write refused at statement level (a SQLite code in `STATEMENT_LEVEL_CODES`:
  NOT NULL, an unknown column, `query_only`, another program's lock) whose reply savepoint the sidecar then rolls back
  (`native-host.js` `runWithReplyTransfer`), which keeps what was read before that write and
  nothing read inside it (on the WebAssembly engine, which has no reply savepoint, the same refusal of
  the same four writes, `KEY_ORDER_REFUSAL_KEEPS`, keeps it at once when SQLite kept the transaction through it: the code and the transaction state
  are read where sql.js reports the failure, `recordSqlJsFailures`, since its errors carry neither). Every
  rollback drops it, but a cell read session's, which takes back only its own reads (its close
  ends the transaction its `SAVEPOINT` began: `cellReadSessionEndedItsTransaction`; where a failed read had SQLite
  end the transaction, the savepoint is gone with it and the close has nothing to do), and the one that
  ends a refused change's transaction, in which nothing was written (`endEmptyTransaction`); the one that ends an
  undone change's drops it (`endUndoneTransaction`). A sidecar ends on stdin EOF, else on its orphan watchdog
  (`parent-watch.js`). Before it exits it interrupts what runs on the thread pool and takes an unsaved
  change back (`native-host.js` `closeDatabaseForExit`): under a rollback journal the close rolls the
  open transaction back, so the main file, which holds part of a change larger than the page cache
  (16 MiB), is the one the session opened and no `-journal` stays beside it. It leaves the files alone
  where another file is at the database's name, and in WAL mode where the `-wal` was there before the
  session or holds a commit. A rollback longer than the shell's wait (`SHUTDOWN_WAIT`, 2 s) is ended by
  its kill, which leaves the `-journal` for the next program that opens the file, as a crash does. On Windows every sidecar is also in one app-wide kill-on-close
  job object (`native::SidecarJob`); only sidecars go in, never the shell.
  When an open becomes likely (the Open dialog is shown, `pick_database`; a path the OS
  delivered, by Finder, an association, Open Recent or a launch argument, or a drop, is delivered
  or parked for the window: lib.rs `expect_open`) and after each native open, the shell starts
  the window's next sidecar with no database (`--unbound`, `native::replenish_spare`; never
  when a window is made and only where the native engine is there; one per window and one start
  at a time, the slot taken before the spawn, `start_spare`, so a page calling `pick_database`
  again and again starts no second one; 8.7 MiB RSS, outside the registry and its cap,
  kept after the window's last native database closes and across a page reload, which leaves
  nothing of the page's in it (no database, no DbId, no route from the page), and killed when
  the window closes or the app exits, the latched `drain_registry`): the next open, waiting for
  a start still under way (`take_spare`, at most `SPARE_START_WAIT`), binds it with a shell-channel
  `bind` frame carrying the canonical path and mode its argv would have carried, after every
  check the open makes, then runs the same handshake (`bind_spare`); a spare that fails is
  reaped and the open spawns one. It saves the runtime's start and the load of the worker's
  bytecode image (next section), about 6.5 ms on macOS: a ready spare answers
  `initializeDatabase` 1.7 ms after its bind, a sidecar started for the open 8.3 ms after its
  start (medians of 60 runs). Native read-query plans load the pinned
  `native/query-plan.dylib` beside `tjs` on the same database connection; the shell
  requires the library, binary, loader and worker bundle before reporting native availability
  (`locate_native_dir`), not the image, without which the loader runs the bundle.
  The page keeps a WebAssembly worker with sql.js loaded beside its WebAssembly databases
  (`prepareSpareWorker`, `reconcileSpareWorker`: about 10 MB of the window's web process
  footprint, 10-14 MB measured, mostly WebKit Malloc, and about 20 MB of RSS, only while one
  is open; it holds no database); an open with no clean boot placeholder to take takes it, and a
  WebAssembly open starts its worker while the shell reads the file unless it will take one
  of those. The FTS3/FTS4 handover (`wasmEntryForMissingModules`; in place, after a Refresh From Disk or a
  reload, `reopenOnWasmForMissingModules`), which is how a database
  reaches WebAssembly while the native engine is there, takes its worker the same way. A native open that
  is refused also falls back to it. Where the refusal is another program's lock, which the sidecar names in
  its answer (`ERR_NATIVE_DATABASE_LOCKED`, for `SQLITE_BUSY` from `initializeDatabase` alone; the text is
  never matched), the host gives the connection result an `openNotice` (`LOCKED_COPY_NOTICE`: the copy may show changes that
  program has not finished, since one that keeps its journal in memory can have written them into the file
  already, and nothing on disk tells that from a plain lock), and the page
  says it once for that open in the status line, after the load whose count uses that line
  (`tellOpenNotice`); where more files wait to be opened, when the database is next shown or, beside one that
  did not open, at the end of those opens (`heldOpen`) if it is still the one on the page. The reload of a retired database takes the same
  route, and so does Refresh From Disk of a native database whose `initializeDatabase` meets that lock
  (`refreshFile`): it is retired and reloaded at once, so the tab stays as the copy with its notice, or, where
  the file cannot be read for a copy either, retired with `LOCKED_RELOAD_REASON` beside Reload Database.
  Refresh From Disk of such a copy asks the native engine again (`moveCopyToNative`), on an entry of its own,
  so a file that cannot be read leaves the copy and its edits as they were. When the native engine takes the
  file, the tab gets that session (`ENGINE_SESSION_FIELDS`): the copy's worker ends, with its kept image, its
  stop words and the calls in flight on it, the history starts empty, the connection generation advances, and
  `updateTitle` tells the page the engine and reconciles the spare worker. While the lock is still held, the
  file is read again and the notice said again; where only WebAssembly can read its tables, it is read again
  and nothing is said. Where the native engine could not say which tables it can read (`wasmOnlyTables`, `unknown`), the
  copy is read again too, with the notice if a lock was why: an open stays native then, but a copy whose tables can be read
  is not given up for that. Where that engine did not start this time for another reason (too many databases open), the file is
  read again without the notice, and the next refresh asks once more: the tab stays such a copy (`copyOfLocked`)
  until the native engine takes the file or says that it cannot read its tables. A copy made for any other reason is read again on WebAssembly and asks for no native
  session. A file in
  WAL mode stays native, where those tables cannot be read, so Configuration asks before it puts
  such a database in WAL mode (`desktop-api.js` `setPragma`, `walHidesTables`); the console's
  `PRAGMA journal_mode` does not ask. On the WebAssembly engine Save writes the mode into the file's header, so
  a console run that goes into WAL mode or out of it is an unsaved change (`trackConsoleTransaction`,
  `savesInWalMode`), as Configuration's is (`pragmaChangePending`); natively the transaction a run begins
  refuses it, and after a `COMMIT` in the run it is on the file at once. Configuration offers no Journal Mode OFF and the worker's `setPragma`
  refuses it on both engines, since a savepoint, a ROLLBACK and so Save, undo and discard take a change back
  from the journal; the console can set it, and Configuration then shows it. That worker also keeps the bytes the shell's read handed the open, which a clean
  close hands back to the page for a reopen of the unchanged file (`keptImages`, below).
  A native console read's rows come back as JSON lines SQLite writes (`core/native/console-json-rows.js`):
  in a UTF-8 database each line is the runtime's `sqlite_explorer_console_row` (`src/runtime/query-plan.c`,
  native builds only; `scripts/test-runtime-sanitizers.mjs` fuzzes it against the SQL expression it
  replaced), with the cells it cannot write marked and resolved in JavaScript; any other encoding is
  read the usual way. On both engines and by either read an INTEGER past 2^53 reaches the page as a
  BigInt (`worker.js` `consoleRow`), so the cells, a copy and the CSV hold its digits; a number would round it.
  SQLite applies a pragma that sets a flag while it compiles the statement, under EXPLAIN as
  well, so a run refuses an EXPLAIN of any pragma that is not known to only read
  (`worker.js` `explainsSettingPragma`, `pragmaOnlyReads`) before the statement is compiled.
  A console write that runs inside an open transaction is not under the query deadline
  (`executeWithProgressHandler`'s `suspendDeadline`): SQLite rolls the whole transaction back
  when such a write is interrupted, and with it every unsaved edit of the session. Reads keep
  the deadline. The console's Stop interrupts a run (`src/core/console-stop.ts`; the controls are
  `console-run.js`, the host side `desktop-host.js` `stopConsoleRun`): the ENGINE classes each
  statement before it runs it (a read; a write; a write whose interrupt would discard unsaved
  work, from `inTransaction`, the page's `unsavedEdits` for the transaction open at the run's
  start, and whether that transaction already held work the engine saw succeed in it,
  `transactionHoldsWork`: the page's count can lag an edit queued ahead of the run) and decides a stop: "stop if safe" interrupts anything but the last class, which answers
  `confirm`; only the user's "Stop and discard" in the in-page question (never `window.confirm`)
  sends the forced stop. A stop between two statements interrupts nothing and the run ends
  before the next one; a Stop on a run still waiting its turn behind an earlier change or Save, or natively
  any earlier call, takes it out of the queue (`callWorker`'s `beforeSend`), and none of it runs. Natively each console statement runs on the runtime's thread pool
  (`sqljs-shim.js` `materializeAsync`, and a read's JSON-line read `readFirstColumnAsync`; the
  fork's `allAsync` on the same connection, with an `AbortSignal`), so the sidecar reads the shell's out-of-band stop (`native_stop_console`,
  answered in `native-host.js` `answerConsoleStop` outside `frameChain`) while it runs; this costs
  about 0.04 ms a console statement. On WebAssembly the run's stop words are shared memory the
  progress handler polls (`allocateSharedWords`: WKWebView hides the `SharedArrayBuffer` global
  but shares WebAssembly memory on an isolated page), and a run carries them only to a worker
  that showed it receives them shared: `probeSharedWords` posts each new worker one word and a
  nonce before its first RPC (`SHARED_WORDS_PROBE`, its own channel, folded out of the native
  bundle), the worker writes the nonce into the word it got, and the page reads its own word.
  A worker one database hands to another (the boot placeholder's, taken by an open; the spare)
  carries its answer with it (`bootWorkerFor`'s `taken`), never a fresh `pending`.
  A refused clone, a copy, or an RPC answered before the check leaves Stop disabled with its
  reason, and the console runs as before. The gate is that answer, never `crossOriginIsolated`,
  which WebKitGTK's page never reports. Nothing waits for the answer: it lands before the open's
  `initializeDatabase` answer. macOS shares because the page is cross-origin isolated, Linux because the shell turns
  on JavaScriptCore's SharedArrayBuffer (both below). A run past the query timeout shows a live
  "still running" line.
  `runConsole` has no client deadline (`rpc-constants.js`) and none of the shell's (`native.rs`
  `has_no_limit`; every other call is given up after `RPC_TIMEOUT`, 10 minutes): a write may outlive any.
  Its wait ends with its answer or its sidecar. No other change has a client deadline either, since it may wait
  behind such a run and is made whatever the page was told (a test holds the list to the host's own lists), nor
  has the read a cell edit starts with (`sendRpcRequest`'s `partOf`);
  after 10 s the status line names one that nothing else does (`desktop-api.js` `tellStillRunning`). Reads
  keep the page's 60 s.

- **A stale snapshot reads the key order before its refusal.** A change whose lock
  (`lockBeforeKeyOrderScan`) is refused because its transaction's snapshot is older than
  another program's commit cannot write, but reads the key order (unlocked) before its write is
  refused: the runtime reports primary result codes only (probed on SQLite 3.54.1 and 3.55.0), so
  that refusal is SQLITE_BUSY like a lock another program holds now. Extended result codes
  (`sqlite3_extended_result_codes`) in the runtime's next reship would let it refuse at once.

- **A Save that another program's lock refuses** (native). Under a rollback journal a program that only
  reads refuses the `COMMIT` too (in WAL mode a reader refuses none); SQLite keeps the transaction, and with it a lock
  under which no other program can begin to read, until the `COMMIT` goes through or the transaction ends. So does one with
  nothing unsaved, which an undo of a very large change or of a view's leaves open. The
  `COMMIT` waits for the lock in SQLite for `LOCK_WAIT_MS` (600 ms, `native-host.js`), during which every other
  call on the database waits; the worker then names the refusal `ERR_NATIVE_COMMIT_LOCKED`, and the host words
  it (`desktop-host.js` `endSessionTxn`). The user's Save and Auto-Commit's finish by themselves (`waitToSave`):
  the `COMMIT` is sent again every `SAVE_RETRY_MS` (500 ms), without the lock wait (`lockWait: false` on its
  envelope), in a Save's turn, and never while a turn is taken, a change is coming, a call is out, a cell read is
  open or the user is asked whether to close or refresh. It writes only what was there when Save was pressed: a
  change, an undo, a redo, a pragma change and a console run that may write end the wait as they are asked for
  (`takeTurn`), and so do a refresh, a close, a new Save and Cancel; a try whose history moved since the refusal
  sends nothing. Each try checks that this same wait is still active just before sending COMMIT, after
  any check of the file or recovery. A refused try keeps the key order, and drops the facts as any failure does. The title, the tab and the shell say unsaved until it is through, and the footer has a line of
  its own (`saveProgress`, `unsaved-notice.js`), with how it ended. Any other failure ends it and is told. An export
  that saves first is refused at once (`waitForLock` is the caller's choice) and starts no wait.
- **Auto-Commit** (`instantCommit`, `desktop-host.js` `saveOnChange`). Each change is saved in its own turn
  once the history holds it: a grid change, a schema or pragma change, a console run that wrote, an undo and a
  redo. The change's answer is its own. A Save refused with the change still pending (a COMMIT that left the
  transaction open, a file the shell would not write, `keptPending`) does not make it a failure, or the user
  would make it again: the title, the tab and the shell say unsaved, and a line of its own in the footer names
  the reason until that database has nothing unsaved (`changeNotSaved`, `unsaved-notice.js`). The next change or Save
  writes both. One that another program's lock refused waits for that program, as above. A COMMIT that failed and ended
  the transaction is such a refusal too once the changes are put back, or held (The host and a lost session). The change is
  refused only where it may be lost: they were not put back, or only in part, or the database is gone.
- **A change of rows is held against what their page showed (native).** Another program can commit while a
  page is on screen, and a row's identity can then name another row: `VACUUM` gives the rows of a table
  with no key and no index new rowids, and a deleted last rowid is given out again. So every page answer
  carries the version of the file its rows were read under (`worker.js` `fileVersion`: `data_version`, with
  a tag of the sidecar and the number of the connection, new even on a reopen of the same file), and a
  delete, a batch edit and an edit of one cell carry it back (`page`,
  `src/core/shown-rows.ts`). The engine compares it first in the change's own savepoint, where its snapshot
  is fixed (`refuseChangedRows`). While nobody else commits that is all: no value is sent or read.
  - A moved version says only that something was committed, in any table. The change is refused with
    `ERR_SHOWN_ROWS_NEEDED` and the host sends it again with the values the page showed
    (`callHeldToPage`), which are compared with the stored ones. Both requests are one turn of the host: a Save
    or an undo asked for meanwhile waits for them. Another change can be made between them; one of the grid
    that was asked for behind others reads what the page shows once those were answered
    (`shown-rows.js` `sendBehindOthers`), so it is not asked about what they wrote. It does not wait behind an
    open question: an undo asked for before the answer waits for this change, and the answered one for the undo.
  - A delete is asked about when any shown value of a row is another one; an edit when an edited cell is, or
    when more than half of the row's other shown columns are, so one column that always changes does not ask
    in a table of some width.
  - Not compared, and not counted: the identity; an integer past 2^53 without its exact text; NULL both times.
    A BLOB, and a value the page has the start of or only the bytes of (`oversizedCells`: cut for the page's room, or text
    that did not decode), goes as `[tag, start, size]` (`encodePart`) and is compared by its class, its exact size and
    that start (`isShownPart`). So a change behind the start that leaves the size is not noticed: seeing it would take a
    read of every large value whole with each page. The engine reads no more of a stored value than the longest start shown in
    its column, for so many rows at a time that it stays within `COMPARED_START_UNITS`. Runs of replacement marks count as
    one, since the engines decode broken bytes to different numbers of them. A cell shows what was typed, so a number and the text affinity makes of it are the same
    (`isShownValue`). A shown column the table no longer has is a difference. A row the page has no values of
    is always asked about, and rows read under different versions, or under none, always send their values.
  - The refusal is `ERR_ROWS_CHANGED`: how many rows, and the first difference, shortened to the part that
    differs; its message, which the worker logs, names no value. The page asks
    (`core/ui/modules/shown-rows.js`): Reload, the default, loads the table again; "Go on anyway" sends the
    change once more with the question's number; Escape does nothing. The engine keeps the differences of its
    last questions (`rowQuestions`), so a yes covers what was asked about and more found by then is asked
    about again, and the rows are read again after the change (`showRowsGoneOver`). The refused change's transaction is ended like any refused change's
    (`endEmptyTransaction`), so the reload reads the file as it is. A row that is gone is refused as before.
  - The page keeps with its grid what it was read as (`state.gridSource`), and with each selected row that
    leaves the page what that page showed (`keepSelectedRowsShown`): a later page says nothing about it. An
    open editor keeps the row it was opened on. Where the page wrote a cell itself it shows the new value;
    until the page is read again the row's generated columns and a merged JSON value are not compared
    (`noteRowWritten`). No trigger changed the others: an edit with a trigger that writes its own table is refused
    (`assertUpdateHasNoTargetTableTriggerWrites`). A foreign key of a table to itself, updated with its parent, can
    have: the grid shows those rows as they were until it is read again, and a change of one asks if another
    program committed meanwhile. A selected row whose page was read before the table got other columns is held to
    the ones both have (`guardOf`).
  - An undo or a redo of a cell edit is held to the same rows. The history compares the edited cells itself, but a
    row that was given the identity since can hold the same there. The edit's answer names the version it was
    made under (`madeUnder`), the host keeps with the tracker's entry a copy of what the page showed of the rows
    (`ShownRowsGuard.keep`), and the replay's request carries both (`replayPayload`). The engine compares the
    version in the replay's savepoint and, only where it moved, the rows (`refuseReplayOnOtherRows`): with more than
    half of a row's other columns different, the step is refused as for a changed cell
    (`RowHistoryConflictError`) and stays where it is. Nothing is asked. Left out are the batch's edited columns
    and those that follow other cells: generated ones, and a foreign key that is updated with its parent. The
    user's own later edits are undone before this one, and any other trigger or foreign key action that could write
    the row from another table is refused with the edit that would run it.
  - An entry keeps at most 64 rows and 64 Ki units of text (`MAX_KEPT_ROWS`, `MAX_KEPT_ROWS_UNITS`), counted against
    `maxUndoMemory`. They are copied at the edit and encoded at the undo: to encode 64 rows of 51 columns takes
    nearly as long as their edit. Nothing is kept of an edit of more, of one that moved an identity, that was made
    with "Go on anyway", that names a row the page has no values of, or that was asked for while another change or
    step was on its way (the page may not show that one yet); and nothing is sent where the quoted text is over
    the limit. There, and in a table with no other column to compare, the edited cells alone decide.
  - WebAssembly edits its own copy of the file, so the host sends and keeps none of this there.
- **The schema answer.** Natively SQLite writes `fetchSchema`'s answer as the JSON its frame carries
  (`row-identity.ts` `schemaAnswerJsonSql`, `worker.js` `readSchemaAnswerText`), and
  `native-host.js` puts that text into the frame as it is (`sendJsonAnswer`): with thousands of tables,
  an object for each name was three quarters of the time. The bytes are those the frame gave the
  objects. Where they would not be (a name that begins with `~`, which the frame escapes, or is not
  valid text), where a table has no identity to give, and where the statement fails, the answer is
  read as rows, as on WebAssembly, and refused in the same words.

## Kept changes (native)

- **The copy beside the connection** (`sqlite_explorer_keep_*`, `src/runtime/query-plan.c`, native builds
  only, behind `#ifndef __EMSCRIPTEN__`, so `sql-wasm.js` and `sql-wasm.wasm` are the bytes they were):
  rows kept in a second, in-memory database of the same process, where neither a transaction SQLite takes
  back nor the close of the connection reaches them. `keep_begin`, `keep_rows` (an aggregate over the rows,
  which answers how many it kept), `keep_commit` and `keep_rollback` copy one entry whole or not at all;
  `keep_value` gives one value back, exactly as stored, a UTF-16 TEXT with a byte order mark included;
  `keep_clear` closes the database, so its memory is free for the next copy (the process keeps it, as it keeps TEMP's). At most 256 MiB of pages
  (`SQLITE_EXPLORER_KEEP_MAX_BYTES`, held by `max_page_count`), never a file. Every function but
  `keep_claim` wants the 32 bytes the first `keep_claim` gave, so a console statement that names one is
  refused, and all are DIRECTONLY. Every failure is a plain SQLITE_ERROR: the code of the copy's own database
  (FULL, NOMEM) would make SQLite roll back the transaction of the statement that asked.
  `scripts/test-runtime-sanitizers.mjs` fuzzes them on the native engine's SQLite, with ten injected
  defects; the extension stays loaded (`SQLITE_OK_LOAD_PERMANENTLY`), since the copy outlives a connection.

- **What is kept** (`worker/kept-changes.js`). Each change that succeeds in the session transaction (an edit, a
  delete, an insert, an import, an undo, a redo) is put on a list in its order, and the history entry it made, or the
  older one it undid or did again, is copied from TEMP into that database after the answer is sent and before the next
  frame (`dispatchFrame`), so the page does not wait for it. An answer larger than the pipe's 64 KiB (an import's,
  which names its rows) is still leaving when the runtime's write resolves, and a copy made then would hold the rest
  back: there the copy waits for the next frame, 50 ms at most (`nextFrameOr`).
  For a cell edit, the copy includes the other stored values of its rows after the first operation on that
  entry in this transaction (`engine-history.js` `keepEditedRows`). If the transaction ends during
  the copy, the entry is left out even if it survived in TEMP from an earlier Save. The file's rows
  can already differ from the ones just edited or undone. A replay compares them exactly at the
  same point, before another operation can change them. This covers a row whose key was reused or whose
  rowid changed. A difference even in an unedited column holds all the changes. Two rows identical in
  every stored value under the same key cannot be told apart. These values come from SQLite itself,
  including for a JSON merge or a change that moved a key. The 256 MiB includes them, so an edit beside
  large values can reach the limit sooner. Inserts and deletes already keep the rows.
  The list ends at the first thing that cannot be replayed,
  the barrier, and nothing after it is ever listed: `console` (a console run with a statement that is no read),
  `schema`, `view`, `pragma` (one the file stores), `size` (the 256 MiB, 100,000 operations, or a value too large for
  the history) or `unknown` (an entry SQLite took back before it was copied, any other message). A method that failed
  and left the schema as it was sets none. An entry the page let go of stays in the copy. The list and the copy are
  given up by a COMMIT that succeeded and by the user's own discard (a console `ROLLBACK`, Stop and discard, Refresh
  From Disk, a reopen), by nothing else. SQLite ending the transaction is told from both by a statement that failed and
  left none open (`failuresOutsideTransaction`). An end with no such failure gives the list up, with a line on stderr.
  Outside a transaction an error alone creates no entry. After a console COMMIT or ROLLBACK only a new open
  transaction can leave changes to keep, even when a later statement of the same run fails.
  When Configuration reads back `auto_vacuum`, a read that takes back the session also takes
  back the change to the file's header. Then `setPragma` reports the error. In autocommit
  that change has already reached the file, and only the report of its new value is missing.
- **The host and a lost session** (`desktop-host.js` `hearOfLoss`, `putBack`). In the turn of the call whose answer
  counted the loss, before that call settles and before the next one is sent, the host asks for
  `restoreUnsavedChanges`. The loss can come between frames or the answer carrying the count can go missing.
  Until a restore, fresh open or explicit discard (`ROLLBACK`), `dispatchFrame` refuses a session change,
  `setPragma`, `BEGIN`, `COMMIT` or a console run before starting it (`ERR_NATIVE_SESSION_LOST_BEFORE_CALL`).
  Even when the arguments cross in pieces the refusal belongs to the call itself, before its transaction begins.
  Only on that refusal and a new count, with everything back or nothing to restore, the host may send it once
  more in the same turn. It never repeats a waiting Save, a stopped run or a step of a history that changed.
  An error message alone never authorizes a retry.
  - All are back: nobody is told. On the same connection a failure keeps its own error. A failed change is not recorded, an undo or
    redo that failed can be made again, a Save that failed says that the changes are still there and is not repeated by
    itself, and the page is loaded again. A change answered as made that went with the loss fails (`CHANGE_NOT_KEPT`).
  - Only the first of them are back (`stoppedBy`): the undo history follows (`followPartialRestore`), a Save asked for
    before is refused, and a message that stays says how many are left and why (`changesPartlyBack`).
  - Refused, or no answer from a sidecar that lives: they are held (`holdChanges`). A refusal leaves the file without them.
    A missing reply can leave all or some already visible, even if the shell cannot send the next try.
    Until it hears back the line below the table (`changesHeld`) says they may be missing.
    The history stays as it is, so the tab, the title, Close, Quit, an
    update and the shell still see unsaved changes. Whatever would change, save or export the file is refused at its turn
    (`ANSWERED_WHILE_HELD` is what is not). `unreadable` is tried again every 2 seconds, after a minute every 10, and when a page of
    the table is read; the other refusals have the buttons Try again and Discard changes. A Save tries first. What gives
    them up, in the engine too: Discard changes and Refresh From Disk (`ROLLBACK`, `initializeDatabase`), and a close.
    If a read ahead of that retry already put the same changes back in full, the retry accepts its result
    while that transaction remains open and no further loss was reported. If the database closes or the
    shell retires it during a retry, Try again and Save both fail. Closing the
    connection clears the hold and the history even when the file contains none of those edits.
  - `lost`, `standing`, `nothing` with changes unsaved, an answer that is not understood, or a sidecar without the
    method: told as a loss (`noteLostSession`). The history is cleared, a waiting Save ends, the table is loaded again and a message that stays
    says it (`changesLost`); an answer that names its own loss is left to its caller. A sidecar that ended retires the
    database, as ever.
  With a sidecar that still lets a change through before the restore (`standing`), the earlier changes are
  told as lost and the new one stays, but an undo or redo is taken back with its history. Where nothing
  was unsaved and only a part of what had been undone again is back, all of
  it is given up and nobody is told: what was made before the last Save can still be undone.
  Whenever a transaction has to be taken back because the history cannot represent it, the host requires
  confirmation (`rollBackUntracked`). It can repeat a rollback once in the same turn if the shell refused
  it before sending. If SQLite already ended the transaction the refusal carries `nativeSession.open` as
  false. Otherwise a refusal or a missing reply retires the connection and the page offers Reload Database.
  The shell's own
  exports answer the page with no count, so the host asks (`ping`) before one, in its turn, and after one that failed
  (`exportInTurn`). With changes unsaved it requires a successful check and confirmation of an open
  transaction. An export that waited through a partial recovery needs a new request. The sidecar itself
  refuses both shell export routes until a pending restore or a conflict is settled. Save Full checks
  for held or lost changes before its read, when its snapshot opens and again once it closes, before
  sending bytes to the dialog. The inspector can still read a file while changes are held.
  A cell snapshot only admits its own reads and close. A close therefore runs before a pending
  file check. If it gets no answer the host remembers the snapshot by id and finishes that close
  in the next turn (`finishCellClose`). The worker acknowledges a second close by the same id.
  The native lane's `lost-session` cases hold this, and its `host-random` runs
  (`native-host-random.mjs`) compare the host over a sidecar that loses its transaction at random calls, inside a
  restore too, with one that never does: what the user is told, sees, can undo and finds in the file.
- **`restoreUnsavedChanges`** (no argument, never `inSession`) begins a deferred transaction, writes the entries back
  into TEMP, held to what an entry in TEMP is (`restoreKept`: `validMeta`, the row counts, the shape's tables), and runs
  the list through the worker's own undo and redo. All three kinds of history entry keep the identity a key
  named when the entry was made (`engine-history.js` `historyIdentity`). A changed INTEGER PRIMARY KEY alias or
  a change to the names, order, declared types or collations of a WITHOUT ROWID key refuses replay as a
  conflict (`sameIdentity`). The worker writes only where the recorded value still stands. So another
  program's later writes elsewhere stay, and one to the same cell refuses the whole. An entry the page no longer holds
  is dropped again once it is replayed. What comes back is a state the transaction had, all of the list or nothing,
  and is as unsaved as it was: only a Save writes it, and the next loss can be put back again. Its answer (always with
  `open`, whether a transaction is open behind it):
  - `{state: 'restored', restored, of, own, stoppedBy, applied, redoable, others}`: how many operations of how many, how
    many of those the message that lost them had made itself (a console run's statements before the one that failed),
    the barrier that stopped it or null, the ids of the entries now applied and now undone that the page still holds,
    and how many it had let go of that are not as the file has them. Asked again before anything else is done, it says
    the same again: the answer may have been lost on its way. Where something is gone for good the answer has a number
    (`said`), and until something is done the answers after it, those after another loss too, repeat it as `before`.
    The host keeps the last number it heard and counts what came with a later one (`withUnheard`). A file
    check that finds the same transaction still open can repeat the last partial answer itself. That answer
    leaves the already reported changes where they are and gives no second notice.
  - `{state: 'refused', code, message, of, own}`: nothing was changed, no transaction is open and the copy is kept, so it can
    be asked for again. `conflict` (another program changed what it would write, or a constraint), `unreadable` (the
    file cannot be read or is locked, or SQLite took this transaction back too), `full`, `failed`. A loss inside a
    restore is this refusal and is not counted in `sessionsLost`.
  - `{state: 'nothing'}`: nothing was lost, or the user gave it up. `{state: 'lost', of}`: what was lost is given up.
  - `{state: 'intact', open: true}`: the file answered again on the same connection. The original transaction is still
    open with its changes, even ones that cannot be replayed. Keep the history and the unsaved flag as they were.
    A previous restore's answer that the page may still need takes precedence.
  - `{state: 'standing', lost}`: a transaction is open. `lost` is what a loss before it cost, said once: a change made
    before the restore is asked for starts a new list, since what was lost and what came after it were never one state.
    A page asks for the restore before it sends any other change.
  The WebAssembly engine has no session and answers `nothing`. The native lane's `kept-changes` cases hold the rules
  and compare random runs with a twin that never loses its transaction (`native-kept-random.mjs`; the losses come from
  `native-losing-bundle.mjs`, a full disk from a small disk image on macOS). On every system
  `native-image-host-check.mjs` puts one change back through the image and through the fallback bundle.
  The second sidecar must still read only the original row from the file before making its own change.
- **A file that stopped answering** (`native-host.js` `fileAnswers`, `worker.js` `openAgain`). A drive that was pulled
  out can leave a connection whose file never answers again, even once the drive is back.
  Measured with disk images detached by force on macOS (HFS+, APFS, exFAT, FAT): a read of the file fails as
  `SQLITE_CORRUPT`, one from SQLite's cache goes on answering, the transaction still stands, and the `COMMIT` fails and
  takes it back. So the file is asked itself, never by a statement the cache can answer:
  `sqlite_explorer_file_read()` (`query-plan.c`, native builds only, DIRECTONLY) reads the first 16 bytes through SQLite's
  own file and answers SQLite's code, 0 when they were read.
  - The sidecar asks behind a call that failed as they do then (`sqljs-shim.js` `FILE_FAILURES`), and counts a file that
    does not answer in `sessionsLost`, once until a file answers again, also with nothing unsaved
    (`fileNoLongerAnswers`). One that stops inside a restore is counted with the next answer. While the file
    is away the shell sends the sidecar nothing (`files.md`, `ERR_NATIVE_FILE_UNREACHABLE`), a restore neither.
    So after such a refusal the host checks the file at the start of the next native turn (`retryOpening`,
    `ping` with `['file']`). A change might otherwise run entirely from SQLite's cache. The check and any restore
    come before choosing an undo entry, running the console or saving. A partial restore stops that Save.
  - `restoreUnsavedChanges` always asks. Where the file does not answer it closes the connection, opens the database
    again and goes on with the restore on the new one. Closed first, since SQLite keeps one lock state a file in a
    process. The dead connection writes nothing as it closes; the journal it leaves is played back by the open, as
    after a crash, so the file is as the last Save left it.
  - On Windows the shell sends it under a handle it took on the file for it, and adds `openAgain` where it
    cannot vouch for what the connection was opened on (`files.md`, `PinHold`): the connection is then replaced
    though its file answers.
  - The open is the first one's own way with its checks (`createNativeEngine`, `files.md`): the path, the pins and
    the mode of the argv or the bind, never anything a page sends. It must reach the same file, and be able to write
    it where the first one was. Anything else is `refused` as `unreadable` with the reason in `message`. The sidecar has
    no database then, every other call fails (`historyEntriesHeld` names none), and the next restore tries again.
  - New with the connection is everything the worker and the shim keep for one: prepared statements, column probes
    and functions, the plan reader, schema facts, key orders, a cell read session, every TEMP object, the undo history
    and its catalog. What lasts is the list of the unsaved changes with the copy of their entries, and the
    connection's own pragmas (`CARRIED_PRAGMAS`), read from the dead connection, which has them without its file, or as
    Configuration last set them. `temp_store` is as after any open, and `case_sensitive_like`, which cannot be read, is
    off.
  - So the undo history of what was saved before is gone. Only the entries the restore names are there
    (`applied`, `redoable`), and until the next Save they are part of the transaction: a `ROLLBACK` takes them too.
    `reopened` in every answer of `restoreUnsavedChanges`, a refusal too, says how often the file was opened again since
    the host opened the database, once it was: a count, so an answer that was lost is made up for by the next.
    The host advances the connection generation on each new count. Even after a refusal it waits for the list of
    entries before changing the history. On success `followPartialRestore` keeps only those ids, also when everything
    is back. An undone saved entry still counts towards Edited. Until Save, `revertToCheckpoint` clears the whole
    history because the transaction also holds those entries. Discard before a successful restore clears it too.
  - A read that reported a loss may have answered from the cache or from the file before the changes came back.
    The host sends a successful read that can start afresh (`READ_AGAIN`) once more in the same turn, and a failed
    one too when the file was opened again. It follows another loss on that answer too. While the file is unavailable
    or after a second interruption it refuses the stale answer. A chunk of a value belongs to the old snapshot, and
    no write or console statement that may have run is repeated. A failure of the old handle can look like damage
    to the file. The host then names the interruption, including in the console.
  - With nothing unsaved an unreadable file needs no notice about changes and no timer. A refusal leaves the tab
    waiting. Its next ordinary call first asks for the restore again (`retryOpening`). Discard on a tab with held
    changes tries a rollback. When there is no connection for it, Discard opens the bound file again. A rollback
    can succeed on an unreadable file, so the next call still checks the connection through a restore. The rollback
    has already emptied the copy.
  - A console run or a change of the schema that failed as the file went stops the restore like one that succeeded,
    since nothing could take back what it had done. A transaction the sidecar gives up because a write in it cannot
    be taken back alone (`discardParkedWrite`) is put back like one SQLite took (`sessionGoes`).
  - Not covered: a database in WAL mode, whose sidecar ends at the close of the dead connection (SIGBUS, on macOS,
    measured), so the database is retired with its changes; a file that comes back under another device number, which is
    another file (`files.md`); a handle whose first bytes the system still answers from its own cache, which counts as
    one that answers (Reload Database opens the file again). Not measured: SMB and NFS shares, and a drive pulled out on
    Windows or Linux.

  The native lane's `file-away` cases hold this: the same rules with a file that goes at any call
  (`native-losing-bundle.mjs` `die`, `die-cached`), the `opened-file` checks and the method sweep on the connection opened again, random
  runs against a twin whose file always answers, and the disk images. `native-host-drive.mjs` compares the page and
  the independently read file with what the user asked for and was told, also across two tabs and a waiting Save.
  The macOS tests through the shell include `live_unsaved_changes_are_put_back_once_their_drive_is_back` and
  `live_joined_host_after_a_drive_returns`. The latter runs the host in Node (`native-host-live-drive.mjs`) over
  the built sidecar and checks the file independently with sqlite3 before Save and after Close.

## The sidecar's bytecode image

- **What runs.** The shell starts the native sidecar on `native/native-worker-loader.js`
  (`native.rs` `SIDECAR_SCRIPT`), bound or as the spare alike. The loader evaluates
  `native/native-worker-desktop.bytecode`, the QuickJS bytecode image of the worker bundle
  `native/native-worker-desktop.js`, so a start does not parse the bundle.
  `viewer/scripts/lib/native-image.mjs` holds all of it. In the image a stack frame names the
  bundle by its bare file name, not its path, and a function's source text is gone
  (`Function.prototype.toString`): nothing in the worker may depend on either.
- **How it is built.** `scripts/build-viewer.mjs` compiles the image from the bundle it has
  just staged (`compileImage`) with the pinned `tjs` of the machine it runs on, after checking
  that binary's sha256 against its pin (`pinnedHostRuntime`), and writes the loader for that image
  (`loaderSource`). A machine that no pinned runtime runs on cannot build the viewer. One image
  serves every target: it holds no path of the build, and `npm run check:viewer` compiles it again
  on macOS arm64, Linux x64 and Windows x64 in CI and requires the committed bytes. Both files are
  in `manifest.json`.
- **Trust.** Reading QuickJS bytecode is running native code: its reader does not validate, and
  its own checksum is not cryptographic. So the image is trusted as `tjs` and the bundle are, as a
  file of the installed app that the build made, and as nothing else. The loader reads two fixed
  names in its own folder (`import.meta.dirname`); no argument, no variable the shell passes and
  nothing a page sends chooses what it loads. It checks the image's length and SHA-512
  against the values the build wrote into it, and deserializes the bytes it checked (the file is
  read once). That check finds a damaged or stale image; who can write the app's folder can
  change the loader and `tjs` as well.
- **Fallback.** With the image missing, cut short, changed or refused by QuickJS, the loader runs the
  bundle, after one line on stderr:
  `[native-worker-loader] the bytecode image is not used: <reason>; running native-worker-desktop.js`.
  Only before the image's evaluation starts; a failure after that is the sidecar's own. The engine
  works the same, and starts as slowly as before the image. The shell copies the line to its own
  stderr, which an installed app does not show (a Windows release build has no console), so tests
  hold each platform to the image. On macOS the native lane does: it sets
  `SQLX_NATIVE_IMAGE_ONLY=1`, under which a refused image ends the sidecar with code 4 (the shell's
  `SPAWN_ENV_ALLOWLIST` does not carry it), and `sidecar/image/*` runs each refusal. On Linux and
  Windows CI runs `node scripts/qa/native-image-host-check.mjs`, which starts the loader as the shell
  does and fails when the bundle ran in the image's place; the release workflow runs it on every
  platform it builds a package for. No job runs the image on macOS x64 or Linux arm64, which have
  no package.
- **A natives re-pin rebuilds the image.** The image belongs to the runtime that compiled it.
  QuickJS refuses another bytecode version, but a runtime that kept the version and changed an
  opcode would run it wrongly. So after `viewer/scripts/refresh-natives.mjs`, as after any change
  to the bundle, run `npm run build:viewer` and commit `viewer-dist/` with the binaries.
  `check:viewer`, a script test and the native lane fail on an image that is not the pinned
  runtime's compile of the committed bundle.
  `refresh-natives.mjs` takes all five binaries from one run of the fork's `master`. A run is not
  reproducible (it holds its build time), so pin the hashes of that very run, and put its commit
  into `third-party/inventory.json` and `THIRD_PARTY_NOTICES.txt`.
- **SQLite's profile.** For `aarch64-macos` the fork compiles SQLite with a recorded profile
  (`BUILD_WITH_SQLITE_PGO`, `deps/sqlite3/tjs-sqlite3.proftext` there); the other targets have none.
  A profile that no longer fits SQLite's source stops the fork's build: record it again after a
  SQLite update.
- **The first collection.** The loader raises QuickJS's next-collection mark to 16 MiB
  (`IMAGE_GC_FLOOR`) before it evaluates the image, so that the first collection falls neither in a
  ready spare's bind nor in the first grid page (`loaderSource`'s comment has the measurements).
- **Figures** (macOS arm64, December 21, 2026: medians, the versions taken in turn in every run,
  RSS as `ps` gives it). "Bundle" is the loader without its image or, marked *, the bundle run
  directly, as before the image. The app's own open, shell included, was not measured.

  | | Image | Bundle | 0.4.1 | Runs |
  |---|---|---|---|---|
  | Start to the usage exit | 6.1 ms | 17.3 ms | 15.5 ms | 150 |
  | Start with a database, to the `initializeDatabase` answer | 8.3 ms | 19.9 ms | 19.1 ms | 60 |
  | Start with `--unbound`, bound at once, to the first answer | 6.5 ms | 17.8 ms | 15.9 ms | 60 |
  | Bind of a ready spare, to the `initializeDatabase` answer | 1.7 ms | 1.8 ms* | 2.4 ms | 60 |
  | RSS of a spare 500 ms after its start | 8.7 MiB | 10.7 MiB | 10.1 MiB | 60 |
  | RSS after `initializeDatabase` | 10.2 MiB | 12.2 MiB | 12.3 MiB | 60 |
  | RSS after a first page of 5,000 rows | 71.1 MiB | 80.4 MiB* | 70.1 MiB | 40 |
  | RSS after six such pages | 110.4 MiB | 118.0 MiB* | 104.9 MiB | 40 |

## The two engines' SQLite

- The two engines' SQLite: the native runtime carries 3.55.0
  (`viewer/scripts/lib/native-runtime-sqlite.mjs`: the native lane holds the pinned binary to
  it, `runtime/sqlite-is-the-release-the-sanitizer-lane-tests`, and the sanitizer lane compiles
  the runtime helpers against it as well as against sql.js's), sql.js 3.54.1
  (`build-query-plan.mjs`). Where 3.55 changed SQLite (measured on both):
  a negative zero written to a column of INTEGER, NUMERIC or REAL affinity stays REAL -0.0,
  where 3.54.1 stored INTEGER 0 (REAL 0.0 under REAL affinity), and a STRICT table's INTEGER
  column refuses it ("cannot store REAL value in INTEGER column"). The app's own writes go on
  storing what 3.54.1 stored, on both engines: the number -0, and text such a column turns
  into a negative zero (`-0.0`, ` -0e0 `, `-1e-400`), is written as 0. A cell edit replaces
  such a value among its staged values, which SQLite judges, in one UPDATE that runs only when
  some staged value is one its column's affinity converts
  (`engine-history.js` `editCells`); `updateCell`, an added row and an import tell it from
  the value (`worker.js` `negativeZeroFold`: `sqlite3AtoF`'s grammar for a number, and SQLite
  itself only for digits an exponent takes below the smallest REAL); an undo or redo writes
  what its entry recorded. A column of no affinity, TEXT or BLOB keeps what was sent, as does
  a STRICT table's ANY column (`readDeclaredColumnTypes` reads its type as none, and
  `getTableInfo` marks it `isStrictAny` for the page, which shows an edit there as typed and in
  any other table's ANY column as the number SQLite makes of it), and a console statement is
  SQLite's own to read, so a console `SET n = -0.0` stores REAL -0.0 natively and INTEGER 0 on
  WebAssembly, and such a cell then reads `0.0` in the grid. So is
  a JSON merge, whose value `json_patch` computes
  (`lockstep/known-divergence/a-json-merge-stores-what-json-patch-computes`). Native lane
  `lockstep/negative-zero/*` (the same values by every route as 0.4.1 stored) and
  `lockstep/known-divergence/a-console-statement-stores-negative-zero-as-its-sqlite-does`;
  `wasm_worker.test.ts` holds every route to SQLite 3.54.1's own conversion.
  The text `Inf` (any case, signed or not) is infinity to an expression that asks for a number
  (`CAST('Inf' AS REAL)`, `'-inf' + 0`), where 3.54.1 read 0; a column's affinity keeps it text
  on both (`lockstep/known-divergence/the-text-inf-is-a-number-to-an-expression-on-the-native-engine`).
  A REAL -2^63 written to an INTEGER column is INTEGER natively (3.54.1 kept it REAL); a
  read-only native connection does not load the main schema's triggers (they are still
  listed, from `sqlite_schema`; a file whose stored trigger no longer parses is read there,
  where a read-write open and the WebAssembly engine refuse it as malformed);
  `VACUUM temp INTO` copies the temporary database where 3.54.1 ignored it, which the
  runtime's authorizer and the shim refuse like every `VACUUM INTO`
  (`runtime/vacuum-into-refused-without-the-shim`); JSON5 takes a keyword as an object label.
  Beside SQLite, the pinned runtime's `tjs:sqlite` (`viewer/scripts/refresh-natives.mjs` names
  its commit and run) has `pinFolder`, `pinFolderByIdentity` (macOS only; it throws elsewhere),
  `Database#mainFileIdentity`, `mapFolderFlush`/`unmapFolderFlush` and
  `Database#vacuumIntoFolder`.

## Table pages

- **A collation SQLite does not have.** A program can declare a column under a collation it registers itself
  (Android's LOCALIZED). SQLite reads the column but refuses to pass it on through a subquery, as a page
  does, or to compare it, as an export's line does. A page or an export that fails with "no such collation
  sequence" is therefore read once more with its columns under COLLATE BINARY (`worker.js`
  `namesUnknownCollation`), which changes no value; every other table keeps its statement. A sort by the
  column, a key under it and a view that passes it on stay refused with SQLite's sentence, and SQLite reads
  no WITHOUT ROWID table that has such a column. No stand-in is registered: a write would misplace rows in
  that program's indexes.
- **A column's name in a read.** SQLite takes a double-quoted name that no column has for a string, so a
  column another program renamed or dropped showed its own name in every row, a filter compared with that
  name, and an export wrote it. Every statement that reads a column the page names (a page, its filters and
  sort, a count, an export and its estimate, a cell's size and value) therefore writes it in backticks
  (`sql-utils.ts` `escapeColumnReference`), which SQLite never takes for a string: it refuses a name it
  cannot resolve. A resolved name compiles to the same program under the same header. Writes, DDL and
  aliases keep `escapeIdentifier`, as do names qualified with their table, which SQLite refuses too.
  Double-quoted strings stay on for the connection: the console runs the user's own statements. On "no such
  column" `loadTableData` reads the table's columns and then the page once more. A name the file stores in
  an encoding other than UTF-8 cannot be named by a statement at all: the page and the export say so.
- **Sorted pages.** A page of an ordinary rowid table under a sort is read in two steps
  (`keyset-pagination.ts` `buildRowIdLookupSelect`): an inner query finds the page's sort keys and
  rowids, and a join reads those rows by rowid, so a sort without an index holds keys and never whole
  rows. Next, Prev, Last and a reload seek from an anchor, the key of a row the page before it held
  (`mintKeysetAnchors`), so a page's cost does not grow with its number. A reload seeks from the
  page's own first row, and only while the page knows of no change after which that row can stand at
  another place (`currentRowOrder`, `count-cache.js`; stamped on the anchors as the load starts): a
  full page read from there would number its rows wrongly, which its length cannot show. Every
  refresh and every edit counts as such a change, but one cell's edit in the grid whose column no sort or
  filter reads (`editKeepsRowOrder`), and a switch back to a database whose history and connection stayed
  as they were behind the other (`desktop-host.js` `rowsMark`, `keepPageStart`); the next reload then reads by
  OFFSET and takes new anchors. A trigger's writes and another program's are not known, so a page a
  seek read is still checked against the count (`keysetResultNeedsOffsetRetry`). The anchors, and an exact
  rowid past 2^53, need the identity column headed `rowid`; SQLite heads a bare rowid with the name of an
  INTEGER PRIMARY KEY, so every select list names it.
- **NULLs on the way of a seek.** A walk down an order (Next under DESC, Prev under ASC) has the
  column's NULLs ahead of it, and one up from inside them has every value. As one predicate that is an
  OR, for which SQLite reads the index from its end up to the anchor: a Prev near the start of an
  ascending sort read nearly all of it. Where an index supplies the order (`factSortOrderSource`:
  SQLite's plan for the bare sorted read has no sorter; kept with the table's schema facts) the seek
  reads ranges instead (`keysetPlanOverIndex`, `buildKeysetRanges`): the anchor's side alone when the
  column holds no NULL, asked of the index before each such page, else that side and then the other for
  the rows the page still lacks. Without an index two ranges would be two scans, so the OR stays, as it
  does on a WITHOUT ROWID table. A page read backwards, or from two ranges, sorts its keys before the
  join; up to OFFSET `INDEX_OFFSET_MAX` skipping index entries costs less, so an unfiltered page there
  is read by OFFSET.
- **Filtered pages under an indexed sort (native).** SQLite walks the index and looks up each row in the table
  to test the filter: soon done where the filter matches much, up to 20 times the cost of a scan where
  it matches little. Neither is known beforehand, so `filtered-sort.ts` `readFilteredSort` walks the
  index in steps (keys and the filter's answer only) and times them against a sample of the scan. The
  first 1,000 rows leave a page they show to be near to SQLite's own read. Otherwise the walk goes on
  until it has cost two scans, and is given up for a read `NOT INDEXED` only when it is then expected
  to need more than another one. A page so costs at most 1.5 times what the walk costs, and the probe
  (20,000 index rows, 6,000 table rows), wherever its matches lie. A filled or finished walk is
  answered from the rowids it found. It covers first, last and seek pages of an ordinary rowid table;
  not a page at an OFFSET, nor a seek of two ranges. Its reads and the page's share one read
  transaction where none is open (`filteredSortOverIndex`), which `fetchTableData` ends. WebAssembly
  keeps SQLite's walk: with the file in memory a lookup is cheap, and the probe cost most sorts more
  than it saved.
- **A page before its count.** `COUNT(*)` can read the whole table, and an engine answers one call at a
  time, so `loadTableData` (`grid-data.js`) asks for the rows first when no count is cached, and draws a
  full page before it asks for the count. The load ends there and releases the reload guard, which holds
  edits and filters only while rows are read: `settleCount` gets the count, belongs to the rows on screen
  (`awaitedCount`, let go by the next commit), and writes the pager and the status line that says
  `counting…`, never a row. It waits out a load under way. Meanwhile the pager says `?`; First, Prev and
  Next work, Next by one page past the one shown (`goToPage`), and Last waits for the count. A short
  first page, or a short later one read by OFFSET that holds a row, proves the count and none is asked
  for. An empty later page is never drawn: it may lie past the end, which the count tells, so such a load
  keeps the guard until it has it. Where the count shows that a drawn page is not the page at its index
  (rows before it are gone, or the count is only a bound) a load reads it again under the guard, once no
  editor is open.
- **A count gives way.** The next request on a database does not wait for a `COUNT(*)` in flight:
  `desktop-host.js` `countRows` ends it, and asks for the count again once the database has had no call
  for 100 ms, or after 1 s. The queue and its order stay as they are: the count keeps its turn and
  answers `{stopped: true}`, which is a result and no error. Natively a `fetchTableCount` asked with
  `yields` runs on the runtime's thread pool as a console statement does and is held beside the console
  runs (`native-host.js` `yieldsToAStop`); `countGivesWay` sends it the console's stop as the next call
  is queued. SQLite rolls nothing back for an interrupted read, and the count's signal is let go as it
  settles, so a late stop reaches neither the next frame nor its write; a read ended this way is no
  failed run (`readFirstColumnQuietlyAsync`). On WebAssembly the count's progress handler reads the
  pending word (`countStopControl`): without shared memory the count runs to its end, as does a bare
  `COUNT(*)` over a table, which SQLite reads in one step. A count gives way three times
  (`COUNT_STOPS`) and is then let through, so it ends while the user goes on. `startKeyOrderRead` says
  an edit is coming and starts a read the count would stop, so the count waits the full second then. A
  count of a table or of filters the page has left answers `{superseded: true}` and is not asked again,
  the same count asked twice is one, and one the engine refuses beside an open cell read session is asked
  again. The page sets no deadline of its own for the whole of it (`rpc-constants.js`): the calls it gives
  way to may take any time, and the query timeout bounds each run. Outside a session transaction each run
  holds the shared lock no longer than the whole count did, and the wait holds none.
- **Kept row counts.** The page drops its counts on every table click, tab switch and refresh. The engine
  keeps the last unfiltered count of each ordinary table (`fetchTableCount`, `rowCountStamp`) and answers
  it again only while `total_changes()`, `data_version`, the schema cookie and the native shim's
  `schemaGeneration` (in WebAssembly `schemaFactsEpoch`) all read as they did before it was counted. Any
  row this connection writes to any table drops it, so an edit or its undo counts again. Never kept: a
  filtered count, a view's, a virtual table's, a `sqlite_` table's, and any on a paged WebAssembly file.

## Undo history

- Undo history: the ENGINE keeps it (`viewer/worker/engine-history.js`, the same code on
  both engines). An edit, row delete, insert or import writes what its undo needs (each
  cell's prior and stored value, or the rows' images) into a TEMP table of its own
  (`temp."__sqlx_h<id>"`, `<id>` an integer the engine mints) or, at most 64 cells or rows
  and 1 MiB (`SMALL_ENTRY_LIMIT`, `SMALL_ENTRY_BYTES`: a shared entry is held twice while it
  is copied), into the shared tables of its shape (`sharedShape`: the work table
  `temp."__sqlx_w_<shape>"` its SQL writes and reads, emptied when the operation or replay
  ends, and the store `temp."__sqlx_s_<shape>"` that keeps it by id, so no small operation
  changes the TEMP schema), and a row of
  `temp."__sqlx_history"`, in the savepoint of the change itself, and answers a handle
  (`history: {id, bytes, …}`). The page's `ModificationTracker` keeps the handle, never the
  cell or row values (a view's entry still carries its definitions); undo and redo send `undoHistoryEntry`/`redoHistoryEntry` with the id
  and, natively, what the page showed of a cell edit's rows, to be compared ("A change of rows is held against what their page showed"). A replay is
  set based (`UPDATE … FROM`, OR ABORT) where nothing can see the write order, else ordered
  (a TEMP view whose INSTEAD OF triggers run one UPDATE a unit), and writes a cell only where
  it still holds exactly what the history recorded. A unit is a cell of a rowid edit, else a run
  of a row's adjacent cells, and `orderedPass` reads the units by the batch's shape: one value
  column where every unit is one cell (whole columns selected), the history joined to itself on
  its key, a copy a column, where every unit is a whole row (`unitJoinPays`: from 10 rows, to 60
  columns), else two aggregates a column over each run. A replay that has to be ordered where the edit was not (an index
  made since) names the entry's rows first (`nameRows`). The units and their order are the same by
  each: `engine_history_write_order.test.ts` and the native lane's `history-write-order/*` hold
  every write of each shape, logged by triggers, to the traces of the one query there was before.
  A row entry names every column in one expression, joined in groups (`joinExpressionTerms`: SQLite takes
  no expression more than 1,000 deep), and its table holds the row's columns beside its order and identity:
  past 1,998 columns, a delete, an added row and an import are refused before anything is written (`createRowTable`).
  TEMP is transactional, so the history
  lives with the session: a Save (COMMIT) keeps it; a ROLLBACK takes back the entries made
  since the last Save, and the host follows a console one (`reconcileConsoleRollback`, from
  the worker's `trackConsoleTransaction`, which reads the transaction and the change counters
  statement by statement so a rollback inside a run cannot mask a change after it (the counters
  from the run's first statement that is not a SELECT or VALUES on, before it compiles: those two
  run under `query_only` and move none, `COUNTERS_NOT_READ`), and
  `markConsoleRun`'s TEMP mark, written before a run's first statement that is not a SELECT or VALUES), takes a console COMMIT as a Save, and marks the database clean
  only once it is the file again (`reconcileConsoleRun`'s `settle`). On the WebAssembly engine, which has no
  session transaction, a ROLLBACK goes back to a console `BEGIN` (or `SAVEPOINT`): that is the last Save only
  where the page had nothing unsaved and no change on its way when it sent the run that began it (`atFile`; a
  change asked for after the run can reach the engine before it) and the run changed nothing before it
  (`transactionBeganAtFile`), no export came since, the journal mode is not `OFF` and a `ROLLBACK` statement
  ended it. The run then answers `rolledBackToFile`, and the history goes back as natively. Any other
  rollback there is a change undo cannot cross, and the database stays Edited. A drop that a
  rollback took back is made again (`settleDrops`); a reopen, Refresh From Disk or
  `temp_store` change drops it all; a page reload loses it. The native engine sets `temp_store = MEMORY` at open, so no
  history reaches a temp file beside a guarded database. The tracker charges each entry's
  `history.bytes`, and what it keeps of the shown rows, against `maxUndoMemory` and keeps 100 entries. An unsaved change whose entry it let
  go is still in the database, so that stays Edited until a Save or a whole rollback, whatever is
  undone (`uncommittedEntriesEvicted`). A change undo cannot cross (a schema change, a console write)
  leaves the history like any other: nothing replays the desktop's history onto a file, so the
  tracker keeps no such run of entries whole and refuses no change for it (`neverReplayed`). Entries it lets go are dropped in the engine
  (`dropHistoryEntries`): evicted and cut ones once 64 ids or 1 MiB of their history wait,
  any other discard at once. Whatever the page sends, the engine charges an edit at least what
  its new values store and refuses an entry past 4,096 live ones or 1.25 GiB (`admitEntry`,
  in the catalog row's own INSERT, which sums the catalog's `bytes` column).
  Nothing in TEMP is trusted: the catalog and a shape's two shared tables must be exactly what
  the module makes, with no index of anyone else's on the shared ones, and no trigger may
  sit on a `__sqlx_*` TEMP object (`ensureTemp`, one statement before every write to them,
  replays included); rows a console put under an entry's next id are removed before it is
  stored; a catalog row's meta is checked before it
  reaches SQL text (`validMeta`), and 2^e for a REAL is `pow`, checked exact once per
  connection; every pragma and table on these paths names `main`. What an operation reads
  about its table (identity, rowid alias, declared types, insertable columns, encoding, the
  compiled UPDATE/INSERT/DELETE program checks) is kept per connection (`schemaFactsFor`) and
  dropped at the end of every message outside `SCHEMA_STABLE_METHODS` but the host's `BEGIN` and
  Save's `COMMIT` (by those exact texts: an edit after a Save finds them kept), with nothing kept while
  one runs, on any failed message, on the native shim's `schemaGeneration` (a ROLLBACK, a
  schema_version or writable_schema write, a failed run) and, where another connection can
  open the file, on the main schema cookie; a refusal is never kept. The SQL texts an edit and a
  row's image are written with are kept too, the last ones only (`editTexts`, `rowTexts`): for
  the very facts they were built from, compared as objects and only where those are frozen, so
  they go when the facts do. The history's statements
  stay prepared per connection (`keptHistoryStatements`, 64 at most, found by `===` from where
  the last search ended: the native engine's QuickJS missed long texts as Map keys); SQLite
  recompiles one whose schema changed. A long result column in a statement read on every
  operation has a short alias: the binding makes a property name of it on every row.
  JSON-merge batches (`json_patch`) keep their
  per-cell states in TEMP as well (`keepJsCells`) and replay row by row. The import
  fingerprint skips every one of these TEMP tables (`HISTORY_TEMP_OBJECTS_SQL`).

## Import

- **An import to the sidecar is one statement** (`worker.js` `importRowsInOneStatement`;
  the request is `viewer/src/core/import-request.ts`). Rows that name the same columns cross
  as one JSON text, bound as a value, and `INSERT ... SELECT ... FROM pragma.jsonb_each(?1)
  ... RETURNING rowid` writes them. QuickJS has no JIT: to parse, decode, check, bind and step
  100,000 row objects took it four times as long. The page sends that request to the native
  engine only; on WebAssembly, whose JavaScript is compiled, it was about as fast as a row at a
  time and slower for many columns. The worker takes both forms on both engines.
  What is stored, answered, refused and undone is what an INSERT a row gives
  (`importRowsOneAtATime`). Where one statement could differ, the rows go in one at a time:
  a WITHOUT ROWID or a virtual table, a foreign key to the table itself, a DEFAULT or CHECK
  that asks `changes()`, a row over the edit limit as a whole, and any refusal but a lock, a
  full disk and a constraint of a table without foreign keys. Rows that name different columns
  cross as objects, and so do rows with so many columns of decimals that SQLite would search
  each row longer than it saves (`MAX_STEPS_A_VALUE`).
  Numbers are stored as an edit stores them: a whole number JavaScript holds exactly is
  INTEGER, any other REAL, each the exact double. Both engines bind one past int32 as a double,
  so a row's own INSERT casts it back (`wholeNumberPlaceholder`). A column of short decimals crosses as
  integers of one power of ten, which SQLite divides; any other as mantissa and exponent.
  Two things differ: `CURRENT_TIMESTAMP` and the other forms of now in a DEFAULT are one moment
  for the whole import, and a full AUTOINCREMENT sequence ends the import alone, where the
  row's own INSERT ended the transaction with every unsaved edit in it.
  The order of the rows `RETURNING` answers is SQLite's to choose. It answers them as inserted,
  which the tests hold: `tests/unit/helpers/import-set-based-cases.mjs` compares the two ways
  value by value (`import_set_based.test.ts` on WebAssembly, native lane `import-set-based/*`).
