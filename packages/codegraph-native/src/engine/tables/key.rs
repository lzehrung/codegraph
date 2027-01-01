//! The identities and questions that may cross a file border.

use super::{ManifestName, PathKey};
use crate::engine::facts::{is_own_file, of_values, Family, Meaning, TypePath};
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
    pub(crate) fn package(family: Family, directory: PathKey, clause: Name) -> Self {
        Self(hash_of((family, directory, clause)))
    }

    pub(crate) fn file(file: FileId) -> Self {
        Self(hash_of(("file", file)))
    }

    /// Declarations every file sees without an import.
    pub(crate) fn global() -> Self {
        Self(hash_of("global"))
    }

    /// All files of a family that share one table of names.
    pub(crate) fn program(family: Family) -> Self {
        Self(hash_of(("program", family as u8)))
    }
}

/// Where declarations of one thing meet, whichever files they stand in: a type or a namespace, with the two sides of a
/// [`TypePath`].
///
/// It finds rows, and proves nothing about them. Whether two of them are parts of one thing, variants of it or rivals is
/// a question about their files ([`crate::engine::resolve::Tie`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ThingKey(pub u64);

impl ThingKey {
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

/// Append new variants. Hashing includes the discriminant, which decides which index shards an edit copies.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Key {
    /// A module-level name of a unit, under one meaning.
    Name(UnitId, Meaning, Name),
    /// The import that binds a name in a module.
    Binding(UnitId, Name),
    /// A member written in, or attached to, a type.
    Member(ThingKey, Meaning, Name),
    /// The names that a type declares, without its members' signatures.
    MemberNames(ThingKey),
    /// Where else a type gets members.
    Bases(ThingKey),
    /// The blocks that add to a type or a namespace of this name, wherever it stands.
    Adding(Name),
    /// The functions of a name that values of other types have as well ([`crate::engine::facts::Flags::EXTENSION`]).
    Extension(UnitId, Name),
    /// The first part of a namespace that another one holds.
    Namespace(ThingKey, Name),
    /// Kind, written type and signature of a declaration.
    Item(Symbol),
    /// Whether code gives a value to a name spelled like this, for an object or a scope that nobody knows.
    Given(Name),
    /// Whether some string or label spells the name, so that code can work it out.
    Quoted(Name),
    /// The types whose values some code can give any attribute.
    Opened,
    /// The classes that extend several others.
    Meeting,
    Export(FileId, Name),
    Imports(FileId),
    /// A whole-module binding by directory and source, independently of its local name.
    Source(Family, PathKey, PathKey),
    /// The unit a file belongs to, and the conditions for building the file.
    Unit(FileId),
    /// The path of a file as it is spelled.
    Location(FileId),
    /// The files of a package with text that the parser could not read, and those of a program without any text.
    Damaged(UnitId),
    /// The files directly in a directory that others import as one package.
    Directory(Family, PathKey),
    /// Files whose declarations nobody knows, by the place whose names they could add to.
    Unread(Family, PathKey),
    Path(PathKey),
    /// The files that a directory gives to imports under a name.
    Module(Family, PathKey, Name),
    /// The directory of a name in another one, if some file below it can be imported.
    Space(Family, PathKey, Name),
    /// Whether any directory has one of the two.
    AnyModule(Family, Name),
    /// What the manifest at a path says.
    Manifest(PathKey),
    /// The manifests that give a part of the project a name.
    Named(ManifestName),
    /// Whether other packages can import the one in a directory by its name.
    Linked(PathKey),
    /// The file that a build for browsers takes in place of the one at a path.
    Replaced(PathKey),
    /// Whether any manifest lets a build take another file for a path: a browser replacement or `moduleSuffixes`.
    Replacing,
    /// Whether a config lets elements call what has this name, and whether it writes the name behind a dot.
    Factory(Name, bool),
    /// The written constraint of a parameter of this type, by its position.
    Constraint(Symbol, u32),
    /// The source spelling of a namespace directory.
    SpacePath(PathKey),
    /// A site that may supply its own receiver to this method.
    ReceiverUse(Name),
    /// A nested type with this name in any class of the unit.
    Nested(UnitId, Name),
    /// The files whose written package an import can open as a whole.
    Package(UnitId, Name),
    /// The name of a single file in a package, not a declaration of the file.
    QualifiedModule(Family, Name),
    /// A name available through another surface of the same family.
    Projected(ThingKey, Name, crate::engine::facts::Usage),
    /// A type of this name anywhere in the unit, or another name for one.
    AnyType(UnitId, Name),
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
