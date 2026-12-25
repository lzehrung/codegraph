//! The only door to another file.

use std::cell::RefCell;

use super::{
    row::ANY_PACKAGE, Contribution, ExportRow, FileId, ImportRow, Key, KeyHash, Manifest, Package, PathRules, Row,
    Symbol, Tables, TypeKey, UnitId,
};
use crate::engine::arena::Id;
use crate::engine::facts::{
    BaseKind, BuildTag, DeclId, DeclKind, FileFacts, Flags, ImportId, Language, List, Meaning, NameShape, Signature,
    SignatureId, Term, TermId, TypePath, Typing, UseId, Words,
};
use crate::engine::name::{HashedSet, Name};

/// Looks things up on behalf of one file and remembers every question.
pub(crate) struct Reader<'g> {
    tables: &'g Tables,
    reads: RefCell<HashedSet<KeyHash>>,
}

/// A declaration that a lookup found. What it means takes another lookup: [`Reader::item`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Found {
    pub symbol: Symbol,
    pub kind: DeclKind,
    pub flags: Flags,
    /// The key of its members, if it is a type.
    pub ty: TypeKey,
}

/// Every declaration under one key.
#[derive(Debug, Default)]
pub(crate) struct Candidates {
    pub found: Vec<Found>,
    /// A name that no rule took may be one more, so nothing follows from an empty list.
    pub is_open: bool,
}

impl<'r> FromIterator<(FileId, &'r Row)> for Candidates {
    fn from_iter<T: IntoIterator<Item = (FileId, &'r Row)>>(rows: T) -> Self {
        let mut candidates = Self::default();
        for (file, row) in rows {
            match *row {
                Row::Decl { stable, kind, flags, ty } => {
                    candidates.found.push(Found { symbol: Symbol { file, stable }, kind, flags, ty });
                }
                Row::Open => candidates.is_open = true,
                _ => {}
            }
        }
        candidates
    }
}

#[derive(Clone, Copy)]
pub(crate) struct FoundBase<'g> {
    pub kind: BaseKind,
    pub written: Written<'g>,
}

impl<'g> Reader<'g> {
    pub(crate) fn new(tables: &'g Tables) -> Self {
        Self { tables, reads: RefCell::default() }
    }

    /// Every key asked for, found or not.
    pub(crate) fn into_reads(self) -> Box<[KeyHash]> {
        let mut reads: Vec<_> = self.reads.into_inner().into_iter().collect();
        reads.sort_unstable();
        reads.into()
    }

