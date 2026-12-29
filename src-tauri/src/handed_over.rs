//! What is handed over to a window to be opened (a drop, what macOS delivers, the start
//! arguments) is opened in the order it came, also where a file has to be looked into first.
//!
//! A link has to be resolved, and the file it leads to read, before anything keeps the path
//! (`real_file`). On a network volume that can take seconds, and these paths come on the main
//! thread, which every window needs. So the look runs on a thread of its own (`look_apart`)
//! and its answer comes back later. Each window's `Queue` holds what came after it until then,
//! at most `LOOK_WAIT`: a volume that never answers keeps back no other file for longer.
//!
//! No page reaches this: nothing here is a command, and every path comes from the system.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

/// How long what came later waits for a look. One that answers after that still opens its file,
/// after the others.
pub(crate) const LOOK_WAIT: Duration = Duration::from_secs(10);

/// What came at once, a drop or one delivery, with every file in it judged.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct HandedOver {
    /// The files to open, in order.
    pub(crate) files: Vec<PathBuf>,
    /// What the user is told about the others.
    pub(crate) refused: Vec<String>,
    /// A drop, which the page gets as one batch (`deliver_drop`).
    pub(crate) dropped: bool,
}

/// What `look_apart` reports of a look: `Overdue` once at most, then how it ended.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Look<T> {
    Answered(T),
    /// No answer yet after the wait.
    Overdue,
    /// It ended without one: it panicked.
    Failed,
}

/// Runs `look` on a thread of its own and returns at once. `report` gets what becomes of it, on
/// another.
pub(crate) fn look_apart<T: Send + 'static>(
    wait: Duration,
    look: impl FnOnce() -> T + Send + 'static,
    report: impl Fn(Look<T>) + Send + 'static,
) {
    let (answer, answered) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = answer.send(look());
    });
    std::thread::spawn(move || {
        let looked = match answered.recv_timeout(wait) {
            Err(mpsc::RecvTimeoutError::Timeout) => {
                report(Look::Overdue);
                answered.recv().ok()
            }
            looked => looked.ok(),
        };
        report(looked.map_or(Look::Failed, Look::Answered));
    });
}

/// One window's, oldest first. Each call answers what is due now, in order; the caller opens it
/// with the lock released.
#[derive(Default)]
pub(crate) struct Queue<T> {
    asked: u64,
    /// The looks that have not ended. One that is overdue has given up its place and still runs.
    looking: usize,
    /// While it is looked into, how many files it can be.
    waiting: VecDeque<(u64, Result<T, usize>)>,
}

impl<T> Queue<T> {
    /// Takes what needs no look: due at once unless something before it is still looked into.
    pub(crate) fn known(&mut self, handed: T) -> Vec<T> {
        self.asked += 1;
        self.waiting.push_back((self.asked, Ok(handed)));
        self.due()
    }

    /// Takes the place of what is about to be looked into, at most `files` files; `looked` fills it.
    /// `None` while `most` looks run already: each keeps its threads until it ends, so files on a volume
    /// that never answers would add up.
    pub(crate) fn ask(&mut self, most: usize, files: usize) -> Option<u64> {
        if self.looking >= most {
            return None;
        }
        self.looking += 1;
        self.asked += 1;
        self.waiting.push_back((self.asked, Err(files)));
        Some(self.asked)
    }

    /// What became of the look `id`. An answer whose place was given up is due by itself.
    pub(crate) fn looked(&mut self, id: u64, look: Look<T>) -> Vec<T> {
        if !matches!(look, Look::Overdue) {
            self.looking -= 1;
        }
        let place = self.waiting.iter().position(|(asked, _)| *asked == id);
        match (place, look) {
            (Some(place), Look::Answered(handed)) => self.waiting[place].1 = Ok(handed),
            (Some(place), Look::Overdue | Look::Failed) => {
                self.waiting.remove(place);
            }
            (None, Look::Answered(handed)) => return vec![handed],
            (None, Look::Overdue | Look::Failed) => {}
        }
        self.due()
    }

    /// What is known already and waits for a look before it.
    #[cfg(any(test, windows, target_os = "linux"))]
    pub(crate) fn waiting(&self) -> impl Iterator<Item = &T> {
        self.waiting.iter().filter_map(|(_, handed)| handed.as_ref().ok())
    }

    /// How many files can come of the looks something may still wait for. An overdue one is not counted:
    /// it may never end.
    #[cfg(any(test, windows, target_os = "linux"))]
    pub(crate) fn looked_into(&self) -> usize {
        self.waiting.iter().filter_map(|(_, handed)| handed.as_ref().err()).sum()
    }

