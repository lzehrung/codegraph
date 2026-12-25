//! The only door to another file.

use std::cell::RefCell;

use super::{
    Contribution, ExportRow, FileId, GoModule, GoWork, ImportRow, Key, KeyHash, Manifest, PathKey, PathRules, Row,
    Symbol, Tables, TypeKey, UnitId,
};
use crate::engine::facts::{
    BaseKind, BuildTag, DeclId, DeclKind, FileFacts, Flags, Language, Lexical, List, Meaning, Place, Signature,
    SignatureId, Term, TermId, TypePath, Typing, Usage, UseId,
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

    /// The path of a file. A number keeps its path for life, so there is nothing to note.
    pub(crate) fn path_of(&self, file: FileId) -> &'g str {
        self.tables.path(file)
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
        let tables = self.tables;
        self.rows(Key::Bases(ty)).filter_map(move |(file, row)| {
            let Row::Base { kind, nth, .. } = *row else { return None };
            let facts = tables.facts(file)?;
            // The key contains the unit, so a file that changes its unit changes this key too.
            let unit = Contribution::unit_of(tables.rows(Key::Unit(file).into()))?;
            let mut written = facts.bases.iter().filter(|base| TypeKey::new(unit, base.of) == ty);
            let term = written.nth(nth as usize)?.term;
            Some(FoundBase { kind, written: Written { file, facts, term } })
        })
    }

    pub(crate) fn item(&self, symbol: Symbol) -> Option<Item<'g>> {
        self.rows(Key::Item(symbol)).find(|(file, _)| *file == symbol.file)?;
        let facts = self.tables.facts(symbol.file)?;
        let decl = facts.decl_with_stable(symbol.stable)?;
        Some(Item { file: symbol.file, facts, decl })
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

    /// The readable files of a unit, whether each is free of syntax errors, and their build constraints.
    pub(crate) fn unit_files(
        &self,
        unit: UnitId,
    ) -> impl Iterator<Item = (FileId, bool, Option<&'g BuildTag>)> + use<'g> {
        self.rows(Key::UnitFiles(unit)).filter_map(|(file, row)| match row {
            Row::UnitFile { readable, build_tag } => Some((file, *readable, build_tag.as_ref())),
            _ => None,
        })
    }

    /// The importable Go files of a directory; the package is missing for a file nobody could read.
    pub(crate) fn go_files(
        &self,
        directory: PathKey,
    ) -> impl Iterator<Item = (FileId, Option<(UnitId, Name)>)> + use<'g> {
        self.rows(Key::Directory(directory)).filter_map(|(file, row)| match row {
            Row::GoFile(package) => Some((file, *package)),
            _ => None,
        })
    }

    /// The listed file at a path, and its language if this engine owns it.
    pub(crate) fn file_at(&self, path: &str) -> Option<(FileId, Option<Language>)> {
        self.rows(Key::Path(self.rules().key(path))).find_map(|(file, row)| match row {
            Row::File { language } => Some((file, *language)),
            _ => None,
        })
    }

    pub(crate) fn go_module(&self, directory: &str) -> Option<&'g GoModule> {
        self.rows(Key::GoModule(self.rules().key(directory))).find_map(|(_, row)| match row {
            Row::Manifest(manifest) => match manifest.as_ref() {
                Manifest::GoModule(module) => Some(module),
                _ => None,
            },
            _ => None,
        })
    }

    pub(crate) fn go_work(&self, directory: &str) -> Option<&'g GoWork> {
        self.rows(Key::GoWork(self.rules().key(directory))).find_map(|(_, row)| match row {
            Row::Manifest(manifest) => match manifest.as_ref() {
                Manifest::GoWork(work) => Some(work),
                _ => None,
            },
            _ => None,
        })
    }

    /// Whether the project itself is behind specifiers that start with `name`.
    pub(crate) fn is_module_name(&self, name: &str) -> bool {
        self.rows(Key::ModuleName(Name::new(name))).next().is_some()
    }
}

