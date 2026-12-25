//! Gives every identifier of one file its one result.
//!
//! The input is the file's own facts and a [`Reader`]; the output is the results and the keys that were read. Nothing
//! else goes in or out, so two runs over equal input give equal results, and an update may keep a result whose reads
//! did not change.

mod builtins;
mod ecma;
mod ecma_modules;
mod eval;
mod go;
mod go_imports;
mod ty;

use std::cell::{Cell, RefCell};

use super::facts::{
    DeclId, ExportTarget, Family, FileFacts, Flags, ImportId, Lexical, Meaning, Opening, Place, TermId, Usage, UseId,
};
use super::name::{HashedMap, Name};
use super::tables::{FileId, Found, KeyHash, Reader, Symbol, Tables, TypeKey, UnitId, Written};
use go_imports::GoImports;
pub(crate) use ty::Module;
use ty::Ty;

/// What an identifier refers to. Every token of a file gets exactly one per role.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Resolution {
    /// A declaration that only this file can name.
    Local(DeclId),
    Target(Symbol),
    /// Several declarations, by their number in [`FileResults::sets`], and the token stands for each of them: for a type
    /// and a value in an import clause, or for one declaration in each build. A reader must take all of them or none.
    Several(u32),
    /// A whole file or package.
    Module(Module),
    /// Declared outside the project, or by the language itself.
    External,
    /// The token never names anything.
    NotAReference,
    /// More than one declaration fits and nothing decides between them.
    Ambiguous(Reason),
    Unresolved(Reason),
}

/// Why an identifier has no target. Each reason keeps a list that could contain the identifier from being complete.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum Reason {
    /// No scope, import or unit declares the name.
    UnknownName,
    /// Nothing is known about the type before the dot.
    UnknownReceiver,
    /// The type is known and does not have the member.
    NoSuchMember,
    SeveralMembers,
    /// Declarations for different builds, and the use fits more than one.
    BuildVariants,
    /// The name is missing, but so is a file that could declare it.
    IncompleteUnit,
    MissingModule,
    /// A type outside the project could have a nearer member of the name.
    MayBeHidden,
    /// A literal key that is a field name or an expression, depending on an unknown type.
    KeyOrName,
    /// The answer depends on itself.
    Cycle,
    /// The lowering has no rule for the form.
    Unsupported,
}

/// Where the specifier of an import leads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ImportTarget {
    /// For a Go package, its first file in path order.
    File(FileId),
    Outside,
    Missing,
}

#[derive(Debug)]
pub(crate) struct FileResults {
    /// The declarations behind each [`Resolution::Several`].
    pub sets: Box<[Box<[Symbol]>]>,
    /// By use.
    pub uses: Box<[Resolution]>,
    /// The owner of each member that is declared outside the body of its type, such as a Go method.
    pub owners: Box<[(DeclId, Symbol)]>,
    pub reads: Box<[KeyHash]>,
}

/// Where the imports of a file lead. A module index needs only this, and it takes a fraction of the work.
#[derive(Debug)]
pub(crate) struct ImportResults {
    /// By import.
    pub targets: Box<[ImportTarget]>,
    /// By export, for those that name another module.
    pub exports: Box<[Option<ImportTarget>]>,
    pub reads: Box<[KeyHash]>,
}

pub(crate) struct Resolver<'g> {
    file: FileId,
    facts: &'g FileFacts,
    unit: UnitId,
    reader: Reader<'g>,
    uses: RefCell<Vec<Option<Resolution>>>,
    /// Types of terms already read, in any file. Nothing while a type is being worked out.
    terms: RefCell<HashedMap<(FileId, TermId), Option<Ty<'g>>>>,
    /// By type, name and the unit that asks, because a unit may not see every member.
    members: RefCell<HashedMap<GoMember, Resolution>>,
    sets: RefCell<Vec<Box<[Symbol]>>>,
    go_imports: RefCell<HashedMap<FileId, std::rc::Rc<GoImports<'g>>>>,
    depth: Cell<u32>,
}

type GoMember = (TypeKey, Name, Option<UnitId>);

/// How far a chain of types, aliases and re-exports is followed. Ordinary code needs a handful of steps.
const MAX_STEPS: u32 = 64;

pub(crate) fn resolve_file(file: FileId, facts: &FileFacts, tables: &Tables) -> FileResults {
    let resolver = Resolver::new(file, facts, tables);
    let uses = facts.uses.ids().map(|id| resolver.resolve(id)).collect();
    let owners = resolver.owners();
    let Resolver { sets, reader, .. } = resolver;
    FileResults { sets: sets.into_inner().into(), uses, owners, reads: reader.into_reads() }
}

