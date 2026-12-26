//! Gives every identifier of one file its one result.
//!
//! The input is the file's own facts and a [`Reader`]; the output is the results and the keys that were read. Nothing
//! else goes in or out, so two runs over equal input give equal results, and an update may keep a result whose reads
//! did not change.

mod calls;
pub(crate) mod ecma;
pub(crate) mod ecma_modules;
mod eval;
pub(crate) mod go;
mod go_builtins;
mod go_imports;
mod ty;

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;

use super::facts::{
    Among, AmongId, Base, Binder, DeclId, ExportId, ExportTarget, FileFacts, Flags, ImportId, Lexical, Meaning,
    Opening, Place, ScopeId, Term, TermId, TypePath, Usage, UseId,
};
use super::name::{hash_of, HashedMap, Name};
use super::rules::{Memory, Rules};
use super::tables::{FileId, Found, KeyHash, Passes, Reader, Reads, Symbol, TypeKey, UnitId, Written};
use super::work::{count, Work};
#[cfg(test)]
pub(crate) use calls::fit;
pub(crate) use ty::{Module, Origin, Ty};

/// What an identifier refers to. Every token of a file gets exactly one per role.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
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

impl Resolution {
    /// Whether it leads to declarations of the project.
    pub(crate) fn is_found(self) -> bool {
        matches!(self, Self::Local(_) | Self::Target(_) | Self::Several(_) | Self::OneOf(_))
    }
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
#[derive(Clone, Debug, PartialEq, Hash)]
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
    /// What the file declares for other modules, by the declarations at the top of each `declare module`.
    pub additions: Box<[(DeclId, Addition)]>,
    pub reads: Reads,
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
    /// What others can take from here although it comes from elsewhere.
    pub passes: Passes,
    /// The paths that stand for no listed file, or for one behind better places. A file there can be one that nobody
    /// lists. The number says how many of the files that a path stands for were looked for in vain.
    pub sought: Box<[(Box<str>, usize)]>,
    /// The files without code of this engine, or that nobody can read, that are the first to stand for a path. Nobody may
    /// list them.
    pub reached: Box<[FileId]>,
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

/// Where an import leads. A package can lead every build to a file of its own.
#[derive(Clone)]
pub(crate) struct Lead<T> {
    /// The place that a reader is shown.
    pub target: T,
    /// Where other builds get, if that is somewhere else.
    pub others: Option<Rc<[T]>>,
}

impl<T: Copy> Lead<T> {
    /// A place that every build gets to.
    pub(crate) fn only(target: T) -> Self {
        Self { target, others: None }
    }

    fn each(&self) -> impl Iterator<Item = T> + '_ {
        std::iter::once(self.target).chain(self.others.iter().flat_map(|others| others.iter().copied()))
    }

    fn map<U>(&self, change: impl Fn(T) -> U) -> Lead<U> {
        let others = self.others.as_ref().map(|others| others.iter().map(|other| change(*other)).collect());
        Lead { target: change(self.target), others }
    }
}

pub(crate) struct Resolver<'g> {
    file: FileId,
    facts: &'g FileFacts,
    rules: &'static Rules,
    unit: UnitId,
    reader: Reader<'g>,
    uses: RefCell<Vec<Option<Resolution>>>,
    /// Types of terms already read, in any file. Nothing while a type is being worked out.
    terms: RefCell<HashedMap<(usize, TermId), Option<Ty<'g>>>>,
    /// What each call with labels or function literals can mean.
    calls: RefCell<HashedMap<TermId, Rc<calls::Matches<'g>>>>,
    memory: Memory,
    sets: RefCell<Vec<Set>>,
    /// The number of each set by its hash.
    set_numbers: RefCell<HashedMap<u64, u32>>,
    imports: RefCell<Vec<(UseId, ImportId)>>,
    /// See [`ImportResults::sought`].
    sought: RefCell<Vec<(Box<str>, usize)>>,
    /// See [`ImportResults::reached`].
    reached: RefCell<Vec<FileId>>,
    /// What the file itself writes about where its types get further members from.
    own_bases: OnceCell<HashedMap<TypeKey, Vec<&'g Base>>>,
    depth: Cell<u32>,
}

