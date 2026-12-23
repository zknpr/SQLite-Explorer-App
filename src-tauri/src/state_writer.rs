//! The writer of the small files only the shell writes, `recents.json` and
//! `window-state.json`, on a thread of its own.
//!
//! `write_atomically` flushes the file and then its folder to the disk (on macOS two
//! full flushes, some 8 ms on an internal disk), and the changes come on the main
//! thread, which every open, menu and page call needs. So a change hands its content
//! over (`queue`) and goes on. One thread at a time does the writing, and a file's newer
//! content takes the place of one still waiting, so the last content queued is the one
//! the file ends with. The app waits for what is queued before its process ends
//! (`wait_until_written`: `finish_app_exit`, and the Windows updater's handoff).
//!
//! No page reaches this: nothing here is a command, and every path and every content
//! comes from the shell.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};

type Write = dyn Fn(&Path, &[u8]) -> Result<(), String> + Send + Sync;

pub(crate) struct StateWriter(Arc<Shared>);

struct Shared {
    queue: Mutex<Queue>,
    /// Signalled when `Queue::writing` turns false.
    idle: Condvar,
    write: Box<Write>,
}

#[derive(Default)]
struct Queue {
    /// What each file is to hold next, with the name its failure is reported under.
    waiting: BTreeMap<PathBuf, (&'static str, Vec<u8>)>,
    /// Whether a thread is writing. It turns false under the lock that finds nothing
    /// waiting, so a content queued after that starts another thread.
    writing: bool,
}

impl Default for StateWriter {
    fn default() -> Self {
        Self::with(write_if_changed)
    }
}

impl StateWriter {
    /// A writer that writes with `write`.
    pub(crate) fn with(write: impl Fn(&Path, &[u8]) -> Result<(), String> + Send + Sync + 'static) -> Self {
        Self(Arc::new(Shared { queue: Mutex::default(), idle: Condvar::new(), write: Box::new(write) }))
    }

    /// Has `path` hold `content` soon. A failure goes to stderr as "<what> save failed":
    /// there is no one left to answer.
    pub(crate) fn queue(&self, what: &'static str, path: PathBuf, content: Vec<u8>) {
        {
            let mut queue = self.0.queue.lock().unwrap();
            queue.waiting.insert(path, (what, content));
            if std::mem::replace(&mut queue.writing, true) {
                return;
            }
        }
        let shared = Arc::clone(&self.0);
        let started = std::thread::Builder::new().name("state-writer".into()).spawn(move || shared.write_waiting());
        if let Err(e) = started {
            eprintln!("no thread to save {what} on, saving it here: {e}");
            self.0.write_waiting();
        }
    }

    /// Returns once nothing is queued or being written.
    pub(crate) fn wait_until_written(&self) {
        let queue = self.0.queue.lock().unwrap();
        drop(self.0.idle.wait_while(queue, |queue| queue.writing).unwrap());
    }
}

impl Shared {
    fn write_waiting(&self) {
        loop {
            let (path, (what, content)) = {
                let mut queue = self.queue.lock().unwrap();
                let Some(next) = queue.waiting.pop_first() else {
                    queue.writing = false;
                    self.idle.notify_all();
                    return;
                };
                next
            };
            // A panic must not end the thread with `writing` set: the app would wait
            // for it at exit for ever.
            let written = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.write)(&path, &content)));
            if let Err(e) = written.unwrap_or_else(|_| Err("the write panicked".into())) {
                eprintln!("{what} save failed: {e}");
            }
        }
    }
}

