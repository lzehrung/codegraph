//! The identities and questions that may cross a file border.

use super::PathKey;
use crate::engine::facts::TypePath;
use crate::engine::name::{hash_of, Name};

/// The number a path keeps for the life of the engine, also while the file is deleted, so that restoring a file makes
/// every stored identity valid again.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct FileId(pub u32);

impl FileId {
    pub(crate) fn index(self) -> usize {
        self.0 as usize
    }
}

/// What shares one table of module-level names: a Go package, or one ECMAScript file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct UnitId(pub u64);

impl UnitId {
    pub(crate) fn package(directory: PathKey, clause: Name) -> Self {
        Self(hash_of((directory, clause)))
    }

    pub(crate) fn file(file: FileId) -> Self {
        Self(hash_of(("file", file)))
    }

    /// Declarations every file sees without an import.
    pub(crate) fn global() -> Self {
        Self(hash_of("global"))
    }
}

/// A type, whichever files declare it or add members to it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct TypeKey(pub u64);

impl TypeKey {
    pub(crate) fn new(unit: UnitId, path: TypePath) -> Self {
        Self(hash_of((unit, path)))
    }
}

/// One declaration, by the path of names that leads to it. Moving code inside the file does not change it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Symbol {
    pub file: FileId,
    pub stable: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Key {
    /// A module-level name of a unit.
    Name(UnitId, Name),
    /// A member written in, or attached to, a type.
    Member(TypeKey, Name),
    /// Where else a type gets members.
    Bases(TypeKey),
    /// Kind, written type and signature of a declaration.
    Item(Symbol),
    Export(FileId, Name),
    /// The `export * from` clauses of a file.
    Stars(FileId),
    Imports(FileId),
    /// The unit a file belongs to.
    Unit(FileId),
    /// The files of a unit, and whether all of them could be read.
    UnitFiles(UnitId),
    /// The Go files directly in a directory.
    Directory(PathKey),
    Path(PathKey),
    GoModule(PathKey),
    GoWork(PathKey),
    /// The start of an ECMAScript specifier that leads into the project without a relative path.
    ModuleName(Name),
}

/// A key as stored. 64 bits keep the index and the read sets small; at ten million keys the chance of one collision is
/// about one in 400,000.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct KeyHash(pub u64);

impl From<Key> for KeyHash {
    fn from(key: Key) -> Self {
        Self(hash_of(key))
    }
}
