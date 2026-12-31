//! Gives every identifier of one file its one result.
//!
//! The input is the file's own facts and a [`Reader`]; the output is the results and the keys that were read. Nothing
//! else goes in or out, so two runs over equal input give equal results, and an update may keep a result whose reads
//! did not change.

mod calls;
mod collections;
pub(crate) mod csharp;
mod csharp_members;
mod csharp_platform;
pub(crate) mod csharp_slots;
pub(crate) mod ecma;
pub(crate) mod ecma_modules;
mod ecma_platform;
mod eval;
pub(crate) mod go;
mod go_builtins;
mod go_imports;
pub(crate) mod inheritance;
mod jvm;
pub(crate) mod jvm_kotlin;
pub(crate) mod jvm_members;
mod jvm_platform;
pub(crate) mod jvm_slots;
mod overloads;
pub(crate) mod python;
pub(crate) mod python_members;
pub(crate) mod python_modules;
pub(crate) mod python_names;
pub(crate) mod rust;
mod ty;

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;

use super::answers::is_type;
use super::arena::Id;
use super::facts::{
    bound_around, Among, AmongId, Base, BaseKind, Binder, Decl, DeclId, DeclKind, ExportId, ExportTarget, FileFacts,
    Flags, ImportId, ImportKind, Lexical, Meaning, NameShape, Opening, Place, ScopeId, ScopeKind, Standing, Term,
    TermId, TypePath, Typing, Usage, Use, UseId, GLOBAL_PATH,
};
use super::name::{hash_of, HashedMap, Name};
use super::rules::{At, Memory, Reach, Relation, Rules, Sharing};
use super::tables::{FileId, Found, KeyHash, Passes, PathKey, Reader, Reads, Symbol, ThingKey, UnitId, Written};
use super::work::{count, Work};
#[cfg(test)]
pub(crate) use calls::fit;
#[cfg(test)]
pub(crate) use eval::MAX_GIVERS;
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

    /// Whether nothing has the name, although all that could have it is known.
    fn is_missing(self) -> bool {
        matches!(self, Self::Unresolved(Reason::NoSuchMember | Reason::UnknownName))
    }
}

impl From<Target> for Resolution {
    fn from(target: Target) -> Self {
        match target {
            Target::Declaration(symbol) => Self::Target(symbol),
            Target::File(file) => Self::Module(Module::File(file)),
        }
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
    Directory(PathKey),
    Outside,
    Missing,
}

/// One of several things that a token stands for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Target {
    Declaration(Symbol),
    /// A module as a whole.
    File(FileId),
}

/// All that one token stands for.
#[derive(Clone, Debug, PartialEq, Hash)]
pub(crate) struct Set {
    /// The first is the one that a reader is shown.
    pub targets: Box<[Target]>,
    /// What the token means in a build that has none of them: something outside the project, or what nobody knows.
    pub rest: Option<Resolution>,
    /// Whether they are the parts of one thing.
    pub is_one: bool,
}

/// How two declarations stand to each other that have one key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tie {
    /// They are one thing.
    Part,
    /// One takes the place of the other, so that whoever uses the name means either.
    Variant,
    /// They never meet, and nobody means both.
    Apart,
    /// Nobody knows which of them is meant.
    Rival,
}

impl Tie {
    /// The key only finds them. What they are is said by their files and by themselves.
    pub(crate) fn of(rules: &Rules, reader: &Reader, one: (FileId, Flags), other: (FileId, Flags)) -> Self {
        let both_say = |flag| one.1.has(flag) && other.1.has(flag);
        match (rules.relation)(reader, one.0, other.0) {
            Relation::Together if both_say(Flags::PART) => Self::Part,
            Relation::Together if both_say(Flags::VARIANT) => Self::Variant,
            Relation::Paired => Self::Variant,
            Relation::Separate => Self::Apart,
            Relation::Together | Relation::Unknown => Self::Rival,
        }
    }
}

#[derive(Debug)]
pub(crate) struct FileResults {
    /// Behind each [`Resolution::Several`] and [`Resolution::OneOf`].
    pub sets: Box<[Set]>,
    uses: Resolutions,
    /// The import of each name that only the imported package gives away: a Go package without an alias, or what a dot
    /// import brings along. Of every other one the facts know it ([`Lexical::Import`]). Sorted by use.
    pub imports: Box<[(UseId, ImportId)]>,
    /// The owner of each member that is declared outside the body of its type, such as a Go method, and behind each type its
    /// parts in other places. Sorted by declaration.
    pub owners: Box<[(DeclId, Symbol)]>,
    /// The calls whose function does not take the arguments, as after a changed signature. Nothing runs there. Sorted.
    pub unfit: Box<[UseId]>,
    /// ECMAScript modules that the file uses as values and not only for one of their names: `const all = module`. The
    /// global object is one as well.
    pub handed_on: Box<[(UseId, Module)]>,
    pub reads: Reads,
}

/// What each use of a file stands for. Most of them share few targets, so a use takes four bytes and not 24.
#[derive(Debug)]
struct Resolutions {
    /// The number of a declaration that only this file can name, or a place in `others`. The lowest bit says which.
    uses: Box<[u32]>,
    /// Anything else, each once.
    others: Box<[Resolution]>,
}

impl FromIterator<Resolution> for Resolutions {
    fn from_iter<I: IntoIterator<Item = Resolution>>(uses: I) -> Self {
        let (mut places, mut others) = (HashedMap::default(), Vec::new());
        let mut place = |other: Resolution| {
            *places.entry(other).or_insert_with(|| {
                others.push(other);
                others.len() as u32 - 1
            })
        };
        let uses = uses.into_iter().map(|each| match each {
            Resolution::Local(decl) => (decl.index() as u32) << 1 | 1,
            other => place(other) << 1,
        });
        Self { uses: uses.collect(), others: others.into() }
    }
}