/// A declaration's own words about itself. Everything reachable from here is covered by its digest.
#[derive(Clone, Copy)]
pub(crate) struct Item<'g> {
    file: FileId,
    facts: &'g FileFacts,
    decl: DeclId,
}

impl<'g> Item<'g> {
    /// A declaration of the file that is being resolved, which needs no lookup.
    pub(crate) fn own(file: FileId, facts: &'g FileFacts, decl: DeclId) -> Self {
        Self { file, facts, decl }
    }

    pub(crate) fn file(&self) -> FileId {
        self.file
    }

    pub(crate) fn stable(&self) -> u64 {
        self.facts.decls[self.decl].stable
    }

    pub(crate) fn path(&self) -> TypePath {
        self.facts.decls[self.decl].path
    }

    pub(crate) fn kind(&self) -> DeclKind {
        self.facts.decls[self.decl].kind
    }

    pub(crate) fn flags(&self) -> Flags {
        self.facts.decls[self.decl].flags
    }

    /// The written type, or the initializer when the second part is false.
    pub(crate) fn typing(&self) -> Option<(Written<'g>, bool)> {
        let (term, written) = match self.facts.decls[self.decl].typing {
            Typing::Unknown => return None,
            Typing::Written(term) => (term, true),
            Typing::Value(term) => (term, false),
        };
        Some((Written { file: self.file, facts: self.facts, term }, written))
    }

    pub(crate) fn signature(&self) -> Option<SignatureId> {
        self.facts.decls[self.decl].signature
    }

    /// Any term of the declaration's file, as the place from which its signature is read.
    pub(crate) fn place(&self) -> Written<'g> {
        Written { file: self.file, facts: self.facts, term: crate::engine::arena::Id::new(0) }
    }
}

/// A term together with the file whose names it uses. It can only be walked downwards.
#[derive(Clone, Copy)]
pub(crate) struct Written<'g> {
    file: FileId,
    facts: &'g FileFacts,
    term: TermId,
}

/// How a name inside a written term is bound in its own file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bound {
    /// A type parameter or another name that only the declaration itself can explain.
    Inside,
    /// To be looked up at module level.
    Outer,
}

/// A name inside a written term.
pub(crate) struct WrittenName<'g> {
    pub name: Name,
    /// The term before the dot.
    pub of: Option<Written<'g>>,
    pub usage: Usage,
    pub bound: Bound,
}

impl<'g> Written<'g> {
    pub(crate) fn own(file: FileId, facts: &'g FileFacts, term: TermId) -> Self {
        Self { file, facts, term }
    }

    pub(crate) fn file(&self) -> FileId {
        self.file
    }

    pub(crate) fn id(&self) -> TermId {
        self.term
    }

    pub(crate) fn term(&self) -> &'g Term {
        &self.facts.terms[self.term]
    }

    pub(crate) fn at(&self, term: TermId) -> Self {
        Self { term, ..*self }
    }

    pub(crate) fn list(&self, list: List) -> impl Iterator<Item = Self> + use<'g> {
        let place = *self;
        self.facts.list(list).iter().map(move |&term| place.at(term))
    }

    pub(crate) fn signature(&self, id: SignatureId) -> &'g Signature {
        &self.facts.signatures[id]
    }

    pub(crate) fn name(&self, id: UseId) -> WrittenName<'g> {
        let each = &self.facts.uses[id];
        let inside = matches!(each.lexical, Lexical::Local(decl) if self.facts.decls[decl].flags.has(Flags::LOCAL));
        WrittenName {
            name: self.facts.name(each.name),
            of: if let Place::Member(of) = each.place { Some(self.at(of)) } else { None },
            usage: each.usage,
            bound: if inside || each.lexical == Lexical::Unsure { Bound::Inside } else { Bound::Outer },
        }
    }
}