pub(crate) fn resolve_imports(file: FileId, facts: &FileFacts, tables: &Tables) -> ImportResults {
    let resolver = Resolver::new(file, facts, tables);
    let targets = facts.imports.ids().map(|id| resolver.import_target(id)).collect();
    let exports = facts.exports.iter().map(|(_, export)| match &export.target {
        ExportTarget::Local(_) => None,
        ExportTarget::From { from, .. } | ExportTarget::Namespace { from } | ExportTarget::Star { from } => {
            Some(resolver.ecma_module(file, from).file())
        }
    });
    ImportResults { targets, exports: exports.collect(), reads: resolver.reader.into_reads() }
}

impl<'g> Resolver<'g> {
    fn new(file: FileId, facts: &'g FileFacts, tables: &'g Tables) -> Self {
        let reader = Reader::new(tables);
        Self {
            file,
            facts,
            unit: reader.unit(file).unwrap_or(UnitId::file(file)),
            sets: RefCell::default(),
            reader,
            uses: RefCell::new(vec![None; facts.uses.len()]),
            terms: RefCell::default(),
            members: RefCell::default(),
            go_imports: RefCell::default(),
            depth: Cell::new(0),
        }
    }

    fn resolve(&self, id: UseId) -> Resolution {
        if let Some(known) = self.uses.borrow()[id.index()] {
            return known;
        }
        // Whoever comes back here while the answer is being worked out must not run in a circle.
        self.uses.borrow_mut()[id.index()] = Some(Resolution::Unresolved(Reason::Cycle));
        let resolution = self.look_up(id);
        self.uses.borrow_mut()[id.index()] = Some(resolution);
        resolution
    }

    fn look_up(&self, id: UseId) -> Resolution {
        let each = &self.facts.uses[id];
        let name = self.facts.name(each.name);
        match each.place {
            Place::Declaration(decl) => self.declared(decl),
            Place::Excluded(_) => Resolution::NotAReference,
            Place::Unplaced => Resolution::Unresolved(Reason::Unsupported),
            Place::Label => match each.lexical {
                Lexical::Local(decl) => Resolution::Local(decl),
                _ => Resolution::NotAReference,
            },
            // An export clause passes on everything that has the name.
            Place::Bare if each.usage == Usage::Either => self.ecma_outer(self.file, name, each.usage),
            Place::Bare => self.bare(id, name),
            Place::Member(of) => self.member(&self.eval(self.own(of)), name, each.usage, self.file),
            Place::Key(of) => match self.family() {
                Family::Go => self.go_key(id, name, of),
                Family::Ecma => self.ecma_member(&self.eval_value(self.own(of)), name, each.usage),
            },
            Place::Import(import) | Place::ImportAlias(import) => match self.family() {
                Family::Go => self.go_package(self.own_go_imports().target(import)),
                Family::Ecma => self.ecma_import(import, each.usage),
            },
            Place::ExportAlias(export) | Place::ReExport(export) => self.ecma_exported(export),
        }
    }

    fn family(&self) -> Family {
        self.facts.language.family()
    }

