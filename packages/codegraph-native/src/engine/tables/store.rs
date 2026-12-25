//! The immutable index over the rows of all files, and what an edit changes in it.

use std::cmp::Ordering;
use std::collections::hash_map::Entry;
use std::sync::Arc;

use super::{Contribution, FileId, Key, KeyHash, PathRules, Row, UnitId};
use crate::engine::name::{HashedMap, HashedSet};
use crate::engine::work::{count, Work};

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

/// The files that join or leave the list behind a key, in the order of the changes.
type Moves = HashedMap<KeyHash, Vec<(FileId, bool)>>;

/// One file as the tables see it. The rows are all that is known about it here.
#[derive(Clone, Debug)]
pub(crate) struct FileState {
    pub path: Arc<str>,
    pub rows: Contribution,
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

/// A shard to write in. If an older version has it too, that one keeps its own.
fn own(shard: &mut Arc<Shard>) -> &mut Shard {
    if Arc::strong_count(shard) > 1 {
        count(Work::KeysCopied, shard.len());
    }
    Arc::make_mut(shard)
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
    /// New files must continue the numbering. A deleted file is one without rows.
    pub(crate) fn with(&self, changes: Vec<(FileId, FileState)>) -> (Self, ChangedKeys) {
        let mut next = self.clone();
        let mut changed = ChangedKeys::default();
        let mut moves = Moves::default();
        for (file, state) in changes {
            if file.index() == next.files.len() {
                next.files.push(FileState { path: state.path.clone(), rows: Contribution::default() });
            }
            let mut old = next.files[file.index()].rows.clone();
            if next.files[file.index()].path != state.path {
                // Rows stand in path order, so another spelling can change the order under every key.
                for (key, _) in old.groups() {
                    changed.insert(key);
                    moves.entry(key).or_default().push((file, false));
                }
                old = Contribution::default();
            }
            let mut new = state.rows.clone();
            compare(&old, &new, |key, was, is| {
                changed.insert(key);
                if was != is && !(is && next.is_first(key, file)) {
                    moves.entry(key).or_default().push((file, is));
                }
            });
            if old == new {
                new = old;
            }
            next.files[file.index()] = FileState { rows: new, ..state };
        }
        for (key, moved) in moves {
            next.list(key, moved);
        }
        (next, changed)
    }

    /// Puts a file under a key that no other file has. Almost every key is one of these.
    fn is_first(&mut self, key: KeyHash, file: FileId) -> bool {
        match own(&mut self.shards[shard_of(key)]).entry(key) {
            Entry::Vacant(free) => {
                free.insert(Files::One(file));
                true
            }
            Entry::Occupied(_) => false,
        }
    }

    /// Writes the list behind a key anew, once for all files that join or leave it.
    fn list(&mut self, key: KeyHash, mut moved: Vec<(FileId, bool)>) {
        // A file with another spelling of its path leaves and joins, and the last word counts.
        moved.reverse();
        moved.sort_by_key(|(file, _)| *file);
        moved.dedup_by_key(|(file, _)| *file);
        let shard = own(&mut self.shards[shard_of(key)]);
        let known = shard.get(&key).map_or(&[][..], Files::as_slice);
        count(Work::EntriesCopied, known.len() + moved.len());
        let stays = |file: &&FileId| moved.binary_search_by_key(*file, |(each, _)| *each).is_err();
        let joining = moved.iter().filter(|(_, joins)| *joins).map(|(file, _)| file);
        let mut files: Vec<_> = known.iter().filter(stays).chain(joining).copied().collect();
        files.sort_by(|left, right| self.files[left.index()].path.cmp(&self.files[right.index()].path));
        match files[..] {
            [] => shard.remove(&key),
            [only] => shard.insert(key, Files::One(only)),
            _ => shard.insert(key, Files::Many(files.into())),
        };
    }

    /// Only a [`super::Reader`] may look something up, because it notes the key first.
    pub(super) fn rows(&self, key: KeyHash) -> impl Iterator<Item = (FileId, &Row)> + use<'_> {
        let files = self.shards[shard_of(key)].get(&key).map_or(&[][..], Files::as_slice);
        count(Work::TableReads, 1);
        let rows =
            files.iter().flat_map(move |&file| self.files[file.index()].rows.under(key).map(move |row| (file, row)));
        rows.inspect(|_| count(Work::RowsSeen, 1))
    }

    /// The unit of a file, for answers. A resolver asks its reader instead.
    pub(crate) fn unit(&self, file: FileId) -> Option<UnitId> {
        Contribution::unit_of(self.rows(Key::Unit(file).into()))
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
