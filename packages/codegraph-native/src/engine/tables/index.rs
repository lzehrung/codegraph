//! Which files stand behind a key. A new version shares every part that no edit touched with the one before it.

use std::collections::hash_map::Entry;
use std::sync::Arc;

use super::{FileId, KeyHash};
use crate::engine::name::HashedMap;
use crate::engine::work::{count, Work};

/// Enough shards that an edit copies little, few enough that sharing them costs nothing.
const SHARDS: usize = 256;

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
#[derive(Default)]
pub(crate) struct Moves(HashedMap<KeyHash, Vec<(FileId, bool)>>);

#[derive(Clone, Debug)]
pub(crate) struct FileIndex(Vec<Arc<Shard>>);

impl Default for FileIndex {
    fn default() -> Self {
        Self(vec![Arc::default(); SHARDS])
    }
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

impl FileIndex {
    /// The files behind a key, in the order that [`Self::finish`] was given.
    pub(crate) fn files(&self, key: KeyHash) -> &[FileId] {
        self.0[shard_of(key)].get(&key).map_or(&[][..], Files::as_slice)
    }

    /// Notes that a file joins or leaves the list behind a key, for [`Self::finish`]. A key without any file takes its
    /// first one at once, and almost every key has no other.
    pub(crate) fn turn(&mut self, key: KeyHash, file: FileId, joins: bool, moves: &mut Moves) {
        if joins {
            if let Entry::Vacant(free) = own(&mut self.0[shard_of(key)]).entry(key) {
                free.insert(Files::One(file));
                return;
            }
        }
        moves.0.entry(key).or_default().push((file, joins));
    }

    /// Writes each list anew that files join or leave, once for all of them.
    pub(crate) fn finish<K: Ord>(&mut self, moves: Moves, place: impl Fn(FileId) -> K) {
        for (key, mut moved) in moves.0 {
            // A file with another spelling of its path leaves and joins, and the last word counts.
            moved.reverse();
            moved.sort_by_key(|(file, _)| *file);
            moved.dedup_by_key(|(file, _)| *file);
            let shard = own(&mut self.0[shard_of(key)]);
            let known = shard.get(&key).map_or(&[][..], Files::as_slice);
            count(Work::EntriesCopied, known.len() + moved.len());
            let stays = |file: &&FileId| moved.binary_search_by_key(*file, |(each, _)| *each).is_err();
            let joining = moved.iter().filter(|(_, joins)| *joins).map(|(file, _)| file);
            let mut files: Vec<_> = known.iter().filter(stays).chain(joining).copied().collect();
            files.sort_by_key(|file| place(*file));
            match files[..] {
                [] => shard.remove(&key),
                [only] => shard.insert(key, Files::One(only)),
                _ => shard.insert(key, Files::Many(files.into())),
            };
        }
    }

    /// How many bytes it takes, without what two versions share being counted twice.
    #[cfg(test)]
    pub(crate) fn bytes(&self) -> usize {
        let of_shard = |shard: &Arc<Shard>| {
            // Each place of a map has a byte beside the entry, and one in eight stays free.
            let places = (shard.capacity() * 8 / 7).next_power_of_two();
            let lists = shard.values().map(|files| match files {
                Files::One(_) => 0,
                Files::Many(files) => size_of_val(&files[..]),
            });
            places * (size_of::<(KeyHash, Files)>() + 1) + lists.sum::<usize>()
        };
        self.0.iter().map(of_shard).sum()
    }
}