    fn own(&self, term: TermId) -> Written<'g> {
        Written::own(self.file, self.facts, term)
    }

    /// The identity under which a declaration of this file is known.
    fn declared(&self, id: DeclId) -> Resolution {
        let decl = &self.facts.decls[id];
        if let Some(meant) = decl.narrows {
            return self.declared(meant);
        }
        if decl.flags.has(Flags::LOCAL) {
            return Resolution::Local(id);
        }
        // An overload stands for the implementation behind it.
        let whole = |other: &DeclId| {
            let other = &self.facts.decls[*other];
            other.kind == decl.kind && !other.flags.has(Flags::SIGNATURE)
        };
        let is_overload = decl.flags.has(Flags::SIGNATURE);
        let meant = is_overload.then(|| self.facts.namesakes(id).into_iter().find(whole)).flatten();
        let stable = self.facts.decls[meant.unwrap_or(id)].stable;
        Resolution::Target(Symbol { file: self.file, stable })
    }

    /// A declaration that a lookup found. One inside a function keeps its local identity.
    fn found(&self, found: &Found) -> Resolution {
        let is_own = found.symbol.file == self.file && found.flags.has(Flags::LOCAL);
        let own = is_own.then(|| self.facts.decl_with_stable(found.symbol.stable)).flatten();
        own.map_or(Resolution::Target(found.symbol), Resolution::Local)
    }

    /// Looks a name up under each meaning that its place allows. Only an import or an export clause allows more than
    /// one, and it stands for everything that is found.
    fn each_meaning(&self, usage: Usage, find: impl Fn(Meaning) -> Resolution) -> Resolution {
        let meaning = usage.meaning(self.family());
        if usage != Usage::Either {
            return find(meaning);
        }
        let found: Vec<_> = meaning.each().map(find).collect();
        let symbols = found.iter().filter_map(|each| match each {
            Resolution::Target(symbol) => Some(*symbol),
            _ => None,
        });
        self.several(symbols).unwrap_or_else(|| {
            let is_open = |each: &&Resolution| **each != Resolution::External;
            *found.iter().find(is_open).unwrap_or(&Resolution::External)
        })
    }

    /// The one result for declarations that are all right, or nothing without any.
    fn several(&self, symbols: impl Iterator<Item = Symbol>) -> Option<Resolution> {
        let mut kept = Vec::new();
        for symbol in symbols {
            if !kept.contains(&symbol) {
                kept.push(symbol);
            }
        }
        if let [] | [_] = kept[..] {
            return kept.pop().map(Resolution::Target);
        }
        let mut sets = self.sets.borrow_mut();
        let known = sets.iter().position(|set| **set == *kept);
        let set = known.unwrap_or_else(|| {
            sets.push(kept.into());
            sets.len() - 1
        });
        Some(Resolution::Several(set as u32))
    }

    /// The declaration that a reader is shown for a result.
    fn first_target(&self, resolution: Resolution) -> Option<Symbol> {
        match resolution {
            Resolution::Target(symbol) => Some(symbol),
            Resolution::Several(set) => self.sets.borrow()[set as usize].first().copied(),
            _ => None,
        }
    }

    fn bare(&self, id: UseId, name: Name) -> Resolution {
        let usage = self.facts.uses[id].usage;
        if let Some(found) = self.opened(id, name) {
            return found;
        }
        match (self.facts.uses[id].lexical, self.family()) {
            (Lexical::Local(decl), _) => self.declared(decl),
            (Lexical::Import(import), Family::Go) => self.go_package(self.own_go_imports().target(import)),
            (Lexical::Import(import), Family::Ecma) => self.ecma_import(import, usage),
            (Lexical::Unsure, _) => Resolution::Unresolved(Reason::Unsupported),
            (Lexical::Free, Family::Go) => self.go_outer(self.file, name),
            (Lexical::Free, Family::Ecma) => self.ecma_global(name, usage),
        }
    }

    /// What the open scopes between a use and its lexical answer say about the name, from the inside out. Nothing if
    /// certainly none of them has it.
    fn opened(&self, id: UseId, name: Name) -> Option<Resolution> {
        let each = &self.facts.uses[id];
        let bound = match each.lexical {
            Lexical::Local(decl) => Some(self.facts.decls[decl].scope),
            _ => None,
        };
        let between = self.facts.scopes_from(each.opened?).take_while(|(scope, _)| Some(*scope) != bound);
        between.filter_map(|(_, scope)| scope.opening).find_map(|opening| {
            let ty = match opening {
                Opening::MembersOf(term) => self.eval(self.own(term)),
                Opening::ReceiverOfArgument { call, argument } => self.receiver_of_argument(call, argument),
            };
            let found = self.member(&ty, name, each.usage, self.file);
            (found != Resolution::Unresolved(Reason::NoSuchMember)).then_some(found)
        })
    }

    /// The member of a receiver, as code in the file `from` writes it.
    fn member(&self, receiver: &Ty<'g>, name: Name, usage: Usage, from: FileId) -> Resolution {
        match self.family() {
            Family::Go => self.go_member(receiver, name, from),
            Family::Ecma => self.ecma_member(receiver, name, usage),
        }
    }

    fn import_target(&self, id: ImportId) -> ImportTarget {
        match self.family() {
            Family::Go => self.own_go_imports().target(id).file(),
            Family::Ecma => self.ecma_module(self.file, &self.facts.imports[id].from).file(),
        }
    }

    fn owners(&self) -> Box<[(DeclId, Symbol)]> {
        match self.family() {
            Family::Go => self.go_owners(),
            Family::Ecma => Box::default(),
        }
    }

    /// Runs `step` unless the chain that led here is already too long.
    fn bounded<T>(&self, otherwise: T, step: impl FnOnce() -> T) -> T {
        if self.depth.get() >= MAX_STEPS {
            return otherwise;
        }
        self.depth.set(self.depth.get() + 1);
        let result = step();
        self.depth.set(self.depth.get() - 1);
        result
    }
}
