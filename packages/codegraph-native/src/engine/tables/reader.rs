//! The only door to another file.

use std::cell::RefCell;

use super::{
    Clause, Contribution, Ends, ExportRow, FileId, Given, Key, KeyHash, Manifest, ManifestName, Modules, Package,
    PathRules, Row, Symbol, Tables, ThingKey, UnitId,
};
use crate::engine::arena::Id;
use crate::engine::facts::{
    tags_in, BaseKind, BuildTag, DeclId, DeclKind, FileFacts, Flags, ImportId, ImportKind, ImportShape, Language, List,
    Meaning, NameShape, Signature, SignatureId, Tag, Term, TermId, TypePath, Typing, UseId, Words,
};
use crate::engine::name::{HashedMap, HashedSet, Name};

/// Looks things up on behalf of one file and remembers every question. Whoever resolves a file has nothing else that
/// leads to another one.
pub(crate) struct Reader<'g> {
    tables: &'g Tables,
    modules: &'g dyn Modules,
    reads: RefCell<HashedSet<KeyHash>>,
    own: RefCell<HashedSet<Given>>,
    ends: RefCell<HashedMap<Given, Ends>>,
}

/// What a result rests on. It holds as long as all of this is found again.
#[derive(Debug)]
pub(crate) struct Reads {
    /// Every key asked for, found or not, sorted.
    pub keys: Box<[KeyHash]>,
    /// The names of which a module says itself what they are.
    pub own: Box<[Given]>,
    /// Every other name that a module was asked for, with the places where it comes from, also if nobody has it.
    pub ends: Box<[(Given, Ends)]>,
}

/// A declaration that a lookup found. What it means takes another lookup: [`Reader::item`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Found {
    pub symbol: Symbol,
    pub kind: DeclKind,
    pub flags: Flags,
    /// The key of its members, if it is a type.
    pub ty: ThingKey,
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

/// What an import can come upon at a path.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Standing {
    /// A file, with its language if this engine owns it.
    File(FileId, Option<Language>),
    /// Something that nobody can or may read.
    Closed(FileId),
}

#[derive(Clone, Copy)]
pub(crate) struct FoundBase<'g> {
    pub kind: BaseKind,
    pub written: Written<'g>,
}

impl<'g> Reader<'g> {
    pub(crate) fn new(tables: &'g Tables, modules: &'g dyn Modules) -> Self {
        Self { tables, modules, reads: RefCell::default(), own: RefCell::default(), ends: RefCell::default() }
    }

