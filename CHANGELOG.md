# Changelog

## Unreleased

- On the native engine, undoing every unsaved change now frees the file for other programs also when
  queries ran in the SQL console in between. Before, the file stayed locked until the next Save. It
  still does after a statement other than a `SELECT`, or a `VALUES` or `WITH` that only reads.
- On Linux and Windows, when the app has crashed, each file opened while the system still holds the
  crashed process starts a copy of the app. Files opened later now come to one of these copies as tabs,
  if the process is gone within 30 seconds. Before, each of them started one more copy for as long as the
  first was open.
- The Batch Update panel now closes when the selection of its cells ends with an edit, a change in the
  value window, a clear or a dropped column. Before, it stayed open with the old value, and its Apply did
  nothing.
- On the WebAssembly engine, a `BEGIN` in one SQL console run and a `ROLLBACK` in a later one no longer
  mark the database as edited when it is as saved again, also where changes were made in between. Before,
  every such `ROLLBACK` did. It still does where changes were already unsaved at the `BEGIN`, after a Save
  in between, for a `ROLLBACK TO` a savepoint, and with `PRAGMA journal_mode = OFF`.
- On the native engine, the app now keeps a copy of unsaved edits in memory. If a read fails or the
  disk fills up during Save, it puts the edits back when it can. They stay unsaved. You can try Save
  again. If another program has changed the same data, the app keeps your edits aside and offers
  Try again and Discard changes below the table. Further edits, saves and exports wait until your
  edits are back or you discard them.
  Recovery stops at a write in the SQL console, a change to the schema or a view, or the limit on
  the copy (256 MB). The app tells you how many changes came back. A table that could not be read
  during the error can be read again without closing the database.
- When a database folder moves, the app keeps your unsaved edits while it waits for the folder to
  return. On a Mac, the native engine can also resume work when a drive returns with the same file
  in the same place. You can save the edits it recovered. Reopening the file clears the undo history
  from before the last Save. This drive recovery applies to rollback journals only. Databases in WAL
  mode have to be opened again and lose their unsaved changes.
- On the native engine, if SQLite rolls back the transaction in the middle of a change, the rest of
  that change stops too. Previously, part of it could reach the file before Save.

## 0.5.4

### Unsaved changes

- When Add Row, Add Column, Create Table, a delete or saving a view fails and its dialog is closed by
  then, a message that stays now gives the reason and what was typed, up to 200 characters of each
  value. On the native engine, SQLite can take back every unsaved change with such a failure, as on a
  disk error. The app then loads the table again, which closes the dialog. Before, it did not say that
  the changes were gone.

### SQL console

- On the native engine, a change in the SQL console behind a `COMMIT` or `ROLLBACK` in the same run now
  waits for Save like any other change. Before, it was written to the file at once and not shown as
  unsaved. After such a change, statements that cannot run in an open transaction (`VACUUM`, `BEGIN`,
  some `PRAGMA`s) no longer run or have no effect: put them right behind a `COMMIT`. When such a run
  fails or is stopped, the console says whether its changes were kept.
- The SQL console now says when SQLite ignored a `PRAGMA foreign_keys` because a transaction was open,
  and how to change the setting. On the native engine that is so for every run that does not end the
  transaction first. Before, the run looked as if it had worked.
- On the native engine, a run in the SQL console that leaves nothing unsaved no longer keeps the file
  locked for other programs. Before, it could until the next Save, as after an `UPDATE` that matched no
  row while another program was reading the file. The console still says that the database is locked
  then, and now also shows what the run had read; temporary tables the run made are gone. A `BEGIN` or
  `SAVEPOINT` left open behind the script's own `COMMIT` or `ROLLBACK`, with nothing changed in it, ends
  with the run too.
- In the SQL console, `PRAGMA auto_vacuum` between FULL and INCREMENTAL, `PRAGMA default_cache_size`
  (WebAssembly engine), `PRAGMA "incremental_vacuum"` with the name in quotes, and a pragma that gives an
  empty file its first page, such as `user_version = 0`, now count as unsaved changes. Before, they did
  not, and on the native engine they changed the file at once.

