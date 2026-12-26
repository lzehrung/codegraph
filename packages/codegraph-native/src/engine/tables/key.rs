//! The identities and questions that may cross a file border.

use super::{ManifestName, PathKey};
use crate::engine::facts::{is_own_file, of_values, Meaning, TypePath};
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

/// What shares one table of module-level names, such as a package or a single file.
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

/// A type, whichever files declare it or add members to it. It has the two sides of a [`TypePath`].
///
/// The files of a unit share a type only where the language says that one name means one type in all of them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct TypeKey(pub u64);

impl TypeKey {
    pub(crate) fn new(unit: UnitId, file: FileId, path: TypePath) -> Self {
        let side = path & 1;
        let owner = is_own_file(path).then_some(file);
        Self((hash_of((unit, owner, of_values(path))) & !1) | side)
    }

    /// The key of what stands behind the name of the type.
    pub(crate) fn of_name(self) -> Self {
        Self(self.0 | 1)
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
    /// A module-level name of a unit, under one meaning.
    Name(UnitId, Meaning, Name),
    /// The import that binds a name in a module.
    Binding(UnitId, Name),
    /// A member written in, or attached to, a type.
    Member(TypeKey, Meaning, Name),
    /// Where else a type gets members.
    Bases(TypeKey),
    /// Kind, written type and signature of a declaration.
    Item(Symbol),
    /// Whether code gives a value to a name spelled like this, for an object or a scope that nobody knows.
    Given(Name),
    Export(FileId, Name),
    Imports(FileId),
    /// The unit a file belongs to, and the conditions for building the file.
    Unit(FileId),
    /// The path of a file as it is spelled.
    Location(FileId),
    /// The files of a package with text that the parser could not read.
    Damaged(UnitId),
    /// The files directly in a directory that others import as one package.
    Directory(PathKey),
    /// Files whose declarations nobody knows, by the place whose names they could add to.
    Unread(PathKey),
    Path(PathKey),
    /// What the manifest at a path says.
    Manifest(PathKey),
    /// The manifests that give a part of the project a name.
    Named(ManifestName),
    /// Whether other packages can import the one in a directory by its name.
    Linked(PathKey),
    /// The file that a build for browsers takes in place of the one at a path.
    Replaced(PathKey),
    /// Whether any package has a browser replacement.
    Replacing,
    /// The written constraint of a parameter of this type, by its position.
    Constraint(Symbol, u32),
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