impl FileResults {
    pub(crate) fn of(&self, id: UseId) -> Resolution {
        let each = self.uses.uses[id.index()];
        let place = (each >> 1) as usize;
        if each & 1 == 1 {
            Resolution::Local(Id::new(place))
        } else {
            self.uses.others[place]
        }
    }

    /// The declarations that a token stands for if they are several.
    pub(crate) fn set(&self, id: UseId) -> Option<&Set> {
        match self.of(id) {
            Resolution::Several(set) => Some(&self.sets[set as usize]),
            _ => None,
        }
    }

    /// What nobody knows about a token.
    fn undecided(&self, id: UseId) -> Resolution {
        self.set(id).map_or(Some(self.of(id)), |set| set.rest).unwrap_or(Resolution::NotAReference)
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

    /// The modules that a token stands for, another one in each build. The first is the one that a reader is shown.
    pub(crate) fn modules(&self, id: UseId) -> impl Iterator<Item = Module> + '_ {
        let one = if let Resolution::Module(module) = self.of(id) { Some(module) } else { None };
        let targets = self.set(id).into_iter().flat_map(|set| set.targets.iter());
        one.into_iter().chain(targets.filter_map(|target| match target {
            Target::File(file) => Some(Module::File(*file)),
            Target::Declaration(_) => None,
        }))
    }
}

/// Where the imports of a file lead. A module index needs only this, and it takes a fraction of the work.
#[derive(Debug)]
pub(crate) struct ImportResults {
    /// By import.
    pub targets: Box<[ImportTarget]>,
    /// By export, for those that name another module.
    pub exports: Box<[Option<ImportTarget>]>,
    /// Imports of a path prefix that also depend on that file.
    pub dependency_prefixes: Box<[ImportId]>,
    /// Where other builds lead an import, or an export that names another module. Few packages do that.
    pub other_targets: Box<[(ImportId, ImportTarget)]>,
    pub other_exports: Box<[(ExportId, ImportTarget)]>,
    /// The modules that imports bind which take a name: `from package import module`.
    pub holds: Box<[(ImportId, FileId)]>,
    /// What others can take from here although it comes from elsewhere.
    pub passes: Passes,
    /// The paths that stand for no listed file, or for one behind better places, each with a suffix of its ends. A file
    /// there can be one that nobody lists. The number says how many of the files that both stand for were looked for in
    /// vain.
    pub sought: Box<[(Box<str>, Box<str>, usize)]>,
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
    /// A path component that depends on its target like an ordinary import.
    pub is_dependency_prefix: bool,
}

impl<T: Copy> Lead<T> {
    /// A place that every build gets to.
    pub(crate) fn only(target: T) -> Self {
        Self { target, others: None, is_dependency_prefix: false }
    }

    fn each(&self) -> impl Iterator<Item = T> + '_ {
        std::iter::once(self.target).chain(self.others.iter().flat_map(|others| others.iter().copied()))
    }

    fn map<U>(&self, change: impl Fn(T) -> U) -> Lead<U> {
        let others = self.others.as_ref().map(|others| others.iter().map(|other| change(*other)).collect());
        Lead { target: change(self.target), others, is_dependency_prefix: self.is_dependency_prefix }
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
    terms: RefCell<HashedMap<(FileId, bool, TermId), Option<Ty<'g>>>>,
    /// What each call with labels or function literals can mean.
    calls: RefCell<HashedMap<TermId, Rc<calls::Matches<'g>>>>,
    memory: Memory,
    sets: RefCell<Vec<Set>>,
    /// The number of each set by its hash.
    set_numbers: RefCell<HashedMap<u64, u32>>,
    imports: RefCell<Vec<(UseId, ImportId)>>,
    /// See [`ImportResults::sought`].
    sought: RefCell<Vec<(Box<str>, Box<str>, usize)>>,
    /// See [`ImportResults::reached`].
    reached: RefCell<Vec<FileId>>,
    /// What the file itself writes about where its types get further members from.
    own_bases: OnceCell<HashedMap<ThingKey, Vec<&'g Base>>>,
    depth: Cell<u32>,
    /// See [`FileResults::unfit`].
    unfit: RefCell<Vec<UseId>>,
}

/// How far a chain of types and aliases is followed. Ordinary code needs a handful of steps.
const MAX_STEPS: u32 = 64;
/// How many other parts of a type its members belong to as well. Generated code can have thousands.
const MAX_PARTS: usize = 64;

/// How many blocks that add to something of one name are looked at, before nobody knows what a type of the name has.
/// Every file that misses a member of such a type looks at all of them.
const MAX_BLOCKS: usize = 32;

/// A type or a block, and the file that it stands in, where another file can have the key for a type of its own.
type Part = (ThingKey, Option<FileId>);

/// What adds to a type from outside of its body.
#[derive(Default)]
struct Blocks {
    each: Vec<Part>,
    /// Those that add to a type of its name, and nobody knows whether to this one.
    unknown: Vec<Part>,
}

pub(crate) fn resolve_file(file: FileId, facts: &FileFacts, reader: Reader) -> FileResults {
    count(Work::FilesResolved, 1);
    let resolver = Resolver::new(file, facts, reader);
    let uses = facts.uses.ids().map(|id| resolver.resolve(id)).collect();
    let owners = resolver.owners();
    let Resolver { sets, imports, reader, .. } = resolver;
    let mut imports = imports.into_inner();
    imports.sort_unstable_by_key(|(id, _)| id.index());
    imports.dedup();
    let (sets, imports) = (sets.into_inner().into(), imports.into());
    let reads = reader.into_reads();
    let mut unfit = resolver.unfit.take();
    unfit.sort_unstable_by_key(|id| id.index());
    let unfit = unfit.into();
    let mut found = FileResults { sets, uses, imports, owners, unfit, handed_on: Box::default(), reads };
    found.handed_on = handed_on(facts, &found).into();
    found
}

