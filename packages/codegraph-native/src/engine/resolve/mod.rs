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

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashSet;

use super::facts::{
    Base, DeclId, ExportId, ExportTarget, Family, FileFacts, Flags, Import, ImportId, Lexical, Meaning, Opening, Place,
    ScopeId, Term, TermId, Usage, UseId,
};
use super::name::{HashedMap, Name};
use super::tables::{FileId, Found, KeyHash, Reader, Symbol, TypeKey, UnitId, Written};
pub(crate) use builtins::is_global_object;
pub(crate) use ecma_modules::candidates;
use ecma_modules::Lead;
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
    /// At most one of several declarations, by their number there, and nobody knows which. The rest of the set says why.
    OneOf(u32),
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
    /// The way to the declaration is too long, or leads back to where it started.
    TooFar,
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

/// The declarations behind one token.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Set {
    /// The first is the one that a reader is shown.
    pub symbols: Box<[Symbol]>,
    /// What the token means in a build that has none of them: something outside the project, or what nobody knows.
    pub rest: Option<Resolution>,
}

/// What becomes of a declaration that a file adds to a module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Addition {
    /// A part of what the module exports under the name.
    To(Symbol),
    /// The module has nothing of the name.
    New,
    /// The module is none of the project.
    Outside,
    /// Nobody knows.
    Open,
}

#[derive(Debug)]
pub(crate) struct FileResults {
    /// Behind each [`Resolution::Several`] and [`Resolution::OneOf`].
    pub sets: Box<[Set]>,
    /// By use.
    pub uses: Box<[Resolution]>,
    /// The import of each name that only the imported package gives away: a Go package without an alias, or what a dot
    /// import brings along. Of every other one the facts know it ([`Lexical::Import`]). Sorted by use.
    pub imports: Box<[(UseId, ImportId)]>,
    /// The owner of each member that is declared outside the body of its type, such as a Go method.
    pub owners: Box<[(DeclId, Symbol)]>,
    /// ECMAScript modules that the file uses as values and not only for one of their names: `const all = module`. The
    /// global object is one as well.
    pub handed_on: Box<[(UseId, Module)]>,
    pub reads: Box<[KeyHash]>,
}

impl FileResults {
    /// The declarations that a token stands for if they are several.
    pub(crate) fn set(&self, id: UseId) -> Option<&Set> {
        match self.uses[id.index()] {
            Resolution::Several(set) => Some(&self.sets[set as usize]),
            _ => None,
        }
    }

    /// What nobody knows about a token.
    fn undecided(&self, id: UseId) -> Resolution {
        self.set(id).map_or(Some(self.uses[id.index()]), |set| set.rest).unwrap_or(Resolution::NotAReference)
    }

    /// Why a token can mean something that nobody found, or nothing.
    pub(crate) fn open(&self, id: UseId) -> Option<Reason> {
        let undecided = match self.undecided(id) {
            Resolution::OneOf(set) => self.sets[set as usize].rest?,
            other => other,
        };
        match undecided {
            Resolution::Ambiguous(reason) | Resolution::Unresolved(reason) => Some(reason),
            _ => None,
        }
    }

    /// The only declarations that an open token can mean, or nothing if it could be any.
    pub(crate) fn candidates(&self, id: UseId) -> Option<&Set> {
        match self.undecided(id) {
            Resolution::OneOf(set) => Some(&self.sets[set as usize]),
            _ => None,
        }
    }
}

/// Where the imports of a file lead. A module index needs only this, and it takes a fraction of the work.
#[derive(Debug)]
pub(crate) struct ImportResults {
    /// By import.
    pub targets: Box<[ImportTarget]>,
    /// By export, for those that name another module.
    pub exports: Box<[Option<ImportTarget>]>,
    /// Where other builds lead an import, or an export that names another module. Few packages do that.
    pub other_targets: Box<[(ImportId, ImportTarget)]>,
    pub other_exports: Box<[(ExportId, ImportTarget)]>,
    /// What the file declares for other modules, by the declarations at the top of each `declare module`.
    pub additions: Box<[(DeclId, Addition)]>,
    /// What the imports without a target stand for. A file there can be one that nobody listed.
    pub sought: Box<[Box<str>]>,
    pub reads: Box<[KeyHash]>,
}

impl ImportResults {
    /// Where an import leads, in whichever build.
    pub(crate) fn targets_of(&self, id: ImportId) -> impl Iterator<Item = ImportTarget> + '_ {
        let others = self.other_targets.iter().filter(move |(import, _)| *import == id);
        std::iter::once(self.targets[id.index()]).chain(others.map(|(_, target)| *target))
    }

    /// The same for an export that names another module.
    pub(crate) fn exports_of(&self, id: ExportId) -> impl Iterator<Item = ImportTarget> + '_ {
        let others = self.other_exports.iter().filter(move |(export, _)| *export == id);
        self.exports[id.index()].into_iter().chain(others.map(|(_, target)| *target))
    }
}