/// How far a chain of types and aliases is followed. Ordinary code needs a handful of steps.
const MAX_STEPS: u32 = 64;

pub(crate) fn resolve_file(file: FileId, facts: &FileFacts, reader: Reader) -> FileResults {
    count(Work::FilesResolved, 1);
    let resolver = Resolver::new(file, facts, reader);
    let uses: Box<[_]> = facts.uses.ids().map(|id| resolver.resolve(id)).collect();
    let owners = resolver.owners();
    let mut handed_on = handed_on(facts, &uses);
    // Another build hands on another module.
    for at in 0..handed_on.len() {
        let (id, _) = handed_on[at];
        let Lexical::Import(import) = facts.uses[id].lexical else { continue };
        let lead = (resolver.rules.import_target)(&resolver, import);
        handed_on.extend(lead.each().skip(1).filter_map(|other| match other {
            ImportTarget::File(file) => Some((id, Module::File(file))),
            _ => None,
        }));
    }
    handed_on.extend(resolver.unfollowed_modules(&uses));
    let handed_on = handed_on.into();
    let additions = resolver.additions();
    let Resolver { sets, imports, reader, .. } = resolver;
    let mut imports = imports.into_inner();
    imports.sort_unstable_by_key(|(id, _)| id.index());
    let (sets, imports) = (sets.into_inner().into(), imports.into());
    FileResults { sets, uses, imports, owners, handed_on, additions, reads: reader.into_reads() }
}

impl Resolver<'_> {
    /// The modules that an export clause hands on under one name, another one in each build. Nobody follows such a name, so
    /// each of the modules can be used as a value behind it.
    fn unfollowed_modules(&self, results: &[Resolution]) -> Vec<(UseId, Module)> {
        let open = self.facts.uses.iter().filter(|(id, each)| {
            let is_clause = each.usage == Usage::Either || matches!(each.place, Place::ExportAlias(_));
            is_clause && results[id.index()] == Resolution::Ambiguous(Reason::BuildVariants)
        });
        let leads = open.filter_map(|(id, each)| match (each.place, each.lexical) {
            (Place::ExportAlias(export), _) => match &self.facts.exports[export].target {
                ExportTarget::Namespace { from } => Some((id, (self.rules.export_target)(self, from))),
                _ => None,
            },
            (_, Lexical::Import(import)) => Some((id, (self.rules.import_target)(self, import))),
            _ => None,
        });
        let modules = leads.flat_map(|(id, lead)| lead.each().map(|target| (id, target)).collect::<Vec<_>>());
        let files = modules.filter_map(|(id, target)| match target {
            ImportTarget::File(file) => Some((id, Module::File(file))),
            _ => None,
        });
        files.collect()
    }
}