pub(crate) struct FieldCallability {
    pub callable: bool,
    pub reads: Reads,
}

pub(crate) fn resolve_field_callability(
    file: FileId,
    facts: &FileFacts,
    reader: Reader,
    id: DeclId,
) -> FieldCallability {
    let resolver = Resolver::new(file, facts, reader);
    let callable = resolver.field_is_callable(id);
    FieldCallability { callable, reads: resolver.reader.into_reads() }
}

/// The uses by which code has a module or the global object itself, and not only one of its names.
fn handed_on(facts: &FileFacts, results: &FileResults) -> Vec<(UseId, Module)> {
    let mut found = Vec::new();
    for (id, each) in facts.uses.iter() {
        let is_value = match each.place {
            // An export clause passes the module on to files that follow it from there.
            Place::Bare | Place::Member(_) => each.usage != Usage::Either,
            Place::Address(Some(import)) => facts.imports[import].kind == ImportKind::Dynamic,
            _ => false,
        };
        if !is_value {
            continue;
        }
        found.extend(results.modules(id).filter(|module| matches!(module, Module::File(_))).map(|module| (id, module)));
        let is_outside = each.place == Place::Bare && results.of(id) == Resolution::External;
        if is_outside && facts.rules().global_objects.is_some_and(|names| names.contains(&facts.name(each.name))) {
            found.push((id, Module::Globals));
        }
    }
    if !found.is_empty() {
        let (opened, loads) = opened(facts, results);
        found.retain(|(id, _)| match facts.uses[*id].place {
            Place::Address(load) => load.is_some_and(|load| loads.contains(&load)),
            _ => !opened.contains(id),
        });
    }
    found
}

/// The uses of values from which code takes names and nothing else, as in `value.name` and `const { name } = value`, and
/// the imports that load a module of which it takes more.
fn opened(facts: &FileFacts, results: &FileResults) -> (HashSet<UseId>, HashSet<ImportId>) {
    let (mut opened, mut others) = (HashSet::new(), HashSet::new());
    for (id, each) in facts.uses.iter() {
        let Place::Member(of) = each.place else { continue };
        let of = if let Term::Dispatch(owner, _) = facts.terms[of] { owner } else { of };
        // The `default` of a module that has no such export can be the module itself.
        let is_whole = facts.text(each.name) == "default" && results.of(id).is_missing();
        if is_whole { &mut others } else { &mut opened }.insert(of);
    }
    // `const { name, [key]: other } = value` also takes a name that nobody knows.
    let indexed = |term: &Term| if let Term::Element { of, .. } = term { Some(*of) } else { None };
    others.extend(facts.terms.iter().filter_map(|(_, term)| indexed(term)));
    opened.retain(|of| !others.contains(of));
    let name = |of: &TermId| if let Term::Name(id) = facts.terms[*of] { Some(id) } else { None };
    let names: HashSet<_> = opened.iter().filter_map(name).collect();
    let load = |term: &Term| if let Term::Loaded(import) = term { Some(*import) } else { None };
    let loaded = |of: TermId| match facts.terms[of] {
        Term::Await(of) => load(&facts.terms[of]).filter(|import| !facts.imports[*import].by_require()),
        term => load(&term).filter(|import| facts.imports[*import].by_require()),
    };
    // A variable has to be opened as well, wherever it stands.
    let held = |decl: DeclId| if let Typing::Value(of) = facts.decls[decl].typing { loaded(of) } else { None };
    let own = facts.decls.iter().filter(|(_, decl)| !decl.flags.has(Flags::EXPORTED));
    let mut known: HashSet<_> = opened.iter().filter_map(|of| loaded(*of)).collect();
    known.extend(own.filter_map(|(id, _)| held(id)));
    for (_, each) in facts.uses.iter().filter(|(id, _)| !names.contains(id)) {
        if let Lexical::Local(decl) = each.lexical {
            held(decl).map(|import| known.remove(&import));
        }
    }
    let loads = facts.terms.iter().filter_map(|(_, term)| load(term));
    (names, loads.filter(|import| !known.contains(import)).collect())
}

/// The first of some uses that means something else as soon as some declarations have another name, which only `then` knows.
pub(crate) fn changed(
    file: FileId,
    facts: &FileFacts,
    (now, then): (Reader, Reader),
    mut uses: impl Iterator<Item = UseId>,
) -> Option<UseId> {
    let (now, then) = (Resolver::new(file, facts, now), Resolver::new(file, facts, then));
    // The number of a set means nothing to another resolver.
    let meant = |resolver: &Resolver, found| match found {
        Resolution::OneOf(set) => (Vec::new(), Vec::new(), Some(resolver.sets.borrow()[set as usize].clone())),
        found => {
            let (targets, others) = resolver.parted(std::iter::once(found));
            (targets, others, None)
        }
    };
    // Where a bare name can be a member, the lookup of each name says all that there is to know about it.
    let is_whole = facts.rules().reaches(At::Bare, Reach::Member);
    uses.find(|id| {
        if !is_whole && !matches!(facts.uses[*id].place, Place::Member(_)) {
            return false;
        }
        let found = then.resolve(*id);
        // What a module exports is no member, so nothing finds it here.
        let is_known = is_whole || found.is_found() || matches!(found, Resolution::Ambiguous(_));
        // A value that nobody follows can be of a type that gets both, unless the family has compared the types.
        let is_unseen = facts.rules().related.is_none() && matches!(found, Resolution::Unresolved(_));
        is_unseen && !found.is_missing() || is_known && meant(&now, now.resolve(*id)) != meant(&then, found)
    })
}

