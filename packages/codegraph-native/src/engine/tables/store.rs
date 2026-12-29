//! The immutable index over the rows of all files, and what an edit changes in it.

use std::cmp::Ordering;
use std::sync::Arc;

use super::{Contribution, FileId, FileIndex, Key, KeyHash, Moves, PathRules, Row, UnitId};
use crate::engine::name::HashedSet;
use crate::engine::work::{count, Work};

pub(crate) type ChangedKeys = HashedSet<KeyHash>;

/// One file as the tables see it. The rows are all that is known about it here.
#[derive(Clone, Debug)]
pub(crate) struct FileState {
    pub path: Arc<str>,
    pub rows: Contribution,
}

/// Rows of every file, by key.
#[derive(Clone, Debug)]
pub(crate) struct Tables {
    rules: PathRules,
    /// The files that have rows under a key, in path order, so that no answer depends on the order of past edits.
    index: FileIndex,
    files: Vec<FileState>,
}

impl Tables {
    pub(crate) fn new(rules: PathRules) -> Self {
        Self { rules, index: FileIndex::default(), files: Vec::new() }
    }

    pub(crate) fn rules(&self) -> &PathRules {
        &self.rules
    }

    /// The next version, with these files replaced or added, and the keys whose rows differ between the two.
    ///
    /// New files must continue the numbering. A deleted file is one without rows.
    pub(crate) fn with(&self, changes: Vec<(FileId, FileState)>) -> (Self, ChangedKeys) {
        let mut next = self.clone();
        let mut changed = ChangedKeys::default();
        let (mut moves, mut led) = (Moves::default(), Vec::new());
        for (file, state) in changes {
            if file.index() == next.files.len() {
                next.files.push(FileState { path: state.path.clone(), rows: Contribution::default() });
            }
            let mut old = next.files[file.index()].rows.clone();
            if next.files[file.index()].path != state.path {
                // Rows stand in path order, so another spelling can change the order under every key.
                for (key, _) in old.groups() {
                    changed.insert(key);
                    next.index.turn(key, file, false, &mut moves);
                }
                old = Contribution::default();
            }
            // They are kept even if they say the same, because they lead into the facts that they were made from.
            compare(&old, &state.rows, |key, was, is| {
                if was.or(is).is_some_and(|rows| rows.iter().all(|(_, row)| row.is_one_for_all())) {
                    led.push(key);
                } else {
                    changed.insert(key);
                }
                if was.is_some() != is.is_some() {
                    next.index.turn(key, file, is.is_some(), &mut moves);
                }
            });
            next.files[file.index()] = state;
        }
        let Self { index, files, .. } = &mut next;
        index.finish(moves, |file| &*files[file.index()].path);
        changed.extend(led.into_iter().filter(|key| self.first(*key) != next.first(*key)));
        (next, changed)
    }

    /// The first row under a key, and whose it is.
    fn first(&self, key: KeyHash) -> Option<(FileId, &Row)> {
        let file = *self.index.files(key).first()?;
        Some((file, self.files[file.index()].rows.under(key).next()?))
    }

    /// Only a [`super::Reader`] may look something up, because it notes the key first.
    pub(super) fn rows(&self, key: KeyHash) -> impl Iterator<Item = (FileId, &Row)> + use<'_> {
        self.rows_at(key, None)
    }

    pub(super) fn has_rivals(&self, key: KeyHash) -> bool {
        count(Work::TableReads, 1);
        self.index.files(key).len() > 1
    }

    /// A listed directory prefix (ending in '/') or one exact file, in the index's path order.
    pub(super) fn rows_at<'t, 'p>(
        &'t self,
        key: KeyHash,
        at: Option<&'p str>,
    ) -> impl Iterator<Item = (FileId, &'t Row)> + use<'t, 'p> {
        count(Work::TableReads, 1);
        let files = self.index.files(key);
        let path = move |file: &FileId| self.files[file.index()].path.as_ref();
        let files = at.map_or(files, |at| {
            let start = files.partition_point(|file| {
                count(Work::PartsCompared, 1);
                path(file) < at
            });
            &files[start..]
        });
        let within = move |&file: &&FileId| {
            at.is_none_or(|at| path(file) == at || at.ends_with('/') && path(file).starts_with(at))
        };
        let rows = files
            .iter()
            .take_while(within)
            .flat_map(move |&file| self.files[file.index()].rows.under(key).map(move |row| (file, row)));
        rows.inspect(|_| count(Work::RowsSeen, 1))
    }

    /// All that a file says to others.
    pub(crate) fn rows_of(&self, file: FileId) -> Contribution {
        self.files[file.index()].rows.clone()
    }

    /// The unit of a file, for answers. A resolver asks its reader instead.
    pub(crate) fn unit(&self, file: FileId) -> Option<UnitId> {
        Contribution::unit_of(self.rows(Key::Unit(file).into()))
    }
}

type Group<'r> = Option<&'r [(KeyHash, Row)]>;

/// Calls `differs(key, old_rows, new_rows)` for every key whose rows are not the same in both.
fn compare(old: &Contribution, new: &Contribution, mut differs: impl FnMut(KeyHash, Group, Group)) {
    let (mut old, mut new) = (old.groups().peekable(), new.groups().peekable());
    loop {
        let order = match (old.peek(), new.peek()) {
            (None, None) => return,
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (Some((was, _)), Some((is, _))) => was.cmp(is),
        };
        let was = if order.is_le() { old.next() } else { None };
        let is = if order.is_ge() { new.next() } else { None };
        match (was, is) {
            (Some((key, was)), Some((_, is))) if was != is => differs(key, Some(was), Some(is)),
            (Some((key, was)), None) => differs(key, Some(was), None),
            (None, Some((key, is))) => differs(key, None, Some(is)),
            _ => {}
        }
    }
}