### Native engine

- On Macs with Apple silicon, SQLite in the native engine is now compiled with a recording of the work
  the app gives it. Measured on one Mac, it takes about 15% less processor time for full-text
  searches, about 12% less for batch edits and for undoing or redoing large changes, about 8% less for
  imports, and about 6% less at the median of 152 operations.
- The native engine's runtime includes the changes of txiki.js up to December 30, 2026.

## 0.5.3

### Unsaved changes and Save

- On the native engine, when reading the file fails, as on a network drive that went away, SQLite can
  take back every unsaved change. The app now says so in a message that stays, and loads the table
  again. Before, it went on showing them as unsaved, and a later Save could say
  "Saved" although only the changes made after the error were written. Until the table is loaded
  again it may still show the lost changes: a Save then says that they were lost instead of "Saved".
- On the native engine, a value that cannot be read from the file no longer leaves the database
  unusable until it is opened again.
- On the native engine, when the app cannot look at the database file for a moment, as when its
  folder cannot be opened, it says so and keeps your unsaved changes. Before, it took the file for a
  replaced one and dropped them.
- When another program is using the database, Save waits and finishes by itself as soon as that
  program is done. The footer says so and can cancel it. A change made meanwhile ends the wait: save
  again to write everything.
- After an undo that leaves nothing unsaved, other programs can write to the database again without a
  Save. After an undo of a very large change (about 1,600 cells or 1 MB) they still cannot.
- On the WebAssembly engine, Save checks right before writing that the file is still the one the
  database was read from. When a linked folder on its path leads to another file by then, Save
  says that the file changed, and the unsaved changes stay.
- On the WebAssembly engine, a Save that cannot look at the file says why, or names the hold of
  another program (Windows), instead of saying that the file changed on disk.
- When Save finds that the file changed on disk, the message names File > Refresh From Disk
  instead of a Reload Database button that is not there.
- On the WebAssembly engine, `PRAGMA journal_mode` run in the SQL console counts
  as an unsaved change when it puts the database in WAL mode or takes it out:
  the title and the tab show it, and closing asks before it is lost.

### When another program uses the database

- When another program has changed a row since the table was read, deleting or editing it now asks
  first, on the native engine. The question shows the first difference and offers to load the table
  again or to go on anyway. A delete asks when any value shown has changed; an edit when its own cell
  has, or most of the row's other values. Of a value too large for the grid to show in full, it notices
  a change of the size or of the part shown.
- Undo and redo of a saved cell edit no longer write into another row when another program has
  deleted the edited row and its id was used again, or has run `VACUUM`. They are refused, as for a
  cell that has changed.
- When another program has a database locked and the app opens a copy of it, the
  status line now says so, and what to do: close that program, then use
  File > Refresh From Disk, which opens the file itself again.
- Refresh From Disk no longer closes the tab when another program has the
  database locked. The tab shows a copy and says so, or, if the file cannot be
  read, the reason and a Reload Database button.

### Opening files

- On Windows and Linux, a file opened from the file manager or a terminal while the app runs now
  opens as a tab in the running app, in the window used last, instead of starting a second copy. If a
  window already has the file open, that window comes to the front. If the window has no room for it
  (16 databases), another one or a new one opens it. Starting the app again without a file opens a
  new window. On Windows, a copy started as administrator stays separate.
- When you open or drop more than 16 databases at once, the first 16 open and a message
  says from which one on they were not. Before, the rest was left out without a word.
- When a window already has 16 databases open and a file cannot open in it, a message names the
  file and says what to do. Before, only the status line said so.
- On macOS, when you open more than 16 databases with the app closed, the same message names those
  that did not open. Before, they were left out without a word.
- A new database that you save for the first time is now listed in Open Recent.
- A folder opened with the app on macOS is refused with a message that names it, and no longer
  listed in Open Recent.
- A file without a database extension that you pick in the Open dialog or open from Finder has
  to be a SQLite database. If not, a message says so. An empty one no longer opens as a new
  database.

### Links