/// Writes `content` to `path` as every store is written, unless the file holds it
/// already: opening the newest database again leaves the list as it is. Asked of the
/// file and not of what was last queued, so a save that failed is made again by the next
/// one of the same content.
pub(crate) fn write_if_changed(path: &Path, content: &[u8]) -> Result<(), String> {
    if crate::read_regular_file(path).is_ok_and(|held| held == content) {
        return Ok(());
    }
    crate::write_atomically(path, content)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    type Written = Arc<Mutex<Vec<(PathBuf, String)>>>;

    /// A writer whose every write says it began and then waits to be let go, and what
    /// it wrote.
    fn held_writer() -> (StateWriter, mpsc::Receiver<()>, mpsc::Sender<()>, Written) {
        let (began, begins) = mpsc::channel();
        let (go, gone) = mpsc::channel::<()>();
        let gone = Mutex::new(gone);
        let written = Written::default();
        let record = Arc::clone(&written);
        let writer = StateWriter::with(move |path, content| {
            began.send(()).unwrap();
            gone.lock().unwrap().recv().unwrap();
            record.lock().unwrap().push((path.to_path_buf(), String::from_utf8(content.to_vec()).unwrap()));
            Ok(())
        });
        (writer, begins, go, written)
    }

    const SOON: Duration = Duration::from_secs(30);

    /// The caller goes on while a write is under way, and of what it queues meanwhile
    /// only the last content of each file is written, after the one under way.
    #[test]
    fn a_change_does_not_wait_for_the_disk_and_the_last_one_wins() {
        let (writer, begins, go, written) = held_writer();
        let (list, zoom) = (PathBuf::from("recents.json"), PathBuf::from("window-state.json"));
        writer.queue("recents", list.clone(), b"a".to_vec());
        begins.recv_timeout(SOON).expect("the first write begins");
        // Each of these returns though the first write has not: it is let go below.
        writer.queue("recents", list.clone(), b"a b".to_vec());
        writer.queue("zoom", zoom.clone(), b"1.1".to_vec());
        writer.queue("recents", list.clone(), b"".to_vec());
        assert!(written.lock().unwrap().is_empty(), "the first write is still under way");
        for _ in 0..3 {
            go.send(()).unwrap();
        }
        writer.wait_until_written();
        assert_eq!(
            *written.lock().unwrap(),
            [(list.clone(), "a".to_string()), (list, String::new()), (zoom, "1.1".to_string())]
        );
    }

    /// The wait at exit covers the write under way and everything queued behind it, and
    /// a writer that was idle takes work again.
    #[test]
    fn the_wait_at_exit_covers_everything_queued() {
        let (writer, begins, go, written) = held_writer();
        let writer = Arc::new(writer);
        writer.wait_until_written();
        for round in 1..=2 {
            writer.queue("recents", PathBuf::from("recents.json"), b"first".to_vec());
            begins.recv_timeout(SOON).expect("the write begins");
            writer.queue("recents", PathBuf::from("recents.json"), b"last".to_vec());
            let (done, waited) = mpsc::channel();
            let exiting = Arc::clone(&writer);
            let exit = std::thread::spawn(move || {
                exiting.wait_until_written();
                done.send(()).unwrap();
            });
            go.send(()).unwrap();
            begins.recv_timeout(SOON).expect("the queued write begins");
            assert!(waited.try_recv().is_err(), "the wait ended before the last write");
            go.send(()).unwrap();
            waited.recv_timeout(SOON).expect("the wait ends with the last write");
            exit.join().unwrap();
            assert_eq!(written.lock().unwrap().len(), round * 2);
            assert_eq!(written.lock().unwrap().last().unwrap().1, "last");
        }
    }

    /// A write that fails or panics ends neither the thread nor the wait at exit.
    #[test]
    fn a_failed_write_does_not_stop_the_next() {
        let written = Written::default();
        let record = Arc::clone(&written);
        let writer = StateWriter::with(move |path, content| match content {
            b"fails" => Err("disk full".into()),
            b"panics" => panic!("a write that panics"),
            _ => {
                record.lock().unwrap().push((path.to_path_buf(), String::from_utf8(content.to_vec()).unwrap()));
                Ok(())
            }
        });
        for content in ["fails", "panics", "kept"] {
            writer.queue("recents", PathBuf::from("recents.json"), content.into());
            writer.wait_until_written();
        }
        assert_eq!(*written.lock().unwrap(), [(PathBuf::from("recents.json"), "kept".to_string())]);
    }

    /// A file that holds the content already is left alone; one that does not, because a
    /// save failed or something else changed or removed it, is written again.
    #[test]
    fn only_a_file_that_already_holds_the_content_is_left_alone() {
        let dir = crate::tests::scratch_dir("state-writer");
        let path = dir.join("recents.json");
        let writer = StateWriter::default();
        let save = |content: &str| {
            writer.queue("recents", path.clone(), content.into());
            writer.wait_until_written();
        };
        // A write replaces the file (a new one is renamed over it), so a second name for
        // the old one tells whether there was one.
        let replaced_by = |content: &str| {
            let witness = dir.join("witness");
            std::fs::hard_link(&path, &witness).unwrap();
            save(content);
            std::fs::write(&witness, b"through the second name").unwrap();
            let same = std::fs::read(&path).unwrap() == b"through the second name";
            std::fs::remove_file(&witness).unwrap();
            !same
        };
        save("one");
        assert!(!replaced_by("one"), "the same content is not written again");
        // The check above changed the file through its second name.
        assert!(replaced_by("one"), "a file changed since is");
        assert!(replaced_by("two"), "and so is a new content");
        std::fs::remove_file(&path).unwrap();
        save("two");
        assert_eq!(std::fs::read(&path).unwrap(), b"two", "a file that is gone is made again");
        // A save that fails (a folder is in the way) is made by the next one.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        save("two");
        assert!(path.is_dir());
        std::fs::remove_dir(&path).unwrap();
        save("two");
        assert_eq!(std::fs::read(&path).unwrap(), b"two");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