    pub(crate) fn into_reads(self) -> Reads {
        let Self { reads, own, ends, .. } = self;
        let mut keys: Vec<_> = reads.into_inner().into_iter().collect();
        keys.sort_unstable();
        let (own, ends) = (own.into_inner().into_iter().collect(), ends.into_inner().into_iter().collect());
        Reads { keys: keys.into(), own, ends }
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

    /// The import that binds the name in a module.
    pub(crate) fn binding(&self, unit: UnitId, name: Name) -> Option<&'g ImportShape> {
        self.rows(Key::Binding(unit, name)).find_map(|(_, row)| match row {
            Row::Import(import) => Some(import.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn members(&self, ty: ThingKey, meaning: Meaning, name: Name) -> Candidates {
        self.rows(Key::Member(ty, meaning, name)).collect()
    }

    pub(crate) fn bases(&self, ty: ThingKey) -> impl Iterator<Item = FoundBase<'g>> + use<'g> {
        self.rows(Key::Bases(ty)).filter_map(move |(file, row)| {
            let Row::Base(base) = row else { return None };
            let source = Source::Carried(&base.ty.words);
            Some(FoundBase { kind: base.kind, written: Written { file, source, term: base.ty.term } })
        })
    }

    /// The blocks that add to something of this name, each with what it adds to as it is written there.
    pub(crate) fn adding(&self, name: Name) -> impl Iterator<Item = (ThingKey, Written<'g>)> + use<'g> {
        self.rows(Key::Adding(name)).filter_map(|(file, row)| {
            let Row::Adds(block, base) = row else { return None };
            Some((*block, Written { file, source: Source::Carried(&base.ty.words), term: base.ty.term }))
        })
    }

    pub(crate) fn constraint(&self, owner: Symbol, index: u32) -> Option<Written<'g>> {
        self.rows(Key::Constraint(owner, index)).find_map(|(file, row)| {
            let Row::Constraint(bound) = row else { return None };
            Some(Written { file, source: Source::Carried(&bound.words), term: bound.term })
        })
    }

    /// Whether code gives something to an outside name: `window.app = new App()`.
    pub(crate) fn is_given(&self, name: Name) -> bool {
        self.rows(Key::Given(name)).next().is_some()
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

    /// Where a name comes from that a module gives to others, or nothing if the clauses of the module say it.
    pub(crate) fn ends(&self, asked: Given) -> Option<Ends> {
        if self.modules.passes(asked.module).clause(asked.name) == Some(Clause::Own) {
            self.own.borrow_mut().insert(asked);
            return None;
        }
        let find = || self.modules.passed().ends(self.modules, asked);
        Some(self.ends.borrow_mut().entry(asked).or_insert_with(find).clone())
    }

    pub(crate) fn imports(&self, file: FileId) -> impl Iterator<Item = &'g ImportShape> + use<'g> {
        self.rows(Key::Imports(file)).filter_map(|(_, row)| match row {
            Row::Import(import) => Some(import.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn unit(&self, file: FileId) -> Option<UnitId> {
        Contribution::unit_of(self.rows(Key::Unit(file)))
    }

    /// What must hold for a file to be built.
    pub(crate) fn conditions(&self, file: FileId) -> &'g [BuildTag] {
        let conditions = self.rows(Key::Unit(file)).find_map(|(_, row)| match row {
            Row::Conditions(conditions) => Some(conditions.as_ref()),
            _ => None,
        });
        conditions.unwrap_or_default()
    }

    /// Whether the parser could not read some of the text of a package.
    pub(crate) fn is_damaged(&self, unit: UnitId) -> bool {
        self.rows(Key::Damaged(unit)).next().is_some()
    }

    /// The importable files of a directory, each with its package and whether only some builds have it.
    pub(crate) fn importable(&self, directory: &str) -> impl Iterator<Item = (FileId, UnitId, Name, bool)> + use<'g> {
        self.rows(Key::Directory(self.rules().key(directory))).filter_map(|(file, row)| match row {
            Row::Importable { unit, package, is_conditional } => Some((file, *unit, *package, *is_conditional)),
            _ => None,
        })
    }

    /// Whether a file that nobody could read may add to the names of a place: the directory of a package, or the root of
    /// the project for global names.
    pub(crate) fn has_unread(&self, place: &str) -> bool {
        self.rows(Key::Unread(self.rules().key(place))).next().is_some()
    }

    /// What stands at a path.
    pub(crate) fn standing(&self, path: &str) -> Option<Standing> {
        self.rows(Key::Path(self.rules().key(path))).find_map(|(file, row)| match row {
            Row::File { language } => Some(Standing::File(file, *language)),
            Row::Open => Some(Standing::Closed(file)),
            _ => None,
        })
    }

    /// The file at a path, and its language if this engine owns it.
    pub(crate) fn file_at(&self, path: &str) -> Option<(FileId, Option<Language>)> {
        match self.standing(path)? {
            Standing::File(file, language) => Some((file, language)),
            Standing::Closed(_) => None,
        }
    }

    /// What the manifest at a path says.
    pub(crate) fn manifest(&self, path: &str) -> Option<&'g Manifest> {
        self.rows(Key::Manifest(self.rules().key(path))).find_map(|(_, row)| match row {
            Row::Manifest(manifest) => Some(manifest.as_ref()),
            _ => None,
        })
    }

    /// The packages of the project with a name, by path.
    pub(crate) fn packages(&self, name: &str) -> impl Iterator<Item = &'g Package> + use<'g> {
        self.rows(Key::Named(ManifestName::Package(Name::new(name)))).filter_map(|(_, row)| match row {
            Row::Manifest(manifest) => match manifest.as_ref() {
                Manifest::Package(package) => Some(package),
                _ => None,
            },
            _ => None,
        })
    }

    /// Whether some `package.json` can have any name, because nobody could read it.
    pub(crate) fn has_unread_package(&self) -> bool {
        self.rows(Key::Named(ManifestName::AnyPackage)).next().is_some()
    }

    /// Whether the package in a directory can be imported by its name from other packages.
    pub(crate) fn is_linked(&self, directory: &str) -> bool {
        self.rows(Key::Linked(self.rules().key(directory))).next().is_some()
    }

    /// Whether a browser build can replace any file. Remember a miss: a first map invalidates skipped path lookups.
    /// On a hit, the individual path reads already track the relevant edits.
    pub(crate) fn has_replaced(&self) -> bool {
        let key = Key::Replacing.into();
        let found = self.tables.rows(key).next().is_some();
        if !found {
            self.reads.borrow_mut().insert(key);
        }
        found
    }

    /// What a build for browsers takes in place of the file at a path.
    pub(crate) fn replaced(&self, path: &str) -> impl Iterator<Item = &'g str> + use<'g> {
        self.rows(Key::Replaced(self.rules().key(path))).filter_map(|(_, row)| match row {
            Row::Replaced(by) => Some(by.as_ref()),
            _ => None,
        })
    }

    /// Whether a module of the project itself could be behind an import path that names no file.
    pub(crate) fn may_lead_inside(&self, path: &str) -> bool {
        let ends = path.match_indices('/').map(|(end, _)| end).chain([path.len()]);
        let mut starts = ends.map(|end| ManifestName::Module(Name::new(&path[..end])));
        starts.any(|start| self.rows(Key::Named(start)).next().is_some())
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
        let lists: &[_] = match self.source {
            Source::Own(facts) => &facts.lists,
            Source::Carried(words) => &words.lists,
        };
        lists[list.range()].iter().map(move |&term| place.at(term))
    }

    /// What items of a list say besides their term, by their place in it.
    pub(crate) fn tags(&self, list: List) -> Vec<(usize, Tag<Name, u64>)> {
        let at = |item: &u32| *item as usize - list.range().start;
        match self.source {
            Source::Own(facts) => {
                tags_in(&facts.tags, list).iter().map(|(item, tag)| (at(item), tag.shared(facts))).collect()
            }
            Source::Carried(words) => tags_in(&words.tags, list).iter().map(|(item, tag)| (at(item), *tag)).collect(),
        }
    }

    pub(crate) fn signature(&self, id: SignatureId) -> &'g Signature {
        match self.source {
            Source::Own(facts) => &facts.signatures[id],
            Source::Carried(words) => &words.signatures[id],
        }
    }

    /// The specifier of an import, what it takes, and whether it is a `require`.
    pub(crate) fn import(&self, id: ImportId) -> (&'g str, ImportKind<Name>, bool) {
        match self.source {
            Source::Own(facts) => {
                let import = &facts.imports[id];
                (&import.from, import.kind.shared(facts), import.by_require)
            }
            Source::Carried(words) => {
                let import = &words.imports[Id::new(id.index())];
                (&import.from, import.kind, import.by_require)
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