- A database opened by a symbolic link opens as the real file on every system and can be
  edited. The tab, Open Recent and Save use that file, and the link stays as it is.
- Open Recent does not open an entry that is a link now, also one that 0.5.1 made for a link: a
  message names the file it leads to. Open that file once with File > Open Database.
- Through a link, only a SQLite database opens, or an empty file with a database extension.
  Anything else is refused with a message.

### Messages and export

- With rows selected, the export dialog also offers the whole table: every row,
  the ones a filter hides included. The selected rows stay the default.
- The export dialog says that every row is exported when a filter is on and no row is selected.
- When a table's columns cannot be read, the message says why. Two clicks on one table no longer
  show an error for a moment.
- The message for a database that cannot be opened or read again no longer starts with an
  internal error code.
- After an update whose restart you put off, the message now says that the new version starts once
  you quit the app and open it again.
- The label of the red buttons, as on "Go on anyway" and "Delete", is readable in every theme.

## 0.5.1

### Speed

- Importing CSV or JSON on the native engine takes about a quarter of the time:
  100,000 rows in 0.35 s against 1.5 s in 0.5.0 (Apple Silicon Mac).
- Adding or deleting a single row takes a quarter to a half less time on both
  engines, and editing a single cell about a tenth less on the native engine and
  about a third less on the WebAssembly engine. The first change after a Save is
  faster too, most of all in tables with many columns.
- The grid does about half the work in a fast scroll, and clicking a table,
  undo and redo no longer rebuild the list of tables.
- On the native engine, tables with BLOBs or integers past 2^53 open and scroll
  as fast as others.
- Paging through a sorted table with an `INTEGER PRIMARY KEY` no longer slows
  down with the page number.
- On the native engine, a filter with few matches is found faster in a large
  table sorted by an indexed column. Some other filtered pages take a few
  milliseconds longer.
- On a later page of a large table, Refresh From Disk, undo and console changes
  show the rows before the table is counted. Going back to an unchanged table
  no longer counts its rows again.
- Undoing a large edit of several columns in a table with unique, check or
  foreign key rules is several times faster, and clearing a large selection no
  longer freezes the grid.
- Saving a large cell to a file takes a fraction of the time.
- Table exports to CSV, JSON and SQL take a tenth to a quarter less time on both
  engines.
- The first edit in a very large `WITHOUT ROWID` table waits about a quarter
  less for the check of the key order: at ten million rows an edit sent at once
  took 0.26 s against 0.36 s in 0.5.0 (median, native engine, same Mac). Viewing
  such a table with indexes no longer keeps a processor core busy in the
  background.
- Databases with thousands of tables open and refresh faster, and creating or
  changing tables and views is faster where there are many triggers.
- Closing a tab and opening a file no longer wait for a fixed pause or for the
  list of recent files to reach the disk.
- Starting the app by opening a file takes about a third of the processor time
  it took in 0.5.0, up to the moment the file shows (measured in the page
  alone, Apple Silicon Mac).
- You can click, edit and turn pages while the rows of a large table are still
  being counted.
- Large results in the SQL console show, scroll and open again faster.

### Editing

- A long scroll jump while a cell has the focus stays where you put it.
- An edit of several columns can still be undone after a `UNIQUE` index was
  made on its table.
- A JSON import stores whole numbers past 2,147,483,647 as integers. Before,
  3000000000 became 3000000000.0 in a column without a type and in a `TEXT`
  column.
- A sorted page shows row ids past 2^53 exactly.
- The WebAssembly engine, too, now keeps the invisible character U+FEFF at the
  start of a text or a name.
- Text typed in a cell, the inspector, Add Row or Batch Update is stored the way
  SQLite stores it: leading zeros, a plus sign, hexadecimal and long numbers in
  a `TEXT` column stay as typed. The line breaks of a text stay as they are.
- Text typed in a cell is stored when you click elsewhere, also on another page,
  a sort or a filter, and the app asks about it when you close the tab, the
  window or the app. So is text typed while an earlier one is still being
  stored, and Save includes it.
