//! Names and path identities as 64-bit hashes.
//!
//! Hashes replace a project-wide string table: the facts of one file stay self-contained, so files can be read in
//! parallel and shared between generations without a lock, and nothing grows for the life of the process.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, DefaultHasher, Hash, Hasher};

/// The canonical spelling of an identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Name(pub u64);

impl Name {
    pub(crate) fn new(text: &str) -> Self {
        Self(hash_of(text) & !1 | u64::from(text.starts_with('_')))
    }

    /// Whether the text starts with an underscore, by which some languages keep a name to its own module.
    pub(crate) fn is_underscored(self) -> bool {
        self.0 & 1 == 1
    }
}

/// The names in a text with blanks between them.
pub(crate) fn names(text: &str) -> HashedSet<Name> {
    text.split_whitespace().map(Name::new).collect()
}

/// A hash that is the same in every process built from the same compiler release.
pub(crate) fn hash_of(value: impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

/// Passes an already hashed 64-bit key through.
#[derive(Default)]
pub(crate) struct Hashed(u64);

impl Hasher for Hashed {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write_u64(&mut self, value: u64) {
        self.0 ^= value;
    }

    fn write(&mut self, bytes: &[u8]) {
        // Only the u32 parts of a composite key come here; spread them over all bits of the table index.
        for &byte in bytes {
            self.0 = (self.0.rotate_left(8) ^ u64::from(byte)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        }
    }
}

pub(crate) type HashedMap<K, V> = HashMap<K, V, BuildHasherDefault<Hashed>>;
pub(crate) type HashedSet<K> = HashSet<K, BuildHasherDefault<Hashed>>;