pub(crate) struct Resolver<'g> {
    file: FileId,
    facts: &'g FileFacts,
    unit: UnitId,
    reader: Reader<'g>,
    uses: RefCell<Vec<Option<Resolution>>>,
    /// Types of terms already read, in any file. Nothing while a type is being worked out.
    terms: RefCell<HashedMap<(usize, TermId), Option<Ty<'g>>>>,
    /// By type and its file, name and the unit that asks, because a unit may not see every member.
    members: RefCell<HashedMap<GoMember, Resolution>>,
    sets: RefCell<Vec<Set>>,
    imports: RefCell<Vec<(UseId, ImportId)>>,
    go_imports: RefCell<HashedMap<FileId, std::rc::Rc<GoImports<'g>>>>,
    /// By the file that imports, and the hash of what it writes.
    modules: RefCell<HashedMap<(FileId, u64), Lead>>,
    /// Whether one of them is another module in other builds.
    has_versions: Cell<bool>,
    /// The paths where modules without a target were looked for.
    sought: RefCell<Vec<Box<str>>>,
    /// What the file itself writes about where its types get further members from.
    own_bases: OnceCell<HashedMap<TypeKey, Vec<&'g Base>>>,
    depth: Cell<u32>,
}

type GoMember = (TypeKey, Option<FileId>, Name, Option<UnitId>);

/// How many values of names with one spelling are looked at before nobody knows what such a name holds.
const MAX_GIVEN: usize = 8;

/// How far a chain of types, aliases and re-exports is followed. Ordinary code needs a handful of steps.
const MAX_STEPS: u32 = 64;

pub(crate) fn resolve_file(file: FileId, facts: &FileFacts, reader: Reader) -> FileResults {
    let resolver = Resolver::new(file, facts, reader);
    let uses: Box<[_]> = facts.uses.ids().map(|id| resolver.resolve(id)).collect();
    let owners = resolver.owners();
    let mut handed_on = handed_on(facts, &uses);
    if resolver.has_versions.get() {
        let others = handed_on.iter().filter_map(|(id, _)| match facts.uses[*id].lexical {
            Lexical::Import(import) => Some((*id, import)),
            _ => None,
        });
        let others = others.flat_map(|(id, import)| resolver.ecma_others(import).map(move |other| (id, other.file())));
        let others: Vec<_> = others.collect();
        handed_on.extend(others.into_iter().filter_map(|(id, other)| match other {
            ImportTarget::File(file) => Some((id, Module::File(file))),
            _ => None,
        }));
    }
    let handed_on = handed_on.into();
    let Resolver { sets, imports, reader, .. } = resolver;
    let mut imports = imports.into_inner();
    imports.sort_unstable_by_key(|(id, _)| id.index());
    let (sets, imports) = (sets.into_inner().into(), imports.into());
    FileResults { sets, uses, imports, owners, handed_on, reads: reader.into_reads() }
}

fn handed_on(facts: &FileFacts, results: &[Resolution]) -> Vec<(UseId, Module)> {
    let modules = facts.uses.iter().filter_map(|(id, each)| match (results[id.index()], each.place) {
        // An export clause passes the module on to files that follow it from there.
        _ if each.usage == Usage::Either => None,
        (Resolution::Module(module @ Module::File(_)), Place::Bare | Place::Member(_)) => Some((id, module)),
        (Resolution::External, Place::Bare) => is_global_object(facts.name(each.name)).then_some((id, Module::Globals)),
        _ => None,
    });
    let mut found: Vec<_> = modules.collect();
    if !found.is_empty() {
        let before_dot = facts.uses.iter().filter_map(|(_, each)| match each.place {
            Place::Member(of) => Some(facts.terms[of]),
            _ => None,
        });
        let opened: HashSet<_> =
            before_dot.filter_map(|term| if let Term::Name(id) = term { Some(id) } else { None }).collect();
        found.retain(|(id, _)| !opened.contains(id));
    }
    found
}

pub(crate) fn resolve_imports(file: FileId, facts: &FileFacts, reader: Reader) -> ImportResults {
    let resolver = Resolver::new(file, facts, reader);
    let targets = facts.imports.ids().map(|id| resolver.import_target(id)).collect();
    let mut other_exports = Vec::new();
    let exports = facts.exports.iter().map(|(id, export)| match &export.target {
        ExportTarget::Local(_) | ExportTarget::Own(_) | ExportTarget::Open => None,
        ExportTarget::From { from, .. } | ExportTarget::Namespace { from } | ExportTarget::Star { from } => {
            let lead = resolver.ecma_lead(file, from, false);
            other_exports.extend(lead.each().skip(1).map(|other| (id, other.file())));
            Some(lead.target.file())
        }
    });
    let exports = exports.collect();
    let mut other_targets = Vec::new();
    if resolver.has_versions.get() {
        for id in facts.imports.ids() {
            other_targets.extend(resolver.ecma_others(id).map(|other| (id, other.file())));
        }
    }
    let sought = resolver.sought.take().into();
    let additions = resolver.additions();
    let (other_targets, other_exports) = (other_targets.into(), other_exports.into());
    let reads = resolver.reader.into_reads();
    ImportResults { targets, exports, other_targets, other_exports, additions, sought, reads }
}