- A text that the database refuses stays in its cell when the rows are drawn
  again, and the rows marked on the screen are the ones that Delete removes.
  Where its cell is gone, the line at the bottom repeats the text.
- A text wider than its cell stays on one line while you type it, and the reason
  of a refused text goes away with the text when you press Escape.
- Format JSON and Compact JSON change white space only.
- Batch Update keeps what you typed when an update is refused or cancelled, and
  an emptied field says that it stores an empty string.
- Replace can be used again after you cancel its file chooser. Before, its
  button stayed on "Selecting..." until the inspector was closed.
- Replace takes a UTF-16 text file and shows the new value in the grid. In a
  UTF-16 database it takes a cell's own saved file in every language, and asks
  for a byte order mark where a file could be UTF-8 or UTF-16.
- An import that ends after you switched to another database says how it ended,
  and in which database.
- An edit is refused, with the reason, when another program changed the cell
  while it was on your screen (native engine).
- Undo works for added, imported and deleted rows in tables of up to 1,998
  columns.
- A new table, an import, a deleted row or a changed setting is no longer
  reported as failed after 60 seconds while it is still being made.

### Saving

- Save, undo, redo and the SQL console wait for the changes asked for before
  them, and "Saved" means that those changes are in the file.
- A change made while the file is being written stays marked as unsaved.
- With Auto-Commit on, a change whose save is refused stays in the database as
  unsaved, and a line at the bottom says why. Undo and redo are saved too.
- After a failed Save that lost the changes, the next Save no longer says
  "Saved". Errors say when unsaved changes were discarded with them.
- A change that the database refuses no longer keeps other programs from
  writing when nothing is unsaved.
- Closing a tab, a window or the app asks about a change that is still being
  made.
- The Return key no longer discards unsaved changes in the question that asks
  about them when you close a window, quit or update. Only a press of the button
  that says so does.
- A click on a database tab counts also when the tabs change under the mouse,
  as after typing in a cell.
- Closing a database without saving no longer leaves a journal file beside it,
  except where taking back a very large change does not end in time.
- On the WebAssembly engine a save is refused, and your edits stay, while
  another program is writing the file or has just opened it in WAL mode, and
  when another program changed the file at the moment of your last save.
- On Windows, a save on the WebAssembly engine that fails because another
  program has the file open says so, instead of "Access is denied".
- A long statement in the SQL console is no longer given up after ten minutes.
- Point at the line at the bottom to read a message that is too long for it.
- When macOS ends the process that shows a window with unsaved changes, the
  window loads again and says that they are lost. Before, it stayed empty.

### Opening files

- A database picked by a symbolic link in Open Database opens read-only and
  names the file to open instead. The real file opens, and can be edited as
  usual, from Finder and the Open dialog on macOS, and on Linux when the app is
  started with the link.
- When several files are opened at once, the line at the bottom names each one
  that could not be opened, also when others open after it.
- Refresh From Disk opens the new file when the old one was replaced, and finds
  FTS3 and FTS4 tables that another program added.
- On the WebAssembly engine, a database that another program writes while it is
  being opened or refreshed is read again, so that old and new rows are not
  mixed. If the writing goes on, the app says so.
- A file whose tab was closed while it was being refreshed can be opened again
  in the same window.
- Opening a file no longer closes the empty untitled.db while the SQL console
  is still working in it.
- Configuration asks before it puts a database with FTS3 or FTS4 tables in WAL
  mode, where they cannot be shown.
- Tables whose names start with "sqlite", and tables that use another program's
  own collation, can be opened and exported.
- A column that another program renamed or removed is reported, instead of
  shown as its own name in every row.

### Export and SQL console

- The SQL console shows and exports integers past 2^53 exactly.
- Tables exported as SQL keep Windows line ends.
- An export of selected rows says so, and an export says how it ended also
  after you switch to another database.

### Settings

- Configuration no longer offers Journal Mode OFF: Save, undo and discard need
  a journal.
- Configuration says when SQLite did not take a setting, such as Auto Vacuum,
  and what the change needs.
- A setting changed in one window applies in all of them, and saving one no
  longer puts back an older value of another. A `settings.json` that is not
  valid JSON is kept beside the new one.