    fn due(&mut self) -> Vec<T> {
        let mut due = Vec::new();
        while let Some((id, handed)) = self.waiting.pop_front() {
            match handed {
                Ok(handed) => due.push(handed),
                Err(files) => {
                    self.waiting.push_front((id, Err(files)));
                    break;
                }
            }
        }
        due
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: [&str; 0] = [];
    const SOON: Duration = Duration::from_secs(20);

    /// What came first is opened first, whichever look answers first.
    #[test]
    fn files_are_opened_in_the_order_they_were_handed_over() {
        let mut queue = Queue::default();
        assert_eq!(queue.known("before"), ["before"], "nothing waits");
        let first = queue.ask(16, 1).unwrap();
        assert_eq!(queue.known("second"), NONE);
        let third = queue.ask(16, 1).unwrap();
        assert_eq!(queue.known("fourth"), NONE);
        assert_eq!(queue.looked(third, Look::Answered("third")), NONE);
        assert_eq!(queue.looked(first, Look::Answered("first")), ["first", "second", "third", "fourth"]);
        assert_eq!(queue.known("after"), ["after"]);
    }

    /// A look that does not answer holds neither who asked for it, nor for longer than the wait
    /// what came after; its file still opens when it answers.
    #[test]
    fn a_look_that_does_not_answer_holds_nobody() {
        let (reports, on_main) = mpsc::channel();
        let (let_go, held) = mpsc::channel::<()>();
        let mut queue = Queue::default();
        let slow = queue.ask(16, 1).unwrap();
        look_apart(
            Duration::from_millis(50),
            move || {
                held.recv_timeout(SOON).expect("asked for and gone on from while the look was still held");
                "slow"
            },
            move |look| reports.send(look).unwrap(),
        );
        assert_eq!(queue.known("later"), NONE, "its turn is after the look");
        let look = on_main.recv_timeout(SOON).unwrap();
        assert_eq!(look, Look::Overdue);
        assert_eq!(queue.looked(slow, look), ["later"]);
        assert_eq!(queue.known("next"), ["next"], "and nothing waits any more");
        let_go.send(()).unwrap();
        let look = on_main.recv_timeout(SOON).unwrap();
        assert_eq!(look, Look::Answered("slow"));
        assert_eq!(queue.looked(slow, look), ["slow"]);
    }

    /// A look that answers in time is reported once.
    #[test]
    fn a_look_that_answers_is_reported_once() {
        let (reports, on_main) = mpsc::channel();
        look_apart(SOON, || "looked", move |look| reports.send(look).unwrap());
        assert_eq!(on_main.iter().collect::<Vec<_>>(), [Look::Answered("looked")]);
    }

    /// A look that ends without an answer gives up its place, and so does one that is overdue.
    #[test]
    fn a_look_that_fails_lets_the_next_one_go() {
        let (reports, on_main) = mpsc::channel();
        let mut queue = Queue::default();
        let failing = queue.ask(16, 1).unwrap();
        assert_eq!(queue.known("later"), NONE);
        look_apart(SOON, || -> &str { panic!("a look that panics, on purpose") }, move |look| reports.send(look).unwrap());
        let look = on_main.recv_timeout(SOON).unwrap();
        assert_eq!(look, Look::Failed);
        assert_eq!(queue.looked(failing, look), ["later"]);
    }

    /// Only so many looks run at once for one window, the overdue ones included, which run on;
    /// what needs none is always taken.
    #[test]
    fn looks_at_once_are_bounded() {
        let mut queue = Queue::default();
        let first = queue.ask(2, 1).unwrap();
        let second = queue.ask(2, 1).unwrap();
        assert_eq!(queue.ask(2, 1), None);
        assert_eq!(queue.known("file"), NONE);
        assert_eq!(queue.looked_into(), 2);
        assert_eq!(queue.looked(first, Look::Overdue), NONE);
        assert_eq!(queue.looked_into(), 1);
        assert_eq!(queue.looked(second, Look::Overdue), ["file"]);
        assert_eq!(queue.ask(2, 1), None, "both still run");
        assert_eq!(queue.known("another"), ["another"]);
        assert_eq!(queue.looked(first, Look::Failed), NONE);
        assert_eq!(queue.looked(second, Look::Answered("second")), ["second"]);
        assert!(queue.ask(2, 1).is_some() && queue.ask(2, 1).is_some(), "both have ended");
        assert_eq!(queue.ask(2, 1), None);
    }
}