fn handed_on(facts: &FileFacts, results: &[Resolution]) -> Vec<(UseId, Module)> {
    let modules = facts.uses.iter().filter_map(|(id, each)| match (results[id.index()], each.place) {
        // An export clause passes the module on to files that follow it from there.
        _ if each.usage == Usage::Either => None,
        (Resolution::Module(module @ Module::File(_)), Place::Bare | Place::Member(_)) => Some((id, module)),
        (Resolution::External, Place::Bare) => {
            facts.rules().global_objects.contains(&facts.name(each.name)).then_some((id, Module::Globals))
        }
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

/// The first of some uses that would mean something else behind its dot if it had another name.
pub(crate) fn taken_behind_dot(
    file: FileId,
    facts: &FileFacts,
    reader: Reader,
    mut uses: impl Iterator<Item = UseId>,
    name: Name,
) -> Option<UseId> {
    let resolver = Resolver::new(file, facts, reader);
    uses.find(|id| {
        let each = &facts.uses[*id];
        let Place::Member(of) = each.place else { return false };
        let receiver = resolver.seen_from(each.scope, resolver.eval(resolver.own(of)));
        resolver.member(&receiver, name, each.usage, file).is_found()
    })
}

/// Whether the type with a path has a member of this name, its own or one that it gets from another type.
pub(crate) fn has_member(file: FileId, facts: &FileFacts, reader: Reader, ty: TypePath, name: Name) -> bool {
    let resolver = Resolver::new(file, facts, reader);
    let ty = resolver.type_key(file, ty).map(Ty::Inline);
    ty.is_some_and(|ty| resolver.member(&ty, name, Usage::Read, file).is_found())
}

pub(crate) fn resolve_imports(file: FileId, facts: &FileFacts, reader: Reader) -> ImportResults {
    let resolver = Resolver::new(file, facts, reader);
    let (mut other_targets, mut other_exports) = (Vec::new(), Vec::new());
    let targets = facts.imports.ids().map(|id| {
        let lead = (resolver.rules.import_target)(&resolver, id);
        other_targets.extend(lead.each().skip(1).map(|other| (id, other)));
        lead.target
    });
    let targets = targets.collect();
    let exports = facts.exports.iter().map(|(id, export)| match &export.target {
        ExportTarget::Local(_) | ExportTarget::Own(_) | ExportTarget::Open => None,
        ExportTarget::From { from, .. } | ExportTarget::Namespace { from } | ExportTarget::Star { from } => {
            let lead = (resolver.rules.export_target)(&resolver, from);
            other_exports.extend(lead.each().skip(1).map(|other| (id, other)));
            Some(lead.target)
        }
    });
    let exports = exports.collect();
    let passes = (resolver.rules.passes)(&resolver);
    let (sought, reached) = (resolver.sought.take().into(), resolver.reached.take().into());
    let (other_targets, other_exports) = (other_targets.into(), other_exports.into());
    let Reads { keys: reads, own, ends } = resolver.reader.into_reads();
    assert!(own.is_empty() && ends.is_empty(), "what modules give comes from here");
    ImportResults { targets, exports, other_targets, other_exports, passes, sought, reached, reads }
}

impl<'g> Resolver<'g> {
    fn new(file: FileId, facts: &'g FileFacts, reader: Reader<'g>) -> Self {
        Self {
            file,
            facts,
            rules: facts.rules(),
            unit: reader.unit(file).unwrap_or(UnitId::file(file)),
            sets: RefCell::default(),
            set_numbers: RefCell::default(),
            imports: RefCell::default(),
            reader,
            uses: RefCell::new(vec![None; facts.uses.len()]),
            terms: RefCell::default(),
            calls: RefCell::default(),
            memory: Memory::default(),
            sought: RefCell::default(),
            reached: RefCell::default(),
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
            Place::Unplaced | Place::Also(_) => Resolution::Unresolved(Reason::Unsupported),
            Place::Argument(call) => self.parameter(call, name),
            Place::Label => match each.lexical {
                Lexical::Local(decl) => Resolution::Local(decl),
                _ => Resolution::NotAReference,
            },
            // An export clause passes on everything that has the name.
            Place::Bare if each.usage == Usage::Either => (self.rules.outer)(self, self.file, name, each.usage),
            Place::Bare => self.bare(id, name),
            Place::Member(of) => {
                let receiver = self.seen_from(each.scope, self.eval(self.own(of)));
                let found = self.member(&receiver, name, each.usage, self.file);
                if each.usage == Usage::Perhaps {
                    self.perhaps(found)
                } else {
                    found
                }
            }
            Place::Key(of) | Place::KeyOrName(of) => (self.rules.key)(self, id, name, of),
            Place::Import(import) | Place::ImportAlias(import) => (self.rules.imported)(self, import, each.usage),
            Place::ExportAlias(export) | Place::ReExport(export) => (self.rules.exported)(self, export),
        }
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
        let meaning = usage.meaning(self.rules);
        if usage != Usage::Either {
            return find(meaning);
        }
        let found: Vec<_> = meaning.each().map(find).collect();
        let named = found.iter().filter(|each| matches!(each, Resolution::Target(_) | Resolution::Several(_)));
        let (symbols, rest) = self.parted(named.copied());
        self.several(symbols.into_iter(), rest.first().copied()).unwrap_or_else(|| {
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

    /// The result for a string that means `found` if it is the name. Nobody works out whether it is, but it can be no other
    /// member of the object.
    fn perhaps(&self, found: Resolution) -> Resolution {
        let only = match found {
            Resolution::Target(symbol) => symbol,
            Resolution::Local(decl) => Symbol { file: self.file, stable: self.facts.decls[decl].stable },
            Resolution::External | Resolution::Ambiguous(_) | Resolution::Unresolved(_) => return found,
            _ => return Resolution::Unresolved(Reason::SeveralMembers),
        };
        self.at_most(std::iter::once(only), Reason::Unsupported)
    }

    /// The number of a set, which is the same for equal ones.
    fn set(&self, wanted: Set) -> u32 {
        *self.set_numbers.borrow_mut().entry(hash_of(&wanted)).or_insert_with(|| {
            let mut sets = self.sets.borrow_mut();
            sets.push(wanted);
            sets.len() as u32 - 1
        })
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
        match self.facts.uses[id].lexical {
            Lexical::Local(decl) => self.declared(decl),
            Lexical::Import(import) => (self.rules.imported)(self, import, usage),
            Lexical::Unsure => Resolution::Unresolved(Reason::Unsupported),
            Lexical::Among(id) => self.among(id, usage),
            Lexical::Free => (self.rules.free)(self, id, name, usage),
        }
    }

    fn bound(&self, binder: Binder, usage: Usage) -> Resolution {
        match binder {
            Binder::Decl(decl) => self.declared(decl),
            Binder::Import(import) => (self.rules.imported)(self, import, usage),
        }
    }

    /// What a name means that is one of several bindings: whatever one of them means.
    fn among(&self, id: AmongId, usage: Usage) -> Resolution {
        let Among { each, is_open } = &self.facts.among[id];
        let unknown = Resolution::Ambiguous(Reason::SeveralMembers);
        let results = each.iter().map(|binder| match self.bound(*binder, usage) {
            // A set names the declarations of this file as other files do.
            Resolution::Local(decl) => {
                Resolution::Target(Symbol { file: self.file, stable: self.facts.decls[decl].stable })
            }
            // It has no room for a module yet.
            Resolution::Module(_) => unknown,
            other => other,
        });
        self.whichever(results.chain(is_open.then_some(unknown))).unwrap_or(unknown)
    }

    /// The result for a token that can mean each of these, or nothing without any. Whatever is not known counts more than
    /// something outside the project.
    fn whichever(&self, results: impl Iterator<Item = Resolution>) -> Option<Resolution> {
        let (symbols, others) = self.parted(results);
        let rest = others.iter().find(|other| **other != Resolution::External).or(others.first()).copied();
        self.several(symbols.into_iter(), rest).or(rest)
    }

    /// The declarations of several results, and whatever else they say.
    fn parted(&self, results: impl Iterator<Item = Resolution>) -> (Vec<Symbol>, Vec<Resolution>) {
        let (mut symbols, mut others) = (Vec::new(), Vec::new());
        for result in results {
            match result {
                Resolution::Target(symbol) => symbols.push(symbol),
                Resolution::Several(set) => {
                    let set = &self.sets.borrow()[set as usize];
                    symbols.extend_from_slice(&set.symbols);
                    others.extend(set.rest);
                }
                other => others.push(other),
            }
        }
        (symbols, others)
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
                Opening::ReceiverOfArgument { call, argument } => self.receiver_of_argument(call, argument)?,
                Opening::Unsaid => Ty::Unknown,
            };
            let found = self.member(&ty, name, each.usage, self.file);
            (found != Resolution::Unresolved(Reason::NoSuchMember)).then_some(found)
        })
    }

    /// The member of a receiver, as code in the file `from` writes it.
    fn member(&self, receiver: &Ty<'g>, name: Name, usage: Usage, from: FileId) -> Resolution {
        (self.rules.member)(self, receiver, name, usage, from)
    }

    /// The owners of members that stand outside the body of their type, possibly in another file.
    fn owners(&self) -> Box<[(DeclId, Symbol)]> {
        let owned = self.facts.decls.iter().filter_map(|(id, decl)| {
            let receiver = self.facts.signatures[decl.signature?].receiver?;
            let Term::Name(owner) = self.facts.terms[receiver] else { return None };
            Some((id, self.first_target(self.resolve(owner))?))
        });
        owned.collect()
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