- Started from a terminal in the background and left running after `exit`, the
  app no longer stops at the next message it writes there (macOS and Linux).
  Closing the terminal's window still ends an app that was started in it.

### Updates

- On Windows, an update that waits for another open copy of the app now says so
  in the installer's own window, in front of the other windows, and goes on by
  itself when that copy is closed. In 0.5.0 its question could open behind the
  other copy.

## 0.5.0

On macOS and Linux, restart the app after updating from 0.4.1. Until then,
databases you open can use the WebAssembly engine, which refuses one that
another program has open in WAL mode.

If two tables, or two text keys in a `WITHOUT ROWID` table, differed only by the
invisible character U+FEFF, the native engine in 0.4.1 could edit or delete the
wrong one. Updating does not repair data that was changed this way, so check
such tables.

### Speed

- A database opens on the native engine in about half the time: 12 ms against
  22 ms in 0.4.1 (median, Apple Silicon Mac). The engine starts from a
  precompiled image, and it starts while the Open dialog is up.
- Long console scripts take less time on the WebAssembly engine: 20,000
  inserts 327 ms against 430 ms in 0.4.1, and 5,000 selects 36 ms against
  138 ms (measured with the engine alone, outside the app).
- The first edit in a `WITHOUT ROWID` table with millions of rows can take
  longer, because the app checks the order of the table's keys first. At ten
  million rows an edit sent at once took about 0.4 s (median, native engine,
  same Mac), against 7 ms in 0.4.1.

### Files

- A database is opened at the place you picked. If the file, or a folder on
  its path, has been replaced by a link since, the app refuses it and asks you
  to open it again.
- Saving or exporting over an existing file now also keeps its group (macOS
  and Linux) and its access list (macOS, Linux and Windows).
- On the native engine, an export to a network share is prepared on this
  computer's disk first, which takes a little longer. On macOS so is an export
  to a FAT or exFAT disk, and a table export to most external disks. If this
  computer's disk is too full, the message says so and names the folder.
- On macOS, the native engine first writes an export into an encrypted vault
  without encryption in the app's private cache on this computer's disk, and
  removes it afterwards.
- Windows: on a share that does not let the app set permissions, a file with
  permissions of its own is not replaced. The message asks you to save or
  export under a new name.
- A WebAssembly save right after another one on a network share is no longer
  refused as changed on disk.
- In the WebAssembly engine, Refresh From Disk now applies the maximum file
  size.
- The WebAssembly engine opens a file that you may not write as read-only and
  says so, as the native engine does. If the file becomes read-only while it is
  open, Save leaves it as it is and keeps your changes. Saving a new database
  over a read-only file is refused in the same way.
- When a save on the native engine fails at its last step, the message says
  that the changes may or may not be in the file, and the table is loaded from
  the file again.
- macOS and Linux: when another program removes or moves the `-wal` or `-shm`
  file of an open WAL database, the native engine can stop with a message. You
  then reload the database, without its unsaved changes and without changes
  that were only in the removed file.

### Editing

- After a cell edit the status bar says that the change is not saved yet, and
  names the key that saves it.
- Save includes the value you are still typing in a cell. Before, the app could
  say "Saved" without it. If the database refuses the value, nothing is saved
  and the message says why.
- On the native engine, a change made in the console while a Save is still
  running stays pending until the next Save. Before, it was in the file at once.
- With several databases open, a cell edit stays in the database you made it in
  when you change to another one right after it. Before, in the moment before
  the edit was stored, it could go to the same row of a table with the same name
  in the other database.
- Windows: Ctrl+S and Ctrl+O also work while you type in the SQL editor or
  another text field.
- Editing by key is refused in a damaged `WITHOUT ROWID` table whose keys are
  out of order, and rows that a damaged index lists but the table does not
  hold are shown read-only.
- A table with a generated column named `rowid` is read-only, as a table with
  any other column of that name already was.
- Confirmations show line breaks, hidden characters and long runs of blanks in
  a name as codes such as `\n`. A very long name scrolls in its own box, so
  the question and its buttons stay in view.
