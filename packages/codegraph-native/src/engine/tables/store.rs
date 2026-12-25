//! The immutable index over the rows of all files, and what an edit changes in it.

use std::cmp::Ordering;
use std::sync::Arc;

use super::{Contribution, FileId, Key, KeyHash, PathRules, Row, UnitId};
use crate::engine::facts::FileFacts;
use crate::engine::name::{HashedMap, HashedSet};

/// Enough shards that an edit copies little, few enough that sharing them costs nothing.
const SHARDS: usize = 256;

pub(crate) type ChangedKeys = HashedSet<KeyHash>;

/// The files that have rows under a key, in path order, so that no answer depends on the order of past edits.
#[derive(Clone, Debug)]
enum Files {
    One(FileId),
    Many(Box<[FileId]>),
}

impl Files {
    fn as_slice(&self) -> &[FileId] {
        match self {
            Self::One(file) => std::slice::from_ref(file),
            Self::Many(files) => files,
        }
    }
}

type Shard = HashedMap<KeyHash, Files>;

/// One file as the tables see it.
#[derive(Clone, Debug)]
pub(crate) struct FileState {
    pub path: Arc<str>,
    pub rows: Contribution,
    /// The written types that `Row::Item` and `Row::Base` stand for are read here.
    pub facts: Option<Arc<FileFacts>>,
}

/// Rows of every file, by key. A new version shares each shard that no edit touched.
#[derive(Clone, Debug)]
pub(crate) struct Tables {
    rules: PathRules,
    shards: Vec<Arc<Shard>>,
    files: Vec<FileState>,
}

fn shard_of(key: KeyHash) -> usize {
    // The map inside the shard uses the low bits.
    (key.0 >> 56) as usize % SHARDS
}

impl Tables {
    pub(crate) fn new(rules: PathRules) -> Self {
        Self { rules, shards: vec![Arc::default(); SHARDS], files: Vec::new() }
    }

    pub(crate) fn rules(&self) -> &PathRules {
        &self.rules
    }

    /// The next version, with these files replaced or added, and the keys whose rows differ between the two.
    ///
    /// New files must continue the numbering. A deleted file is one without rows or facts.
    pub(crate) fn with(&self, changes: Vec<(FileId, FileState)>) -> (Self, ChangedKeys) {
        let mut next = self.clone();
        let mut changed = ChangedKeys::default();
        for (file, state) in changes {
            if file.index() == next.files.len() {
                next.files.push(FileState { path: state.path.clone(), rows: Contribution::default(), facts: None });
            }
            let old = next.files[file.index()].rows.clone();
            let mut new = state.rows.clone();
            compare(&old, &new, |key, was, is| {
                changed.insert(key);
                match (was, is) {
                    (false, true) => next.insert(key, file, &state.path),
                    (true, false) => next.remove(key, file),
                    _ => {}
                }
            });
            if old == new {
                new = old;
            }
            next.files[file.index()] = FileState { rows: new, ..state };
        }
        (next, changed)
    }

    fn insert(&mut self, key: KeyHash, file: FileId, path: &str) {
        let shard = Arc::make_mut(&mut self.shards[shard_of(key)]);
        let Some(files) = shard.get_mut(&key) else {
            shard.insert(key, Files::One(file));
            return;
        };
        let known = files.as_slice();
        let at = known.partition_point(|each| *self.files[each.index()].path < *path);
        *files = Files::Many([&known[..at], &[file], &known[at..]].concat().into());
    }

    fn remove(&mut self, key: KeyHash, file: FileId) {
        let shard = Arc::make_mut(&mut self.shards[shard_of(key)]);
        let Some(files) = shard.get_mut(&key) else { return };
        let left: Vec<_> = files.as_slice().iter().copied().filter(|each| *each != file).collect();
        match left[..] {
            [] => {
                shard.remove(&key);
            }
            [only] => *files = Files::One(only),
            _ => *files = Files::Many(left.into()),
        }
    }

    /// Only a [`super::Reader`] may look something up, because it notes the key first.
    pub(super) fn rows(&self, key: KeyHash) -> impl Iterator<Item = (FileId, &Row)> + use<'_> {
        let files = self.shards[shard_of(key)].get(&key).map_or(&[][..], Files::as_slice);
        files.iter().flat_map(move |&file| self.files[file.index()].rows.under(key).map(move |row| (file, row)))
    }

    /// The unit of a file, for answers. A resolver asks its reader instead.
    pub(crate) fn unit(&self, file: FileId) -> Option<UnitId> {
        Contribution::unit_of(self.rows(Key::Unit(file).into()))
    }

    pub(super) fn path(&self, file: FileId) -> &str {
        self.files.get(file.index()).map_or("", |state| &state.path)
    }

    pub(super) fn facts(&self, file: FileId) -> Option<&FileFacts> {
        self.files.get(file.index())?.facts.as_deref()
    }

    #[cfg(test)]
    pub(crate) fn shared_shards(&self, other: &Self) -> usize {
        self.shards.iter().zip(&other.shards).filter(|(a, b)| Arc::ptr_eq(a, b)).count()
    }
}

/// Calls `differs(key, was_there, is_there)` for every key whose rows are not the same in both.
fn compare(old: &Contribution, new: &Contribution, mut differs: impl FnMut(KeyHash, bool, bool)) {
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
            (Some((key, was)), Some((_, is))) if was != is => differs(key, true, true),
            (Some((key, _)), None) => differs(key, true, false),
            (None, Some((key, _))) => differs(key, false, true),
            _ => {}
        }
    }
}