/// The declarations that the open uses of a file most likely mean. A base from a package, or a word that no rule knows,
/// could have the name as well. It ends no search here: what stands further out counts.
pub(crate) fn likely(file: FileId, facts: &FileFacts, mut reader: Reader, results: &FileResults) -> Likely {
    reader.is_trusting = true;
    let resolver = Resolver::new(file, facts, reader);
    let one = |id: UseId| {
        resolver.forget();
        let found = match resolver.resolve(id) {
            Resolution::OneOf(set) => match resolver.sets.borrow()[set as usize].targets[..] {
                [only] => only.into(),
                // Only the rules of the language can say which of several is likely.
                _ => return None,
            },
            found => found,
        };
        match found {
            Resolution::Local(_) => Some(found),
            _ => resolver.first_target(found).map(Resolution::Target),
        }
    };
    let open = facts.uses.ids().filter(|id| results.open(*id).is_some());
    open.filter_map(|id| Some((id, one(id)?))).collect()
}

/// See [`likely`]. A use without a likely declaration is not in here.
pub(crate) type Likely = HashedMap<UseId, Resolution>;

/// Whether only a flag of the build can tell that a use means what a reader is shown for it.
pub(crate) fn is_undecided(file: FileId, facts: &FileFacts, reader: Reader, results: &FileResults, id: UseId) -> bool {
    let Some(is_decided) = facts.rules().is_decided else { return false };
    let resolver = Resolver::new(file, facts, reader);
    let shown = if let Some(set) = results.set(id) {
        set.targets.first().map(|first| (*first, set.is_one))
    } else {
        let (only, _) = resolver.parted(std::iter::once(resolver.as_shared(results.of(id))));
        only.first().map(|only| (*only, true))
    };
    shown.is_some_and(|(shown, is_only)| !is_decided(&resolver, id, shown, is_only))
}

/// Whether the type with a path has a member of this name, its own or one that it gets from another type.
pub(crate) fn has_member(file: FileId, facts: &FileFacts, reader: Reader, ty: TypePath, name: Name) -> bool {
    let resolver = Resolver::new(file, facts, reader);
    let ty = resolver.type_at(file, ty);
    ty.is_some_and(|ty| resolver.member(&ty, name, Usage::Read, file).is_found())
}

