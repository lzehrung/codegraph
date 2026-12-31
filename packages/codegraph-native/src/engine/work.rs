//! Counts what a task does, so that tests can say what it costs and how that grows with a project. A release counts nothing.
//!
//! Every loop whose length depends on the project counts its steps here. Time hides such a loop until a project is large.

/// Work that somebody does once for each of many things.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Work {
    /// A text that an update asks for.
    FilesRead,
    /// A text that becomes facts.
    FactsBuilt,
    /// A question to the tables, whether something is found or not.
    TableReads,
    /// A row that answers a question.
    RowsSeen,
    /// A file in the list behind a key that is written again, because another file joins or leaves it.
    EntriesCopied,
    /// A key of a part of the tables that an update writes, while the version before it keeps its own.
    KeysCopied,
    /// A place that is asked for a name: an open scope, what stands before a dot, or a source of names beyond the file.
    PlacesAsked,
    /// A read of an earlier result that is compared with what changed.
    ReadsCompared,
    /// A file whose uses are resolved, for the first time or again.
    FilesResolved,
    /// A listed file that a question about one declaration looks at.
    FilesSeen,
    /// A name of a file that such a question compares.
    NamesSeen,
    /// An import or an export that such a question follows.
    ClausesSeen,
    /// A use that such a question looks at.
    UsesSeen,
    /// Anything of one file that is compared with others of its kind.
    PartsCompared,
}

#[cfg(not(test))]
#[inline(always)]
pub(crate) fn count(_: Work, _: usize) {}

#[cfg(test)]
pub(crate) use counting::{count, counted, in_worker, Counts};

#[cfg(test)]
mod counting {
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    use super::Work;

    pub(crate) type Counts = BTreeMap<Work, usize>;

    thread_local! {
        static COUNTS: RefCell<Option<Arc<Mutex<Counts>>>> = const { RefCell::new(None) };
    }

    pub(crate) fn count(work: Work, times: usize) {
        COUNTS.with_borrow(|counts| {
            if let Some(counts) = counts {
                *counts.lock().unwrap().entry(work).or_default() += times;
            }
        });
    }

    /// Runs a task and counts its work, also what other threads do for it.
    pub(crate) fn counted<T>(task: impl FnOnce() -> T) -> (T, Counts) {
        COUNTS.set(Some(Arc::default()));
        let result = task();
        let counts = COUNTS.take().unwrap();
        let counts = counts.lock().unwrap().clone();
        (result, counts)
    }

    /// Lets a worker count for the task of the thread that started it.
    pub(crate) fn in_worker<T>(work: impl Fn() -> T) -> impl Fn() -> T {
        let counts = COUNTS.with_borrow(Option::clone);
        move || {
            COUNTS.set(counts.clone());
            work()
        }
    }
}