impl<'g> Resolver<'g> {
    fn new(file: FileId, facts: &'g FileFacts, reader: Reader<'g>) -> Self {
        Self {
            file,
            facts,
            unit: reader.unit(file).unwrap_or(UnitId::file(file)),
            sets: RefCell::default(),
            imports: RefCell::default(),
            reader,
            uses: RefCell::new(vec![None; facts.uses.len()]),
            terms: RefCell::default(),
            members: RefCell::default(),
            go_imports: RefCell::default(),
            modules: RefCell::default(),
            has_versions: Cell::new(false),
            sought: RefCell::default(),
            own_bases: OnceCell::new(),
            depth: Cell::new(0),
        }
    }

    fn resolve(&self, id: UseId) -> Resolution {
        if let Some(known) = self.uses.borrow()[id.index()] {
            return known;
        }
        // Whoever comes back here while the answer is being worked out must not run in a circle.
        self.uses.borrow_mut()[id.index()] = Some(Resolution::Unresolved(Reason::TooFar));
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
            Place::Member(of) => {
                let receiver = self.seen_from(each.scope, self.eval(self.own(of)));
                self.member(&receiver, name, each.usage, self.file)
            }
            Place::Key(of) => match self.family() {
                Family::Go => self.go_key(id, name, of),
                Family::Ecma => {
                    let expected = self.seen_from(each.scope, self.eval_value(self.own(of)));
                    self.ecma_member(&expected, name, each.usage)
                }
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
        let id = self.facts.meant(id);
        let decl = &self.facts.decls[id];
        if decl.flags.has(Flags::LOCAL) {
            return Resolution::Local(id);
        }
        Resolution::Target(Symbol { file: self.file, stable: decl.stable })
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
        let (mut symbols, mut rest) = (Vec::new(), None);
        for each in &found {
            match *each {
                Resolution::Target(symbol) => symbols.push(symbol),
                Resolution::Several(set) => {
                    let set = &self.sets.borrow()[set as usize];
                    symbols.extend_from_slice(&set.symbols);
                    rest = rest.or(set.rest);
                }
                _ => {}
            }
        }
        self.several(symbols.into_iter(), rest).unwrap_or_else(|| {
            let is_open = |each: &&Resolution| **each != Resolution::External;
            *found.iter().find(is_open).unwrap_or(&Resolution::External)
        })
    }

    /// The one result for declarations that are all right, or nothing without any.
    fn several(&self, symbols: impl Iterator<Item = Symbol>, rest: Option<Resolution>) -> Option<Resolution> {
        let mut kept = Vec::new();
        for symbol in symbols {
            if !kept.contains(&symbol) {
                kept.push(symbol);
            }
        }
        match kept[..] {
            [] => None,
            [only] if rest.is_none() => Some(Resolution::Target(only)),
            _ => Some(Resolution::Several(self.set(Set { symbols: kept.into(), rest }))),
        }
    }

    /// The result for a token that means one of these declarations or nothing in the project.
    fn at_most(&self, symbols: impl Iterator<Item = Symbol>, reason: Reason) -> Resolution {
        let rest = Some(Resolution::Ambiguous(reason));
        Resolution::OneOf(self.set(Set { symbols: symbols.collect(), rest }))
    }

    /// The number of a set, which is the same for equal ones.
    fn set(&self, wanted: Set) -> u32 {
        let mut sets = self.sets.borrow_mut();
        let known = sets.iter().position(|set| *set == wanted);
        known.unwrap_or_else(|| {
            sets.push(wanted);
            sets.len() - 1
        }) as u32
    }

    /// The declaration that a reader is shown for a result.
    fn first_target(&self, resolution: Resolution) -> Option<Symbol> {
        match resolution {
            Resolution::Target(symbol) => Some(symbol),
            Resolution::Several(set) => self.sets.borrow()[set as usize].symbols.first().copied(),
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
            (Lexical::Free, Family::Go) => {
                let (found, import) = self.go_outer(self.file, name);
                self.imports.borrow_mut().extend(import.map(|import| (id, import)));
                found
            }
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
            Family::Ecma => {
                let Import { from, by_require, .. } = &self.facts.imports[id];
                self.ecma_lead(self.file, from, *by_require).target.file()
            }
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