pub(crate) fn resolve_imports(file: FileId, facts: &FileFacts, reader: Reader) -> ImportResults {
    let resolver = Resolver::new(file, facts, reader);
    let (mut other_targets, mut other_exports) = (Vec::new(), Vec::new());
    let mut dependency_prefixes = Vec::new();
    let targets = facts.imports.iter().map(|(id, import)| {
        let lead = (resolver.rules.import_target)(&resolver, Some(id), &import.from);
        if lead.is_dependency_prefix {
            dependency_prefixes.push(id);
        }
        other_targets.extend(lead.each().skip(1).map(|other| (id, other)));
        lead.target
    });
    let targets = targets.collect();
    let exports = facts.exports.iter().map(|(id, export)| match &export.target {
        ExportTarget::Local(_) | ExportTarget::Own(_) | ExportTarget::Open => None,
        ExportTarget::From { from, .. } | ExportTarget::Namespace { from } | ExportTarget::Star { from } => {
            let lead = (resolver.rules.import_target)(&resolver, None, from);
            other_exports.extend(lead.each().skip(1).map(|other| (id, other)));
            Some(lead.target)
        }
    });
    let exports = exports.collect();
    let passes = (resolver.rules.passes)(&resolver);
    let mut holds = Vec::new();
    if let Some(rule) = resolver.rules.holds {
        for (id, _) in facts.imports.iter().filter(|(_, import)| matches!(import.kind, ImportKind::Named(_))) {
            holds.extend(rule(&resolver, id).into_iter().map(|module| (id, module)));
        }
    }
    let holds = holds.into();
    let (sought, reached) = (resolver.sought.take().into(), resolver.reached.take().into());
    let (other_targets, other_exports) = (other_targets.into(), other_exports.into());
    let Reads { keys: reads, own, ends } = resolver.reader.into_reads();
    assert!(own.is_empty() && ends.is_empty(), "what modules give comes from here");
    let dependency_prefixes = dependency_prefixes.into();
    ImportResults { targets, exports, dependency_prefixes, other_targets, other_exports, holds, passes, sought, reached, reads }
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
            uses: RefCell::default(),
            terms: RefCell::default(),
            calls: RefCell::default(),
            unfit: RefCell::default(),
            memory: Memory::default(),
            sought: RefCell::default(),
            reached: RefCell::default(),
            own_bases: OnceCell::new(),
            depth: Cell::new(0),
        }
    }

    /// Starts again for another name. The type of `it` in `Read(text, out var it)` follows from the method that runs, which
    /// follows from the types of the arguments. What comes out in the middle of such a circle only holds for the name that
    /// somebody has asked about.
    fn forget(&self) {
        self.uses.borrow_mut().fill(None);
        self.terms.borrow_mut().clear();
        self.calls.borrow_mut().clear();
    }

    fn resolve(&self, id: UseId) -> Resolution {
        if let Some(Some(known)) = self.uses.borrow().get(id.index()) {
            return *known;
        }
        // Whoever comes back here while the answer is being worked out must not run in a circle.
        self.uses.borrow_mut().resize(self.facts.uses.len(), None);
        self.uses.borrow_mut()[id.index()] = Some(Resolution::Unresolved(Reason::TooFar));
        let found = self.look_up(id);
        let resolution = self.in_one_build(id, found);
        self.uses.borrow_mut()[id.index()] = Some(resolution);
        resolution
    }

    /// What a use means of several things of which each build has others: only what stands in one build with it.
    fn in_one_build(&self, id: UseId, found: Resolution) -> Resolution {
        let (Some(in_build), Resolution::Several(set)) = (self.rules.in_build, found) else { return found };
        let Set { targets, rest, is_one } = self.sets.borrow()[set as usize].clone();
        let kept = in_build(self, id, &targets);
        if kept.len() == targets.len() {
            return found;
        }
        self.joined(kept.into_iter(), rest, is_one).unwrap_or(Resolution::Ambiguous(Reason::BuildVariants))
    }

    /// What a use is called, or will be once somebody has given what it means another name.
    fn name_of(&self, id: UseId) -> Name {
        match self.reader.renamed {
            Some(renamed) if renamed.sites.contains(&(self.file, id)) => renamed.new,
            _ => self.facts.name(self.facts.uses[id].name),
        }
    }

    fn look_up(&self, id: UseId) -> Resolution {
        let (each, name) = (&self.facts.uses[id], self.name_of(id));
        match each.place {
            Place::Declaration(decl) => self.declared(decl),
            Place::Excluded(_) => Resolution::NotAReference,
            Place::Unplaced if self.reader.is_trusting => self.beyond(id, name),
            Place::Hint(None) if self.reader.is_trusting => self.bare(id, name),
            Place::Hint(Some(of)) if self.reader.is_trusting => self.behind_dot(each, of, name),
            Place::Unplaced | Place::Hint(_) => Resolution::Unresolved(Reason::Unsupported),
            Place::Also(of) => self.added_to(id, of, name),
            Place::Argument(call) => self.picked(id, self.parameter(call, name)),
            Place::Label => match each.lexical {
                Lexical::Local(decl) => Resolution::Local(decl),
                _ => Resolution::NotAReference,
            },
            // An export clause passes on everything that has the name, unless only a part of the file sees it.
            Place::Bare if each.usage == Usage::Either && !self.is_hidden(each.lexical) => {
                (self.rules.outer)(self, self.file, name, each.usage)
            }
            // The list is read when the file has run, wherever it stands.
            Place::Bare if each.usage == Usage::Listed && !matches!(each.lexical, Lexical::Local(_)) => {
                (self.rules.outer)(self, self.file, name, each.usage)
            }
            Place::Bare if each.usage == Usage::Perhaps => self.perhaps(self.bare(id, name)),
            Place::Bare => self.bare(id, name),
            Place::Member(of) => self.picked(id, self.behind_dot(each, of, name)),
            Place::Key(of) | Place::KeyOrName(of) => (self.rules.key)(self, id, name, of),
            Place::Import(import) | Place::ImportAlias(import) => self.bound(Binder::Import(import), each.usage),
            Place::ExportAlias(export) | Place::ReExport(export) => {
                self.rules.exported.map_or(Resolution::Unresolved(Reason::Unsupported), |rule| rule(self, export))
            }
            Place::Address(import) => {
                let lead = (self.rules.import_target)(self, import, self.facts.text(each.name));
                self.each_build(lead.each().map(|target| match target {
                    ImportTarget::File(file) => Resolution::Module(Module::File(file)),
                    ImportTarget::Directory(path) => Resolution::Module(Module::Directory(path)),
                    ImportTarget::Outside => Resolution::External,
                    ImportTarget::Missing => Resolution::Unresolved(Reason::MissingModule),
                }))
            }
        }
    }

    /// Whether the scopes of the file lead to a declaration that other files cannot see.
    fn is_hidden(&self, lexical: Lexical) -> bool {
        matches!(lexical, Lexical::Local(decl) if self.facts.decls[decl].flags.has(Flags::LOCAL))
    }

    /// What a use behind a dot means if it has this name.
    fn behind_dot(&self, each: &Use, of: TermId, name: Name) -> Resolution {
        let receiver = self.seen_from(each.scope, self.eval(self.own(of)));
        let found = (self.rules.member)(self, &receiver, name, each.usage, (self.file, Some(each.scope)));
        if each.usage == Usage::Perhaps {
            self.perhaps(found)
        } else {
            found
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

    /// What the name of a declaration in a block stands for besides: whatever has the name in what the block adds to, under
    /// the first meaning of the declaration that finds something. Without that the declaration is all there is.
    fn added_to(&self, id: UseId, of: TermId, name: Name) -> Resolution {
        let Some(decl) = self.facts.declared_with(id) else { return Resolution::Unresolved(Reason::Unsupported) };
        // What a new namespace or type holds is new as well.
        let holder = if let Term::Cast(of) = self.facts.terms[of] { of } else { of };
        if matches!(self.facts.terms[holder], Term::Name(around) if self.resolve(around) == Resolution::NotAReference) {
            return Resolution::NotAReference;
        }
        let holder = self.eval(self.own(of));
        let found = self.facts.decls[decl].meaning.each().map(|meaning| {
            let usage = match meaning {
                Meaning::TYPE => Usage::Type,
                Meaning::NAMESPACE => Usage::Qualifier,
                _ => Usage::Read,
            };
            self.member(&holder, name, usage, self.file)
        });
        let found: Vec<_> = found.filter(|found| !found.is_missing()).collect();
        // What a module does not declare as a value can be one of the platform, although it is a type of the module.
        let known = found.iter().find(|found| found.is_found()).or(found.first());
        known.copied().unwrap_or(Resolution::NotAReference)
    }

    /// A declaration that a lookup found. One inside a function keeps its local identity.
    fn found(&self, found: &Found) -> Resolution {
        let is_own = found.symbol.file == self.file && found.flags.has(Flags::LOCAL);
        let own = is_own.then(|| self.facts.decl_with_stable(found.symbol.stable)).flatten();
        own.map_or(Resolution::Target(found.symbol), Resolution::Local)
    }

    /// What a name stands for of which these are all the declarations under its key. Nothing without any.
    fn thing(&self, found: &[Found], reason: Reason) -> Option<Resolution> {
        let (first, others) = found.split_first()?;
        if others.is_empty() {
            return Some(self.found(first));
        }
        let side = |each: &Found| (each.symbol.file, each.flags);
        let tie = |other| Tie::of(self.rules, &self.reader, side(first), side(other));
        let symbols = found.iter().map(|each| each.symbol);
        let is_one = others.iter().all(|other| tie(other) == Tie::Part);
        if is_one || others.iter().all(|other| matches!(tie(other), Tie::Part | Tie::Variant)) {
            return self.joined(symbols.map(Target::Declaration), None, is_one);
        }
        Some(self.at_most(symbols, reason))
    }

    /// Whether what a file has under the key of a type certainly belongs to it.
    fn is_part_of(&self, owner: Option<FileId>, file: FileId) -> bool {
        let is_together = |owner| (self.rules.relation)(&self.reader, owner, file) == Relation::Together;
        owner.is_none_or(|owner| owner == file || is_together(owner))
    }

    /// The blocks that add to a type, or nothing if they are too many. What a block writes is read in its own file,
    /// whoever asks.
    fn blocks_of(&self, ty: &Ty<'g>) -> Option<Blocks> {
        let mut blocks = Blocks::default();
        let Some((key, Some(symbol))) = ty.thing() else { return Some(blocks) };
        let Some(item) = self.item_of(symbol) else { return Some(blocks) };
        for (at, (block, written)) in self.reader.adding(item.name).enumerate() {
            if at == MAX_BLOCKS {
                return None;
            }
            let part = (block, Some(written.file()));
            let added = self.eval_value(written);
            let versions = if let Ty::PerBuild(types) = &added { &types[..] } else { std::slice::from_ref(&added) };
            let mut same = versions.iter().filter_map(Ty::thing).filter(|(other, _)| other.of_name() == key.of_name());
            match same.next() {
                Some((_, Some(other))) if self.is_part_of(Some(symbol.file), other.file) => blocks.each.push(part),
                Some(_) => blocks.unknown.push(part),
                None if versions.iter().any(|ty| matches!(ty, Ty::Unknown)) => blocks.unknown.push(part),
                None => {}
            }
        }
        Some(blocks)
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
        let (targets, rest) = self.parted(named.copied());
        self.several(targets.into_iter(), rest.first().copied()).unwrap_or_else(|| {
            let is_open = |each: &&Resolution| **each != Resolution::External;
            *found.iter().find(is_open).unwrap_or(&Resolution::External)
        })
    }

    /// All that several results lead to, and whatever else they say.
    fn parted(&self, results: impl Iterator<Item = Resolution>) -> (Vec<Target>, Vec<Resolution>) {
        let (mut targets, mut others) = (Vec::new(), Vec::new());
        for result in results {
            match result {
                Resolution::Target(symbol) => targets.push(Target::Declaration(symbol)),
                Resolution::Module(Module::File(file)) => targets.push(Target::File(file)),
                Resolution::Several(set) => {
                    let set = &self.sets.borrow()[set as usize];
                    targets.extend_from_slice(&set.targets);
                    others.extend(set.rest);
                }
                other => others.push(other),
            }
        }
        (targets, others)
    }

    /// The one result for a token that stands for each of these, or nothing without any.
    fn several(&self, targets: impl Iterator<Item = Target>, rest: Option<Resolution>) -> Option<Resolution> {
        self.joined(targets, rest, false)
    }

    /// [`Self::several`] for what can also be the parts of one thing. Overloads can all lead to the one with a body.
    fn joined(
        &self,
        targets: impl Iterator<Item = Target>,
        rest: Option<Resolution>,
        is_one: bool,
    ) -> Option<Resolution> {
        let mut kept = Vec::new();
        for target in targets {
            if !kept.contains(&target) {
                kept.push(target);
            }
        }
        match kept[..] {
            [] => None,
            [only] if rest.is_none() => Some(only.into()),
            _ => Some(Resolution::Several(self.set(Set { targets: kept.into(), rest, is_one }))),
        }
    }

    /// The result for a token that means one of these declarations or nothing in the project.
    fn at_most(&self, symbols: impl Iterator<Item = Symbol>, reason: Reason) -> Resolution {
        let rest = Some(Resolution::Ambiguous(reason));
        Resolution::OneOf(self.set(Set { targets: symbols.map(Target::Declaration).collect(), rest, is_one: false }))
    }

    /// The result for what means `found` if it is a use of the name. Nobody works out whether it is, but it can be nothing
    /// else of that name.
    fn perhaps(&self, found: Resolution) -> Resolution {
        if self.reader.is_trusting {
            return found;
        }
        let only = match found {
            Resolution::Target(symbol) => Target::Declaration(symbol),
            Resolution::Local(decl) => {
                Target::Declaration(Symbol { file: self.file, stable: self.facts.decls[decl].stable })
            }
            Resolution::Module(Module::File(file)) => Target::File(file),
            Resolution::External | Resolution::Ambiguous(_) | Resolution::Unresolved(_) => return found,
            _ => return Resolution::Unresolved(Reason::SeveralMembers),
        };
        let rest = Some(Resolution::Ambiguous(Reason::Unsupported));
        Resolution::OneOf(self.set(Set { targets: [only].into(), rest, is_one: false }))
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
        let (targets, _) = self.parted(std::iter::once(resolution));
        targets.into_iter().find_map(|target| match target {
            Target::Declaration(symbol) => Some(symbol),
            Target::File(_) => None,
        })
    }

    fn bare(&self, id: UseId, name: Name) -> Resolution {
        let usage = self.facts.uses[id].usage;
        let (found, is_hidden) = self.opened(self.own(TermId::new(0)), id);
        let found = found.unwrap_or_else(|| match self.facts.uses[id].lexical {
            Lexical::Local(decl) => self.declared(decl),
            Lexical::Import(import) => self.bound(Binder::Import(import), usage),
            Lexical::Unsure if self.reader.is_trusting => self.beyond(id, name),
            Lexical::Unsure => Resolution::Unresolved(Reason::Unsupported),
            Lexical::Among(among) => self.among(id, among, name, usage),
            Lexical::Free => (self.rules.free)(self, id, name, usage),
        });
        let found = self.picked(id, found);
        // What the head of a type declares counts before anything that the type could have from outside.
        let is_of_head = |decl: DeclId| self.facts.scopes[self.facts.decls[decl].scope].kind == ScopeKind::Head;
        let is_proven = || matches!(found, Resolution::Local(decl) if is_of_head(decl)) || self.is_confirmed(id, found);
        if is_hidden && !is_proven() {
            self.unless_hidden(found)
        } else {
            found
        }
    }

    /// What a name means if no word is one more declaration of it that nobody knows here.
    fn beyond(&self, id: UseId, name: Name) -> Resolution {
        let free = || (self.rules.free)(self, id, name, self.facts.uses[id].usage);
        bound_around(self.facts, id).map_or_else(free, |decl| self.declared(decl))
    }

    /// What a use means out of several declarations of its name, if the code around it says so.
    fn picked(&self, id: UseId, found: Resolution) -> Resolution {
        self.rules.picks.map_or(found, |picks| picks(self, id, found))
    }

    /// The name behind the dot that follows a name.
    fn behind(&self, id: UseId) -> Option<&'g Use> {
        let is_of_name = |each: &&Use| {
            let Place::Member(of) = each.place else { return false };
            let of = if let Term::Applied { base, .. } = self.facts.terms[of] { base } else { of };
            self.facts.terms[of] == Term::Name(id)
        };
        // Only the type arguments stand between the two.
        const NEAR: usize = 16;
        self.facts.uses.as_slice().iter().skip(id.index() + 1).take(NEAR).find(is_of_name)
    }

    /// Whether the member that code asks of a name is one that the type `found` has. Only by chance something else has both
    /// names. That goes for no value: an exception has a `Message.Length` too.
    fn is_confirmed(&self, id: UseId, found: Resolution) -> bool {
        if self.item_behind(found).is_some_and(|item| !is_type(item.kind) && item.kind != DeclKind::Namespace) {
            return false;
        }
        let has = |each: &Use| self.member(&self.type_of(found), self.facts.name(each.name), each.usage, self.file);
        self.behind(id).is_some_and(|each| has(each).is_found())
    }

    /// The result for what means `found` unless something nearer has the name that nobody here can see.
    fn unless_hidden(&self, found: Resolution) -> Resolution {
        let (targets, _) = self.parted(std::iter::once(self.as_shared(found)));
        if targets.is_empty() || self.reader.is_trusting {
            return found;
        }
        let rest = Some(Resolution::Ambiguous(Reason::MayBeHidden));
        Resolution::OneOf(self.set(Set { targets: targets.into(), rest, is_one: false }))
    }

    /// A set names the declarations of this file as other files do.
    fn as_shared(&self, found: Resolution) -> Resolution {
        match found {
            Resolution::Local(decl) => {
                Resolution::Target(Symbol { file: self.file, stable: self.facts.decls[decl].stable })
            }
            other => other,
        }
    }

    fn bound(&self, binder: Binder, usage: Usage) -> Resolution {
        match binder {
            Binder::Decl(decl) => self.declared(decl),
            Binder::Import(import) => (self.rules.imported)(self, self.own(TermId::new(0)), import, usage),
            Binder::Stars { .. } => Resolution::Unresolved(Reason::Unsupported),
        }
    }

    /// What a name means that is one of several bindings: whatever one of them means.
    fn among(&self, at: UseId, id: AmongId, name: Name, usage: Usage) -> Resolution {
        let unknown = Resolution::Ambiguous(Reason::SeveralMembers);
        let (each, is_open) = self.each_of(at, id, name, usage);
        let results = each.into_iter().map(|found| match found {
            // It has room for a file, and not for a whole package.
            Resolution::Module(module) if !matches!(module, Module::File(_)) => unknown,
            other => other,
        });
        self.whichever(results.chain(is_open.then_some(unknown))).unwrap_or(unknown)
    }

    /// Whether it leads into the project and nowhere else.
    fn is_certain(&self, found: Resolution) -> bool {
        match found {
            Resolution::Several(set) => self.sets.borrow()[set as usize].rest.is_none(),
            Resolution::Local(_) | Resolution::Target(_) | Resolution::Module(_) => true,
            _ => false,
        }
    }

    /// What a name means by each binding in a set, and whether it can be something else as well.
    fn each_of(&self, at: UseId, id: AmongId, name: Name, usage: Usage) -> (Vec<Resolution>, bool) {
        let Among { each, is_open } = &self.facts.among[id];
        let mut found = Vec::with_capacity(each.len());
        for binder in each {
            let Binder::Stars { from, sure, to } = *binder else {
                found.push(self.bound(*binder, usage));
                continue;
            };
            let mut all = Vec::new();
            for at in (from..to).rev().map(|at| ImportId::new(at as usize)) {
                let import = &self.facts.imports[at];
                let brought = (import.kind == ImportKind::Star).then(|| (self.rules.brought)(self, at, name, usage)).flatten();
                all.extend(brought);
                // Of a module that nobody here has read, nobody knows whether it has the name.
                let is_last = import.standing == Standing::Sole && at.index() >= sure as usize;
                if is_last && brought.is_some_and(|brought| self.is_certain(brought)) {
                    found.clear();
                    break;
                }
            }
            found.extend(all.into_iter().rev());
        }
        let found = if let Some(ordered) = self.rules.ordered { ordered(self, at, each, found) } else { found };
        (found, *is_open)
    }

    /// The result for a token that can mean each of these, or nothing without any. Whatever is not known counts more than
    /// something outside the project.
    fn whichever(&self, results: impl Iterator<Item = Resolution>) -> Option<Resolution> {
        let results: Vec<_> = results.collect();
        // Only a single one can keep its local identity.
        if results.iter().all(|each| *each == results[0]) {
            return results.first().copied();
        }
        let (symbols, others) = self.parted(results.into_iter().map(|each| self.as_shared(each)));
        let rest = others.iter().find(|other| **other != Resolution::External).or(others.first()).copied();
        self.several(symbols.into_iter(), rest).or(rest)
    }

    /// What the open scopes around a name in any file say about it, before anything that the file itself binds further
    /// out. Nothing if none of them has it, together with whether one could have it from outside the project.
    fn opened(&self, at: Written<'g>, id: UseId) -> (Option<Resolution>, bool) {
        let mut is_hidden = false;
        let found = at.openings(id).find_map(|(kind, opening)| {
            let NameShape { name, usage, .. } = at.name(id);
            let name = if at.is_own() { self.name_of(id) } else { name };
            let ty = match opening {
                Opening::MembersOf(term) => self.eval(at.at(term)),
                Opening::Globs(first) if at.is_own() => return (self.rules.brought)(self, first, name, usage),
                Opening::ReceiverOfArgument { call, argument } => self.receiver_of_argument(call, argument)?,
                Opening::Unsaid | Opening::Globs(_) => Ty::Unknown,
            };
            let found = self.member(&ty, name, usage, at.file());
            let is_doubt = self.reader.is_trusting && matches!(found, Resolution::Unresolved(_));
            if is_doubt || found == Resolution::Unresolved(Reason::MayBeHidden) {
                is_hidden = true;
                return None;
            }
            let term = if let Opening::MembersOf(term) = opening { at.at(term).term() } else { Term::Unknown };
            // A namespace can have the name of a class or an enum, and sees no members. The body of an enum sees nothing else.
            // A block that has its names from elsewhere has whatever is there.
            let is_space = kind == ScopeKind::Namespace;
            let is_free = kind == ScopeKind::Function || matches!(term, Term::Space(_));
            let is_name = |flags: Flags| flags.has(Flags::MEMBER) != is_space;
            if !found.is_missing() && (is_free || self.item_behind(found).is_none_or(|item| is_name(item.flags))) {
                return Some(found);
            }
            // Other files can have parts of the same body, and nothing says which of them run in one program.
            let Term::This { class, .. } = term else { return None };
            if class & GLOBAL_PATH == 0 {
                return None;
            }
            let all = ThingKey::new(UnitId::global(), at.file(), class);
            let parts = usage.meaning(self.rules).each().flat_map(|one| self.reader.members(all, one, name).found);
            let mut parts = parts.filter(|part| is_name(part.flags)).peekable();
            parts.peek()?;
            Some(self.at_most(parts.map(|part| part.symbol), Reason::SeveralMembers))
        });
        (found, is_hidden)
    }

    /// The member of a receiver, as code in the file `from` writes it.
    fn member(&self, receiver: &Ty<'g>, name: Name, usage: Usage, from: FileId) -> Resolution {
        (self.rules.member)(self, receiver, name, usage, (from, None))
    }

    /// See [`FileResults::owners`].
    fn owners(&self) -> Box<[(DeclId, Symbol)]> {
        let owner = |decl: &Decl| {
            let receiver = self.facts.signatures[decl.signature?].receiver?;
            let Term::Name(owner) = self.facts.terms[receiver] else { return None };
            match self.resolve(owner) {
                // A type inside a function can have methods as well.
                // A generic extension on T does not belong to its type parameter. An implementation for T does.
                Resolution::Local(id) if !decl.flags.has(Flags::EXTENSION) => {
                    Some(Symbol { file: self.file, stable: self.facts.decls[id].stable })
                }
                other => self.first_target(other),
            }
        };
        let owned =
            self.facts.decls.iter().flat_map(|(id, decl)| {
                owner(decl).into_iter().chain(self.other_parts(decl)).map(move |owner| (id, owner))
            });
        owned.collect()
    }

    /// The other parts of a type that several files can declare.
    fn other_parts(&self, decl: &Decl) -> Vec<Symbol> {
        if self.rules.sharing != Sharing::Program || !is_type(decl.kind) || !decl.flags.has(Flags::PART) {
            return Vec::new();
        }
        let Some(around) = self.type_key(self.file, decl.container) else { return Vec::new() };
        let own = Symbol { file: self.file, stable: decl.stable };
        let side = |symbol: Symbol, flags| (symbol.file, flags);
        let is_part = |other: &Found| {
            let tie = || Tie::of(self.rules, &self.reader, side(own, decl.flags), side(other.symbol, other.flags));
            other.symbol != own && tie() == Tie::Part
        };
        let all = self.reader.members(around, Meaning::TYPE, self.facts.name(decl.name)).found;
        all.into_iter().filter(is_part).take(MAX_PARTS).map(|other| other.symbol).collect()
    }

    fn field_is_callable(&self, decl: DeclId) -> bool {
        let ty = self.type_of_item(super::tables::Item::own(self.file, self.facts, decl)).unapplied();
        matches!(ty, Ty::Function(at, id, _) if !at.signature(id).construct_only)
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