    pub(crate) fn rules(&self) -> &'g PathRules {
        self.tables.rules()
    }

    pub(crate) fn path_of(&self, file: FileId) -> &'g str {
        let path = self.rows(Key::Location(file)).find_map(|(_, row)| match row {
            Row::Location(path) => Some(path.as_ref()),
            _ => None,
        });
        path.unwrap_or_default()
    }

    fn rows(&self, key: Key) -> impl Iterator<Item = (FileId, &'g Row)> + use<'g> {
        let key = KeyHash::from(key);
        self.reads.borrow_mut().insert(key);
        self.tables.rows(key)
    }

    /// The declarations of a unit with this name and the one meaning.
    pub(crate) fn names(&self, unit: UnitId, meaning: Meaning, name: Name) -> Candidates {
        self.rows(Key::Name(unit, meaning, name)).collect()
    }

    /// The ECMAScript import that binds the name in a module.
    pub(crate) fn binding(&self, unit: UnitId, name: Name) -> Option<&'g ImportRow> {
        self.rows(Key::Binding(unit, name)).find_map(|(_, row)| match row {
            Row::Import(import) => Some(import.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn members(&self, ty: TypeKey, meaning: Meaning, name: Name) -> Candidates {
        self.rows(Key::Member(ty, meaning, name)).collect()
    }

    pub(crate) fn bases(&self, ty: TypeKey) -> impl Iterator<Item = FoundBase<'g>> + use<'g> {
        self.rows(Key::Bases(ty)).filter_map(move |(file, row)| {
            let Row::Base(base) = row else { return None };
            let source = Source::Carried(&base.ty.words);
            Some(FoundBase { kind: base.kind, written: Written { file, source, term: base.ty.term } })
        })
    }

    /// The values that code gives to names spelled like this, whatever objects they belong to.
    pub(crate) fn given(&self, name: Name) -> impl Iterator<Item = Written<'g>> + use<'g> {
        self.rows(Key::Given(name)).filter_map(|(file, row)| match row {
            Row::Given(value) => Some(Written { file, source: Source::Carried(&value.words), term: value.term }),
            _ => None,
        })
    }

    pub(crate) fn item(&self, symbol: Symbol) -> Option<Item<'g>> {
        self.rows(Key::Item(symbol)).find_map(|(_, row)| {
            let Row::Item(shape) = row else { return None };
            let source = Source::Carried(&shape.words);
            Some(Item {
                symbol,
                name: shape.name,
                kind: shape.kind,
                flags: shape.flags,
                path: shape.path,
                typing: shape.typing,
                signature: shape.signature,
                source,
            })
        })
    }

    pub(crate) fn export(&self, file: FileId, name: Name) -> impl Iterator<Item = &'g ExportRow> + use<'g> {
        self.rows(Key::Export(file, name)).filter_map(|(_, row)| match row {
            Row::Export(export) => Some(export.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn stars(&self, file: FileId) -> impl Iterator<Item = &'g str> + use<'g> {
        self.rows(Key::Stars(file)).filter_map(|(_, row)| match row {
            Row::Star(from) => Some(from.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn imports(&self, file: FileId) -> impl Iterator<Item = &'g ImportRow> + use<'g> {
        self.rows(Key::Imports(file)).filter_map(|(_, row)| match row {
            Row::Import(import) => Some(import.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn unit(&self, file: FileId) -> Option<UnitId> {
        Contribution::unit_of(self.rows(Key::Unit(file)))
    }

    /// What must hold for a Go file to be built.
    pub(crate) fn conditions(&self, file: FileId) -> &'g [BuildTag] {
        let conditions = self.rows(Key::Unit(file)).find_map(|(_, row)| match row {
            Row::Conditions(conditions) => Some(conditions.as_ref()),
            _ => None,
        });
        conditions.unwrap_or_default()
    }

    /// Whether the parser could not read some of the text of a Go package.
    pub(crate) fn is_damaged(&self, unit: UnitId) -> bool {
        self.rows(Key::Damaged(unit)).next().is_some()
    }

    /// The importable Go files of a directory, each with its package and whether only some builds have it.
    pub(crate) fn go_files(&self, directory: &str) -> impl Iterator<Item = (FileId, UnitId, Name, bool)> + use<'g> {
        self.rows(Key::Directory(self.rules().key(directory))).filter_map(|(file, row)| match row {
            Row::GoFile { unit, package, is_conditional } => Some((file, *unit, *package, *is_conditional)),
            _ => None,
        })
    }

    /// Whether a file that nobody could read may add to the names of a place: a Go directory, or the root of the project
    /// for global names.
    pub(crate) fn has_unread(&self, place: &str) -> bool {
        self.rows(Key::Unread(self.rules().key(place))).next().is_some()
    }

    /// The listed file at a path, and its language if this engine owns it.
    pub(crate) fn file_at(&self, path: &str) -> Option<(FileId, Option<Language>)> {
        self.rows(Key::Path(self.rules().key(path))).find_map(|(file, row)| match row {
            Row::File { language } => Some((file, *language)),
            _ => None,
        })
    }

    pub(crate) fn go_module(&self, directory: &str) -> Option<&'g Manifest> {
        self.manifest(Key::GoModule(self.rules().key(directory)))
    }

    pub(crate) fn go_work(&self, directory: &str) -> Option<&'g Manifest> {
        self.manifest(Key::GoWork(self.rules().key(directory)))
    }

    fn manifest(&self, key: Key) -> Option<&'g Manifest> {
        self.rows(key).find_map(|(_, row)| match row {
            Row::Manifest(manifest) => Some(manifest.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn config(&self, path: &str) -> Option<&'g Manifest> {
        self.manifest(Key::Config(self.rules().key(path)))
    }

    /// The `package.json` directly in a directory.
    pub(crate) fn package(&self, directory: &str) -> Option<&'g Manifest> {
        self.manifest(Key::Package(self.rules().key(directory)))
    }

    /// The packages of the project with a name, by path.
    pub(crate) fn packages(&self, name: &str) -> impl Iterator<Item = &'g Package> + use<'g> {
        self.rows(Key::PackageName(Name::new(name))).filter_map(|(_, row)| match row {
            Row::Manifest(manifest) => match manifest.as_ref() {
                Manifest::Package(package) => Some(package),
                _ => None,
            },
            _ => None,
        })
    }

    /// Whether some `package.json` can have any name, because nobody could read it.
    pub(crate) fn has_unread_package(&self) -> bool {
        self.rows(Key::PackageName(Name::new(ANY_PACKAGE))).next().is_some()
    }

    /// Whether the package in a directory can be imported by its name from other packages.
    pub(crate) fn is_linked(&self, directory: &str) -> bool {
        self.rows(Key::Linked(self.rules().key(directory))).next().is_some()
    }

    /// What a build for browsers takes in place of the file at a path.
    pub(crate) fn replaced(&self, path: &str) -> impl Iterator<Item = &'g str> + use<'g> {
        self.rows(Key::Replaced(self.rules().key(path))).filter_map(|(_, row)| match row {
            Row::Replaced(by) => Some(by.as_ref()),
            _ => None,
        })
    }

    /// Whether a Go module of the project itself could be behind an import path that names no file.
    pub(crate) fn may_lead_inside(&self, path: &str) -> bool {
        let ends = path.match_indices('/').map(|(end, _)| end).chain([path.len()]);
        ends.map(|end| Name::new(&path[..end])).any(|start| self.rows(Key::ModuleName(start)).next().is_some())
    }
}

/// Where the terms of a declaration are read: in the facts of the file that is being resolved, or in what another file
/// lets out.
#[derive(Clone, Copy)]
enum Source<'g> {
    Own(&'g FileFacts),
    Carried(&'g Words),
}

/// What a declaration says about itself.
#[derive(Clone, Copy)]
pub(crate) struct Item<'g> {
    pub symbol: Symbol,
    pub name: Name,
    pub kind: DeclKind,
    pub flags: Flags,
    pub path: TypePath,
    pub typing: Typing,
    pub signature: Option<SignatureId>,
    source: Source<'g>,
}

impl<'g> Item<'g> {
    /// A declaration of the file that is being resolved, which needs no lookup.
    pub(crate) fn own(file: FileId, facts: &'g FileFacts, decl: DeclId) -> Self {
        let decl = &facts.decls[decl];
        Self {
            symbol: Symbol { file, stable: decl.stable },
            name: facts.name(decl.name),
            kind: decl.kind,
            flags: decl.flags,
            path: decl.path,
            typing: decl.typing,
            signature: decl.signature,
            source: Source::Own(facts),
        }
    }

    pub(crate) fn written(&self, term: TermId) -> Written<'g> {
        Written { file: self.symbol.file, source: self.source, term }
    }

    /// Any term of the declaration, as the place from which its signature is read.
    pub(crate) fn place(&self) -> Written<'g> {
        self.written(Id::new(0))
    }
}

/// A term together with the file whose names it uses. It can only be walked downwards.
#[derive(Clone, Copy)]
pub(crate) struct Written<'g> {
    file: FileId,
    source: Source<'g>,
    term: TermId,
}

impl<'g> Written<'g> {
    pub(crate) fn own(file: FileId, facts: &'g FileFacts, term: TermId) -> Self {
        Self { file, source: Source::Own(facts), term }
    }

    pub(crate) fn file(&self) -> FileId {
        self.file
    }

    /// Whether it is read in the facts of the file that is being resolved.
    pub(crate) fn is_own(&self) -> bool {
        matches!(self.source, Source::Own(_))
    }

    /// What tells the term from every other term of the generation.
    pub(crate) fn id(&self) -> (usize, TermId) {
        let source = match self.source {
            Source::Own(facts) => std::ptr::from_ref(facts).addr(),
            Source::Carried(words) => std::ptr::from_ref(words).addr(),
        };
        (source, self.term)
    }

    pub(crate) fn term(&self) -> Term {
        match self.source {
            Source::Own(facts) => facts.terms[self.term],
            Source::Carried(words) => words.terms[self.term],
        }
    }

    pub(crate) fn at(&self, term: TermId) -> Self {
        Self { term, ..*self }
    }

    pub(crate) fn list(&self, list: List) -> impl Iterator<Item = Self> + use<'g> {
        let place = *self;
        let lists = match self.source {
            Source::Own(facts) => &facts.lists,
            Source::Carried(words) => &words.lists,
        };
        lists[list.range()].iter().map(move |&term| place.at(term))
    }

    pub(crate) fn signature(&self, id: SignatureId) -> &'g Signature {
        match self.source {
            Source::Own(facts) => &facts.signatures[id],
            Source::Carried(words) => &words.signatures[id],
        }
    }

    /// The specifier of a loaded module, and whether it is loaded by `require`.
    pub(crate) fn load(&self, id: ImportId) -> (&'g str, bool) {
        match self.source {
            Source::Own(facts) => (&facts.imports[id].from, facts.imports[id].by_require),
            Source::Carried(words) => {
                let load = &words.loads[Id::new(id.index())];
                (&load.from, load.by_require)
            }
        }
    }

    pub(crate) fn name(&self, id: UseId) -> NameShape {
        match self.source {
            Source::Own(facts) => facts.name_shape(id),
            Source::Carried(words) => words.names[Id::new(id.index())],
        }
    }
}