- The native engine stores, finds and exports text that contains the invisible
  character U+FEFF exactly as it is. Before, it could leave the character out.

### Copy, export and console

- When a copied cell could start a formula, the copy also carries an HTML
  table, so spreadsheets that read it paste that cell as text. This covers
  cells selected in the grid, text selected with the mouse and text selected in
  the cell inspector's preview. Text copied from an edit box stays plain text.
- Select All in the cell inspector's text preview selects the text shown there,
  also when it fits on one page.
- CSV export quotes values that hold a semicolon or a tab.
- Completing a table or column name in the console inserts exactly that name,
  also when it contains a quote.
- The console's completion list uses the theme's colors.
- The console refuses `EXPLAIN` of a `PRAGMA` that can change a setting, because
  SQLite would change it. `EXPLAIN` of one that only reads still runs.

### Updates

- Before it installs an update, the app reads the version on disk again and
  refuses to replace it with an older one.
- Linux: the administrator prompt runs a small helper that checks the package
  again before it installs it. The first update to use it is the one after
  0.5.0.
- Windows: if the app is open when you run the installer or the uninstaller
  yourself, it asks you to save your changes and close the app, and waits.
  Before, it offered to end the app, and unsaved changes were lost.
- Windows: an update started in the app does the same for other copies of the
  app that are open, such as one for each file opened from Explorer. Before, it
  ended them, and their unsaved changes were lost.

### Native engine

- The native engine uses SQLite 3.55.0. The WebAssembly engine stays on
  3.54.1.

## 0.4.1

### Speed

- Batch edits (a multi-cell paste), their undo and redo, and large deletes
  and their undo are much faster on both engines. Each statement is compiled
  once per edit instead of once per cell, and a batch is replayed in a few
  set-based statements where the table allows it.
- `WITHOUT ROWID` tables are edited and replayed in fewer statements a row.
- The SQL console reads a `SELECT` only as far as its row limit, so a query
  over a large table answers at once.
- The WebAssembly engine reads grid pages as packed rows. On the native
  engine SQLite packs each grid page itself, and a page and the next ones in
  a table open several times faster.
- Editing a cell, deleting a row and inserting a row are faster on both
  engines.
- Console reads answer faster: a console run is one round trip, and on the
  native engine SQLite writes each row of a read as it goes. A small read
  such as `SELECT count(*)` takes a fraction of a millisecond.
- CSV, JSON and SQL export are faster on both engines, most of all on the
  native engine: SQLite writes each line, and the file is synced once.
- Opening a database is faster on the WebAssembly engine, which also opens
  the FTS3/FTS4 files the native engine hands it: its worker starts while the
  file is read, the first open after launch uses the worker that is already
  running, and while a WebAssembly database is open each window keeps a spare
  worker ready (about 10 MB of memory, Activity Monitor's Memory column).
- Reopening a database is faster on both engines. After a native open the
  window keeps the next engine process ready (about 12 MB); the WebAssembly
  engine reopens a file that has not changed since you closed it from the
  copy it read (at most 64 MiB a file and 128 MiB a window, kept for 5
  minutes after the close), and reads the file again if anything changed it.
- Undo history is kept by the engine that holds the database. An edit, a row
  delete, an insert or an import records what its undo needs there, once;
  undo and redo name the entry and the engine replays it in a few statements.
  Batch edits, large deletes and imports, and their undo and redo, are faster
  on both engines, and their history no longer passes between the page and
  the engine.

### Fixes

- A WebAssembly save is no longer refused as changed on disk after macOS hands
  the app a file it already has open (Finder, `open`), or after anything else
  changes only the file's attributes. As in the VS Code extension, when only
  the file's change time moved, the save compares the file's contents with
  what the app read or last saved, and goes ahead if they match; a reopen of
  such a file takes the copy the app kept.
- Switching back to a database brings back its own scroll position; it showed
  the position of the database you had just left.
- On the native engine, an edit made while a Save or a console `ROLLBACK` was
  still finishing could reach the file before the next Save; it now stays
  pending until you save.
- Changing the journal mode or another pragma no longer marks a database with
  nothing to save as edited (Quit no longer asks about it); on the WebAssembly
  engine a change Save has to write, such as into or out of WAL, still does.
- Undo and redo of a batch edit that moved a unique value from one row to
  another (or along a chain of rows) were refused with a UNIQUE constraint
  error. Undo now replays the edit backwards and redo forwards.
- A batch edit on a `WITHOUT ROWID` table could be refused with a UNIQUE
  constraint error where the same edit on an ordinary table went through; it
  now writes its cells in the order the edit names them.
- The native engine exports tables of more than 65,535 rows.
- The WebAssembly engine opens databases larger than 24 MiB, deletes more
  than a few thousand rows of a wide table, and imports as many rows as the
  undo memory setting allows (a fixed 32 MiB message limit refused a
  100,000-row import).
- The native engine keeps a REAL zero's sign (`-0.0`) in the history of row
  deletes and inserts, and on both engines their undo and redo are refused
  when a zero's sign changed outside the app's history.
- A SQL console script that rolls back changes made before it ran (`ROLLBACK`,
  also with a `BEGIN` after it, or `ROLLBACK TO` a savepoint made in the
  console) now refreshes the grid, and the undo history follows it: back to
  the last Save, or, where the app cannot tell how far the rollback went,
  ending at the console run, as after any console change. The history could
  keep the rolled-back edits, or an undo the rollback took back, and Save
  then wrote values the grid did not show.
  A console `COMMIT` on the native engine counts as a Save, and a change made
  after a `ROLLBACK` in the same script keeps the database marked unsaved.
- The SQL console has a Stop button while a statement runs. A read stops at
  once and keeps your unsaved edits. A statement that writes inside an open
  transaction (on the native engine, any write while there are unsaved edits;
  on the WebAssembly engine, inside a console `BEGIN`) is no longer stopped by
  the query timeout, since stopping it rolls the whole transaction back with
  the unsaved edits: past the timeout the console says it is still running,
  and Stop first asks "Stopping this statement discards all unsaved changes to
  <database> (N edits since the last Save). Stop anyway?", with Keep running
  as the default. Stop and discard takes the database and its undo history
  back to the last Save (on the WebAssembly engine, to the console's `BEGIN`)
  and the console says what was discarded. A write with nothing unsaved to
  lose stops without asking. Reads still stop at the timeout. On the
  WebAssembly engine Stop is offered only where the page's memory reaches
  its worker shared; elsewhere it says why.
- A SQL console run is no longer abandoned by the page after 60 seconds while
  it keeps running: the console waits for its answer, or for Stop.
- On the native engine, a SQL console that set `PRAGMA query_only = 1` no
  longer refuses every later run: `PRAGMA query_only = 0` lifts it, and a
  `ROLLBACK` takes the database and its undo history back to the last Save.
  While it is set, reads still answer an error.
- Closing a database no longer switches away from a tab you selected while
  the close was finishing.
- Undoing a row delete, an insert or an import no longer leaves columns empty
  when the SQL console made a TEMP table of the same name.
- On the native engine, a SQL console value with no placeholder to land in is
  refused naming the count, as on the WebAssembly engine ("cannot bind 1
  positional parameter: …"), for a run and for a plan.

### Updates

- Windows: the app hides its windows once you agree to install, checks again
  for unsaved work before the installer starts, and does not start it while a
  window could not be hidden.
- A download larger than 512 MiB is abandoned.
- After you choose Later to restart into an installed update, the app checks
  for no further updates until it restarts.

### Windows

- The native engine's processes end with the app, even when the app is ended
  from outside (Task Manager, a crash), so no engine process keeps a database
  open after it.
- A native query that reached its time limit was sometimes reported as
  interrupted instead of timed out.

### Linux

- The SQL console's Stop works on the WebAssembly engine too. WebKitGTK
  shares memory with a page's worker only when JavaScriptCore's
  SharedArrayBuffer option is on, so the app turns it on for its own pages
  (`JSC_useSharedArrayBuffer=1`, never passed to the programs it starts). A
  value you set yourself is kept; with `0` the console works and Stop says
  why it is unavailable.

### Native engine

- The engine refuses the `temp_store_directory`, `data_store_directory` and
  `lock_proxy_file` pragmas, which name a file or directory outside the
  database. The runtime's own authorizer refuses them as well as the app.
- One request can make the engine use only a bounded amount of memory.
- txiki.js runtime `b9415b58`.
- The query-plan library writes the console's rows
  (`sqlite_explorer_console_row`); every platform's library was rebuilt from
  the pinned toolchains.

## 0.4.0

### One repository

- The viewer, its workers and the native engine's worker are developed and
  built here, in `viewer/`, starting from the SQLite Explorer extension's 1.9.0
  viewer. Building the app no longer needs the extension's repository.
- From that viewer: the WebAssembly engine opens R*Tree tables and has SQLite's
  math functions; the native engine reports SQLite's own error messages; views
  and triggers that quote strings in double quotes work on the native engine;
  edits no longer delete rows silently in tables declared `ON CONFLICT REPLACE`;
  wide tables show fewer rows per page so their values arrive whole; console
  parameters bind as SQLite reads the same number in SQL; a save retries
  briefly while another program reads the database.

### Updates

- The app can update itself: SQLite Explorer → Check for Updates…, and, if
  you agree when the first launch asks, a check when the app starts, at most
  once a day. A newer version is downloaded from the project's releases, then
  the app asks before installing it, and again when a window has unsaved
  changes. Updates are signed
  with the project's update key, kept offline; the app installs nothing else.
  macOS replaces the app, Windows runs the new installer, and Linux installs
  the new `.deb` through the administrator prompt.

### Unsaved work

- Refresh From Disk asks before it discards unsaved edits, from the menu, its
  shortcut and the sidebar button; Cancel keeps them.
- A page reload (F5, a context menu's Reload) is refused while the window has
  unsaved edits.
- Export Database with unsaved edits asks to save them first, instead of
  cancelling without a word.
- A Save As or export refuses a destination that is an open database, one of
  its `-wal`, `-shm` or `-journal` files, or a name SQLite would read as one.
- The WebAssembly engine refuses to read, or save over, a database another
  program has open in WAL mode or that has a log holding changes, so an older
  image cannot overwrite them.
- Edits larger than one 16 MiB native message (large deletes, batch updates,
  their undo and redo) go through in pieces on the native engine.
- A minimized window is brought forward before the app asks about unsaved
  changes.

### Windows

- Ctrl+Q, Ctrl+Shift+N, Ctrl+R, Ctrl+Shift+K and Ctrl+M work while the page has
  focus, and the browser's own reload keys do nothing.
- The Open, Import, Save As and Export dialogs belong to their window; they
  could open in the screen's corner, behind the app. Paths in messages no longer
  show the `\\?\` prefix.
- Files on FAT32 and exFAT volumes, paths past `MAX_PATH` and linked files are
  told apart correctly by the same-file and log checks.

### Linux

- Prompts, messages and file choosers belong to their window and are modal to
  it.
- The Debian package is named `sqlite-explorer`. Installing 0.4.0 replaces the
  `sq-lite-explorer` package of earlier releases.

### macOS

- The unsaved-changes prompt is a sheet on its window.

### Packaging

- The app embeds only the viewer's pages; the native engine ships beside them
  once, not twice.
- Tauri 2.12.7.

## 0.3.2 — 2026-10-24

- The viewer from the extension's 1.8.3, on the SQLite 3.54.1 native and
  WebAssembly engines, with native exports limited to the paths the shell
  chooses.

## 0.3.1 — 2026-10-09

- On Windows, the app refuses every web request to a host other than its own
  before it leaves the machine. WebView2 sends a refused navigation's request
  anyway.

## 0.3.0 — not published

- A release workflow builds each package on its own system and drafts a
  release with checksums and build-provenance attestations.

## 0.2.0 — not published

- The first version: native menus, dialogs and file associations, the SQL
  console, the native engine with a WebAssembly fallback, multiple databases
  and windows, and atomic saves.
