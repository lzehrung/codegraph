//! Every use of a declaration, every place that keeps the list from being called complete, and whatever stands against
//! a new name although the list is complete. The last two are different questions.

use std::cell::{LazyCell, OnceCell, RefCell};
use std::collections::HashSet;

use super::members::{form, importers, Form};
use super::parts::{is_on_way, may_be_part, own_way};
use super::renames::{can_be_in_a_value, near_open_loads, new_name_obstacles, obstacles};
use super::{is_type, qualifier, Declared, How, Through};
use crate::engine::facts::{
    is_inner, Decl, DeclId, DeclKind, Export, ExportTarget, FileFacts, Flags, ImportId, ImportKind, Lexical, Place,
    Term, TermId, Typing, Usage, Use, UseId, EXPORTS_PATH, WHOLE,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::{renames, About, Clause};
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::resolve::{hands_on, Given, ImportResults, ImportTarget, Module, Modules, Reason, Resolution, Set};
use crate::engine::tables::{FileId, UnitId};
use crate::engine::text::Span;
use crate::engine::work::{count, Work};

/// One use of the declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Site {
    pub file: FileId,
    pub at: UseId,
    pub how: How,
    pub through: Option<Through>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum DoubtKind {
    /// Nobody could read a file, and it contains the name or may contain it.
    UnreadableFile,
    /// The name stands in text the parser could not read.
    SyntaxError,
    /// An import or an export that could lead to the declaration leads nowhere.
    UnresolvedImport,
    /// A use of the same name without a certain target.
    OpenUse(Reason),
    /// Another declaration can be one thing with this one, although no use connects them.
    Linked,
    /// One token stands for this declaration and for another one.
    SharedToken,
    /// The language itself looks for the name.
    Fixed,
    /// A type from outside the project can have the member as well.
    Outside,
    /// A comment that the compiler reads as code has the name.
    Documented,
    /// The module of the declaration is used as a value, which makes its names members.
    HandedOn,
    /// Another package uses the declaration, and could not see it under the new name.
    Hidden,
    /// Another type can stand for the type of a member as long as both write the same.
    Alike,
    /// The new name means something else where a use stands, or a use of it would mean the declaration.
    Captured,
    /// Another declaration in the same place has the new name.
    Taken,
    /// A type makes other names out of this one.
    Derived,
    /// A string says the name, so code can look for the member by it.
    Quoted(Span),
    /// An element with the new name is one of the page.
    Tag,
    /// A module that exports the declaration exports the new name already.
    Exported,
}

impl DoubtKind {
    /// Its number on the other side of the boundary. An open use carries its reason.
    pub(crate) fn code(self) -> u32 {
        match self {
            Self::UnreadableFile => 0,
            Self::SyntaxError => 1,
            Self::UnresolvedImport => 2,
            Self::Linked => 3,
            Self::SharedToken => 4,
            Self::Fixed => 5,
            Self::Outside => 6,
            Self::Documented => 7,
            Self::HandedOn => 8,
            Self::Hidden => 9,
            Self::Alike => 10,
            Self::Captured => 11,
            Self::Taken => 12,
            Self::Derived => 13,
            Self::Quoted(_) => 14,
            Self::Tag => 15,
            Self::Exported => 16,
            Self::OpenUse(reason) => 32 + reason as u32,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Doubt {
    pub kind: DoubtKind,
    pub file: FileId,
    pub at: Option<UseId>,
}

#[derive(Debug, Default)]
pub(crate) struct References {
    pub sites: Vec<Site>,
    /// What keeps the list from being complete.
    pub doubts: Vec<Doubt>,
    /// For a rename: what depends on the name without being a use, or could. A rename is safe only without any.
    pub obstacles: Vec<Doubt>,
    /// Declarations that belong to the same name, such as the twin for another build.
    pub twins: Vec<Declared>,
    /// For a rename: each name to change that stands for a property and a variable at once, by its start, and whether
    /// the property gets the new name.
    pub shorthands: Vec<(FileId, u32, bool)>,
    /// For a rename: whether something without an owner takes the new name, such as the parameter that declares a field.
    pub is_variable: bool,
}

/// What other declarations could mean the same name before a use is even read.
#[derive(Default)]
pub(crate) struct Twins {
    pub paired: Vec<Declared>,
    /// A name declared twice in a build that could contain both declarations.
    pub rival: Option<Declared>,
}

/// Whether the caller wants to read about the uses or to change them all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Purpose {
    Read,
    Rename,
}

pub(crate) fn references(generation: &Generation, target: Declared, purpose: Purpose, threads: usize) -> References {
    find(generation, target, purpose, threads, None)
}

pub(crate) fn rename_references(generation: &Generation, target: Declared, name: &str, threads: usize) -> References {
    find(generation, target, Purpose::Rename, threads, Some(name))
}

fn find(
    generation: &Generation,
    target: Declared,
    purpose: Purpose,
    threads: usize,
    new_name: Option<&str>,
) -> References {
    let mut found = References::default();
    let Some(facts) = generation.facts(target.file) else { return found };
    if !is_inner(&facts.decls[target.decl]) {
        generation.mentions_with(threads);
    }
    let twins = (facts.rules().twins)(generation, target, purpose);
    found.twins = twins.paired;
    let way = if purpose == Purpose::Read { own_way(generation, target) } else { None };
    if let Some(way) = way {
        found.twins.retain(|part| is_on_way(generation, *part, way));
    }
    if let Some(rival) = twins.rival {
        let at = generation.facts(rival.file).and_then(|other| other.declaring_use(rival.decl));
        found.doubts.push(Doubt { kind: DoubtKind::Linked, file: rival.file, at });
    }
    if purpose == Purpose::Rename && !facts.rules().rename_twins {
        if let Some(twin) = found.twins.first() {
            let at = generation.facts(twin.file).and_then(|other| other.declaring_use(twin.decl));
            found.obstacles.push(Doubt { kind: DoubtKind::Linked, file: twin.file, at });
        }
    }
    // Whoever asks for one of them asks for all: `constructor(private store: Store)` is a parameter and a field.
    let mut targets: Vec<_> = std::iter::once(target).chain(found.twins.iter().copied()).collect();
    let name = facts.name(facts.decls[target.decl].name);
    let new_name = new_name.filter(|proposed| Name::new(proposed) != name);
    if let (Purpose::Rename, Some(related)) = (purpose, facts.rules().related) {
        let related = related(generation, &targets, new_name.map(Name::new), threads);
        let others: Vec<_> = related.members.into_iter().filter(|each| !targets.contains(each)).collect();
        found.twins.extend(&others);
        targets.extend(others);
        found.doubts.extend(related.doubts);
        found.obstacles.extend(related.obstacles);
    }
    let decls: Vec<_> = targets.iter().filter_map(|each| each.get(generation)).collect();
    let family = facts.language.family();
    let one_file = decls.iter().all(|decl| is_inner(decl));
    found.doubts.extend(decls.iter().find(|decl| decl.flags.has(Flags::HANDED_OUT)).map(|own| {
        // `exports.run = function run() {}`: others find the function under the name of the export.
        let is_same =
            |other: &Decl| own.signature.is_some() && other.signature == own.signature && other.span != own.span;
        let export = facts.decls.iter().find(|(_, other)| other.flags.has(Flags::EXPORTED) && is_same(other));
        let at = export.and_then(|(decl, _)| facts.declaring_use(decl));
        let several = DoubtKind::OpenUse(Reason::SeveralMembers);
        let kind = if at.is_some() { several } else { DoubtKind::UnresolvedImport };
        Doubt { kind, file: target.file, at }
    }));
    let mut known_as = HashedSet::from_iter([name]);
    let mut public = known_as.clone();
    // No clause exports a member.
    let has_clauses = decls.iter().any(|decl| !decl.flags.has(Flags::MEMBER) || decl.flags.has(Flags::EXPORTED));
    if facts.rules().renames_imports && !one_file && has_clauses {
        let modules = targets.iter().map(|each| each.file).collect();
        let is_renamed_back = spellings(generation, name, modules, &mut known_as, &mut public);
        found.doubts.extend(unfollowed(generation, target.file, &decls, false));
        // Code can take a name unseen from a module that is loaded as a value. Whoever spells it is a doubt already.
        if purpose == Purpose::Rename {
            found.obstacles.extend(unfollowed(generation, target.file, &decls, true));
        }
        let linked = Doubt { kind: DoubtKind::Linked, file: target.file, at: None };
        found.obstacles.extend(is_renamed_back.then_some(linked));
    }
    if purpose == Purpose::Rename {
        found.obstacles.extend(obstacles(generation, &targets, threads));
    }
    let files = if one_file {
        vec![target.file]
    } else {
        let mut files = generation.mentions().of(known_as.iter().map(|name| About::Name(*name)));
        files.retain(|file| generation.facts(*file).is_some_and(|other| other.language.family() == family));
        files
    };
    generation.resolve(&files, threads);
    let has_beside = |decl: &&Decl| is_type(decl.kind) || decl.flags.has(Flags::MEMBER);
    if purpose == Purpose::Rename && decls.iter().any(has_beside) {
        let (fields, others) = beside(generation, &files, name, &targets);
        // Two structs with fields of one name and one type convert into each other, also if one names an alias.
        found.obstacles.extend(others.into_iter().filter(|_| !fields.is_empty()));
        targets.extend(fields);
    }
    let is_global = !facts.is_module && !one_file;
    let unlike = unlike(targets.iter().filter_map(|each| each.get(generation)).collect());
    let targets: HashSet<_> = targets.into_iter().collect();
    let form_of = |each: &Declared| form(generation.facts(each.file)?, each.get(generation)?);
    let is_in_literal = targets.iter().all(|each| form_of(each) == Some(Form::Object));
    let (seeing, ways) = (OnceCell::new(), OnceCell::new());
    let search = Search {
        generation,
        purpose,
        targets,
        unlike,
        name,
        known_as,
        public,
        target,
        is_global,
        is_in_literal,
        way,
        seeing,
        ways,
        in_values: RefCell::default(),
        near_loads: OnceCell::new(),
        threads,
    };
    let mut walk = Walk::default();
    for &file in &files {
        search.collect(file, &mut found, &mut walk);
    }
    if walk.is_in_type {
        found.doubts.extend(walk.own_keys);
    }
    if let Some(way) = way {
        found.sites.retain(|site| source_module(generation, site).unwrap_or(site.file) == way);
    }
    if !walk.fixed.is_empty() {
        let mut kept = HashedMap::default();
        let mut unsure = None;
        found.sites.retain(|site| {
            let Some(module) = source_module(generation, site) else {
                unsure = unsure.or(Some(*site).filter(|site| site.file != target.file));
                return true;
            };
            let given = Given { module, name };
            !*kept.entry(module).or_insert_with(|| generation.passed().keeps_spelling(generation, given, &walk.fixed))
        });
        found.obstacles.extend(unsure.map(|site| Doubt {
            kind: DoubtKind::Linked,
            file: site.file,
            at: Some(site.at),
        }));
    }
    if purpose == Purpose::Rename {
        let mut decls = search.targets.iter().filter_map(|each| each.get(generation));
        // `const { name } = require("./module")` gives a property a variable of the same name.
        let is_binding = |site: &Site| {
            generation.facts(site.file).is_some_and(|facts| {
                let each = &facts.uses[site.at];
                match each.place {
                    Place::Bare => true,
                    Place::Import(import) => facts.imports[import].local_span == Some(each.span),
                    _ => false,
                }
            })
        };
        found.is_variable = decls.any(|decl| !decl.flags.has(Flags::MEMBER)) || found.sites.iter().any(is_binding);
        let parted = facts.rules().parted.map(|parted| parted(generation, &search.targets, &files, threads));
        found.obstacles.extend(parted.into_iter().flatten());
        if let Some(name) = new_name {
            let is_taken = found.obstacles.iter().any(|obstacle| obstacle.kind == DoubtKind::Taken);
            let own = new_name_obstacles(generation, target, &search.targets, &found.sites, name, is_taken);
            found.obstacles.extend(own);
        }
    }
    if !one_file {
        let unread = generation.mentions().of([About::Unread(family)]).into_iter();
        // Whoever imports one of these names gives it another one.
        let is_unnamed = ["default", WHOLE].iter().any(|name| search.public.contains(&Name::new(name)));
        let renaming = if is_unnamed { unread_takers(generation, target.file) } else { Vec::new() };
        let unread = unread.chain(renaming.into_iter().filter(|file| !files.contains(file)));
        found.doubts.extend(unread.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
        if facts.rules().opaque_package_doubts {
            // A skim cannot see embedded owners or implicit interface satisfaction; keep exact witnesses where it can.
            let named: HashSet<_> = found
                .doubts
                .iter()
                .filter(|each| each.kind == DoubtKind::UnreadableFile)
                .map(|each| each.file)
                .collect();
            let is_exported = decls.iter().any(|decl| decl.flags.has(Flags::EXPORTED));
            let unit = generation.unit(target.file);
            let opaque = generation.mentions().of([About::Opaque(family)]).into_iter();
            let visible =
                opaque.filter(|file| !named.contains(file) && (is_exported || generation.unit(*file) == unit));
            found.doubts.extend(visible.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
        }
    }
    // Where bytes were replaced, the name itself can have stood, so there its spelling says nothing about a file.
    let replaced = if one_file {
        Some(target.file).filter(|file| !generation.file(*file).is_utf8).into_iter().collect()
    } else {
        generation.mentions().of([About::Replaced(family)])
    };
    if !replaced.is_empty() {
        let can_see = if one_file { HashSet::new() } else { units_that_see(generation, target.file, &decls) };
        let is_near =
            |file: &FileId| one_file || files.contains(file) || is_global || can_see.contains(&generation.unit(*file));
        let near = replaced.into_iter().filter(is_near);
        found.doubts.extend(near.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
    }
    if purpose != Purpose::Rename {
        found.obstacles.clear();
    }
    found
}

/// The files that nobody could read but for their words, and that spell a module which gives out what this one exports.
fn unread_takers(generation: &Generation, module: FileId) -> Vec<FileId> {
    let last_word = |part: &str| {
        let mut words = part.rsplit(|each: char| !each.is_alphanumeric() && each != '_' && each != '$');
        words.find(|word| !word.is_empty()).map(Name::new)
    };
    let mut names = Vec::new();
    for way in ways_out(generation, &[module], About::PassesOn) {
        let mut parts = generation.file(way).path.rsplit('/');
        let stem = parts.next().and_then(|file| file.split('.').next()).unwrap_or_default();
        names.extend(last_word(stem));
        // `import kit from "./kit"` leads to `kit/index.ts`.
        names.extend(parts.next().filter(|_| stem == "index").and_then(last_word));
    }
    let named = generation.mentions().of(names.into_iter().map(About::Name));
    named.into_iter().filter(|file| generation.facts(*file).is_some_and(|facts| facts.is_opaque)).collect()
}

/// The files whose code can get at values of what some modules declare: they themselves, and step by step all that take
/// something from one of them or pass it on. An import that leads nowhere can lead to any of them. Nothing if every file
/// sees the declarations.
fn files_that_see(generation: &Generation, targets: &HashSet<Declared>) -> Option<HashSet<FileId>> {
    let mut open = Vec::new();
    for target in targets {
        let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
        if !facts.is_module || decl.flags.has(Flags::AUGMENTS) {
            return None;
        }
        open.push(target.file);
        if open.len() == 1 {
            open.extend(generation.mentions().of([About::Misses(facts.language.family())]));
        }
    }
    let mut seeing: HashSet<_> = open.iter().copied().collect();
    while let Some(file) = open.pop() {
        open.extend(importers(generation, file).into_iter().filter(|file| seeing.insert(*file)));
    }
    Some(seeing)
}

/// The parts of a path, without extensions and the signs that stand before a name.
fn segments(path: &str) -> impl Iterator<Item = &str> {
    path.split('/').filter_map(|part| {
        let name = part.trim_start_matches(|each: char| !each.is_alphanumeric()).split('.').next();
        name.filter(|name| !name.is_empty())
    })
}

/// The module whose public spelling an edit would change.
fn source_module(generation: &Generation, site: &Site) -> Option<FileId> {
    let (facts, results) = (generation.facts(site.file)?, generation.results(site.file)?);
    if let Some(module) = qualifier(facts, results, site.at) {
        if let Resolution::Module(Module::File(file)) = results.uses[module.index()] {
            return Some(file);
        }
    }
    let imports = generation.imports(site.file)?;
    let lead = match facts.uses[site.at].place {
        Place::ReExport(export) => imports.exports[export.index()]?,
        Place::Member(of) => match facts.terms[of] {
            Term::Loaded(import) => imports.targets[import.index()],
            // `exports.name` in the module itself.
            Term::Exports => return Some(site.file),
            _ => return None,
        },
        _ => imports.targets[site.through?.import.index()],
    };
    if let ImportTarget::File(file) = lead {
        Some(file)
    } else {
        None
    }
}

/// The units whose code can get at what a file declares: its own, and step by step all that import from one of them. An
/// import that leads nowhere can lead there.
fn units_that_see(generation: &Generation, file: FileId, decls: &[&Decl]) -> HashSet<Option<UnitId>> {
    let own = generation.unit(file);
    let mut units = HashSet::from([own]);
    // Where the spelling decides who sees a name, it does so for members as well.
    let hides_members = generation.facts(file).is_some_and(|facts| facts.rules().is_shown.is_some());
    let is_shown = |decl: &&Decl| decl.flags.has(Flags::EXPORTED) || !hides_members && decl.flags.has(Flags::MEMBER);
    if !decls.iter().any(is_shown) {
        return units;
    }
    let importers = generation.importers();
    units.extend(&importers.anywhere);
    let mut open: Vec<_> = units.iter().copied().collect();
    while let Some(unit) = open.pop() {
        open.extend(importers.of.get(&unit).into_iter().flatten().filter(|unit| units.insert(**unit)));
    }
    units
}

/// What tokens declare beside naming one of the targets: the field of a Go struct that embeds a type, and the property of
/// a literal that is written for another type. With them comes a doubt for each embedded type of the same name that could
/// be the same one under an alias.
fn beside(generation: &Generation, files: &[FileId], name: Name, targets: &[Declared]) -> (Vec<Declared>, Vec<Doubt>) {
    let (mut fields, mut others) = (Vec::new(), Vec::new());
    let is_alias = |each: &Declared| each.get(generation).is_some_and(|decl| decl.flags.has(Flags::ALIAS));
    for &file in files {
        let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { continue };
        count(Work::UsesSeen, facts.uses.len());
        let named = facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name);
        for (id, field) in named.filter_map(|(id, _)| Some((id, declared_beside(facts, id)?))) {
            // The token is a use first.
            let written = UseId::new(id.index() - 1);
            let mut meant = Declared::all(generation, file, results, written).peekable();
            if meant.peek().is_some_and(|other| targets.contains(other)) {
                fields.push(Declared { file, decl: field });
            } else if meant.any(|other| is_alias(&other)) || targets.iter().any(is_alias) {
                others.push(Doubt { kind: DoubtKind::Linked, file, at: Some(written) });
            }
        }
    }
    (fields, others)
}

/// The field that a token declares by embedding a type, or the property of a literal by the key of another type.
fn declared_beside(facts: &FileFacts, id: UseId) -> Option<DeclId> {
    let Place::Declaration(decl) = facts.uses[id].place else { return None };
    let before = id.index().checked_sub(1).map(|before| &facts.uses.as_slice()[before]);
    let is_key = |before: &Use| before.span == facts.uses[id].span && matches!(before.place, Place::Key(_));
    (facts.decls[decl].flags.has(Flags::EMBEDDED) || before.is_some_and(is_key)).then_some(decl)
}

/// Files that can lead to an exported declaration on a way that nobody follows: those that load its module as a value,
/// or all others.
fn unfollowed(generation: &Generation, module: FileId, decls: &[&Decl], as_value: bool) -> Vec<Doubt> {
    let Some(own) = generation.facts(module) else { return Vec::new() };
    if !decls.iter().any(|decl| decl.flags.has(Flags::EXPORTED)) {
        return Vec::new();
    }
    let mentions = generation.mentions();
    let mut files = Vec::new();
    if as_value {
        let files = mentions.of([About::Loads(module)]).into_iter();
        let handed_on = files.filter(|file| hands_on_loaded(generation, *file, module));
        return handed_on.map(|file| Doubt { kind: DoubtKind::HandedOn, file, at: None }).collect();
    }
    // What `export = value` gives to `import * as value from` depends on the compiler's options.
    if own.exports.iter().any(|(_, export)| export.name.is_some_and(|name| own.text(name) == WHOLE)) {
        files = mentions.of([About::Holds(module)]);
        files.retain(|file| binds_all_names(generation, *file, module));
    }
    // Behind `export * from "./missing"` could be the same name, and then nobody gets either.
    let starred = ways_out(generation, &[module], About::PassesOnAll);
    files.extend(starred.into_iter().filter(|file| passes_on_the_unknown(generation, *file)));
    mentions.sort(&mut files);
    files.into_iter().map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file, at: None }).collect()
}

/// Whether a file does more with a module that it loads as a value than to take names from it.
pub(super) fn hands_on_loaded(generation: &Generation, file: FileId, module: FileId) -> bool {
    let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return true };
    count(Work::PartsCompared, facts.terms.len() + facts.decls.len());
    count(Work::UsesSeen, facts.uses.len());
    let loads = facts.terms.iter().filter_map(|(load, term)| {
        let Term::Loaded(import) = *term else { return None };
        // `const { name } = require("./module")` takes names and no module.
        let is_whole = facts.imports[import].kind == ImportKind::Dynamic;
        let is_it = is_whole && leads.targets_of(import).any(|target| target == ImportTarget::File(module));
        is_it.then_some((load, !facts.imports[import].by_require))
    });
    hands_on(facts, &loads.collect::<Vec<_>>())
}

/// Whether a file has `import * as name from` a module.
fn binds_all_names(generation: &Generation, file: FileId, module: FileId) -> bool {
    let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return false };
    count(Work::ClausesSeen, facts.imports.len());
    let mut all = facts.imports.iter().filter(|(_, import)| import.kind == ImportKind::Namespace);
    all.any(|(id, _)| leads.targets_of(id).any(|target| target == ImportTarget::File(module)))
}

/// Whether a file has `export * from` a module that is not there.
fn passes_on_the_unknown(generation: &Generation, file: FileId) -> bool {
    let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return false };
    count(Work::ClausesSeen, facts.exports.len());
    let mut stars = facts.exports.iter().filter(|(_, export)| matches!(export.target, ExportTarget::Star { .. }));
    stars.any(|(id, _)| leads.exports_of(id).any(|target| target == ImportTarget::Missing))
}

/// The modules from which others can take what these modules have: they themselves, and step by step those that export
/// from one of them in the given way.
pub(super) fn ways_out(
    generation: &Generation,
    modules: &[FileId],
    exports: fn(FileId) -> About<'static>,
) -> HashSet<FileId> {
    let mut ways = modules.iter().copied().collect::<HashSet<_>>();
    let mut open = modules.to_vec();
    while let Some(from) = open.pop() {
        open.extend(generation.mentions().of([exports(from)]).into_iter().filter(|file| ways.insert(*file)));
    }
    ways
}

/// Adds the names that ECMAScript imports and exports give a declaration of these modules on its way, and to `public`
/// those that exports give it. Returns whether one of them gets back to its own name, so that an equal spelling no longer
/// means the same name.
fn spellings(
    generation: &Generation,
    own: Name,
    modules: Vec<FileId>,
    names: &mut HashedSet<Name>,
    public: &mut HashedSet<Name>,
) -> bool {
    let (default, whole) = (Name::new("default"), Name::new(WHOLE));
    let ways = LazyCell::new(|| ways_out(generation, &modules, About::PassesOn));
    let is_way = |target: ImportTarget| matches!(target, ImportTarget::File(module) if ways.contains(&module));
    // `export { default as other } from "./other"` names what another module has.
    let is_elsewhere = |leads: &ImportResults, clause: Clause| {
        let is_other = |target: ImportTarget| matches!(target, ImportTarget::File(_)) && !is_way(target);
        match clause {
            Clause::Import(id) => leads.targets_of(id).all(is_other),
            Clause::Export(id) => leads.exports_of(id).next().is_some() && leads.exports_of(id).all(is_other),
        }
    };
    let mut is_renamed_back = false;
    let mut open = vec![own];
    while let Some(name) = open.pop() {
        // `import value from` takes the one value that a module exports in place of names.
        let mut given = if name == whole { vec![(default, true)] } else { Vec::new() };
        for file in generation.mentions().of([About::Renames(name)]) {
            let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
            let known =
                renames(facts, leads).filter(|(known, _, clause)| *known == name && !is_elsewhere(leads, *clause));
            given.extend(known.map(|(_, given, clause)| (given, matches!(clause, Clause::Export(_)))));
        }
        if name == default || name == whole {
            let kind = if name == default { ImportKind::Default } else { ImportKind::Whole };
            for file in generation.mentions().of(ways.iter().map(|way| About::TakesValue(*way))) {
                let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
                count(Work::ClausesSeen, facts.imports.len());
                let is_taken = |id: ImportId| leads.targets_of(id).any(is_way);
                let taken = facts.imports.iter().filter(|(id, import)| import.kind == kind && is_taken(*id));
                given.extend(taken.filter_map(|(_, import)| Some((facts.name(import.local?), false))));
            }
        }
        for (to, is_public) in given {
            is_renamed_back |= is_public && to == own;
            if is_public {
                public.insert(to);
            }
            if names.insert(to) {
                open.push(to);
            }
        }
    }
    is_renamed_back
}

/// Leaves out declarations that every place treats like one of the others: a generated file can merge thousands.
fn unlike(mut decls: Vec<&Decl>) -> Vec<&Decl> {
    let mut known = HashSet::new();
    decls.retain(|decl| {
        let kinds = [Flags::MEMBER, Flags::EXPORTED, Flags::LOCAL].map(|flag| decl.flags.has(flag));
        known.insert((kinds, decl.meaning, is_inner(decl).then_some(decl.scope)))
    });
    decls
}

/// One walk over the uses of the files that could mean a declaration.
struct Search<'g> {
    generation: &'g Generation,
    purpose: Purpose,
    /// The declaration and everything that belongs to the same name.
    targets: HashSet<Declared>,
    /// Some of them, one for each way in which a place can rule them out.
    unlike: Vec<&'g Decl>,
    name: Name,
    known_as: HashedSet<Name>,
    /// Without those that only an import gives it, which no other file knows.
    public: HashedSet<Name>,
    target: Declared,
    /// Declared by a script, whose names and types every file sees.
    is_global: bool,
    /// Whether all of them are properties of object literals.
    is_in_literal: bool,
    /// See [`own_way`].
    way: Option<FileId>,
    /// The files that can have a value of the types around the targets, or nothing if all can.
    seeing: OnceCell<Option<HashSet<FileId>>>,
    /// The modules that give out what the one of the target has.
    ways: OnceCell<HashSet<FileId>>,
    /// Whether an unknown value can be a module that gives one of the targets out, by the name that it gives it.
    in_values: RefCell<HashedMap<Name, bool>>,
    /// See [`near_open_loads`].
    near_loads: OnceCell<HashSet<FileId>>,
    threads: usize,
}

/// What only all files together decide.
#[derive(Default)]
struct Walk {
    /// Those with a clause that keeps the old name for others.
    fixed: HashedSet<FileId>,
    /// The names of targets that are keys as well, for a value of a type that nobody knows.
    own_keys: Vec<Doubt>,
    /// Whether a type declares another member of the name, which such a key can mean.
    is_in_type: bool,
}

impl Search<'_> {
    fn collect(&self, file: FileId, found: &mut References, walk: &mut Walk) {
        let (Some(facts), Some(results)) = (self.generation.facts(file), self.generation.results(file)) else { return };
        count(Work::UsesSeen, facts.uses.len());
        // Looking up each name once is much faster than looking up every use.
        let is_known: Vec<_> = facts.names.iter().map(|(_, text)| self.known_as.contains(&text.name)).collect();
        let mut named = facts.uses.iter().filter(|(_, each)| is_known[each.name.index()]);
        if facts.is_opaque {
            let first = named.next().map(|(id, _)| Doubt { kind: DoubtKind::UnreadableFile, file, at: Some(id) });
            return found.doubts.extend(first);
        }
        // A documented name of another file can only be one that this file can name.
        let is_parameter = self.unlike.iter().any(|decl| decl.flags.has(Flags::PARAMETER));
        let mut documented = facts.documented.iter().filter(|(_, of_parameter)| is_parameter || !of_parameter);
        let is_documented =
            self.purpose == Purpose::Rename && documented.any(|(name, _)| facts.name(*name) == self.name);
        let documented = Doubt { kind: DoubtKind::Documented, file, at: None };
        found.obstacles.extend(is_documented.then_some(documented));
        if self.purpose == Purpose::Rename && self.unlike.iter().any(|decl| decl.flags.has(Flags::MEMBER)) {
            let own = facts.quotes.iter().filter(|(name, _)| facts.name(*name) == self.name);
            found.obstacles.extend(own.map(|(_, at)| Doubt { kind: DoubtKind::Quoted(*at), file, at: None }));
        }
        for (id, each) in named {
            let doubt = |kind| Doubt { kind, file, at: Some(id) };
            if let Place::Declaration(decl) = each.place {
                let other = &facts.decls[decl];
                let is_member = matches!(form(facts, other), Some(Form::Shape | Form::Class { .. }));
                walk.is_in_type |= is_member && !self.targets.contains(&Declared { file, decl });
                let is_rival = self.is_rival(file, facts, other);
                let own = Declared { file, decl };
                let is_apart = || self.way.is_some_and(|way| !is_on_way(self.generation, own, way));
                let is_part = || !is_apart() && may_be_part(self.generation, own, &self.targets);
                if other.flags.has(Flags::AUGMENTS) && is_part() || is_rival && adds_up(other) {
                    found.doubts.push(doubt(DoubtKind::Linked));
                } else if is_rival {
                    found.obstacles.push(doubt(DoubtKind::Linked));
                }
            }
            // The parser guessed what stands here, so whatever a rule made of it is a guess as well.
            let is_broken = facts.is_broken(each.span);
            let is_near = |decl: &&Decl| !is_inner(decl) || self.is_in_scope(decl, file, facts, each);
            if is_broken && self.unlike.iter().any(is_near) {
                found.doubts.push(doubt(DoubtKind::SyntaxError));
            }
            let mut meant = None;
            let mut is_shared = false;
            for reached in Declared::all(self.generation, file, results, id) {
                if self.targets.contains(&reached) {
                    meant = meant.or(Some(reached));
                } else {
                    is_shared = true;
                }
            }
            let open = results.open(id);
            if meant.is_some() {
                let is_rename = self.purpose == Purpose::Rename;
                let is_renamed = !is_rename || self.takes_new_name(facts, each);
                // `export { name as name }`, `export { name }` behind `import name from`, and `module.exports = { name }`:
                // whoever takes the name from here keeps it.
                let is_clause = each.place == Place::Bare && each.usage == Usage::Either;
                let is_named = is_clause || matches!(each.place, Place::ExportAlias(_));
                let is_alias = is_named && facts.name(each.name) == self.name;
                let is_kept = if is_renamed { is_rename && is_exported_key(facts, id) } else { is_alias };
                if is_kept && !self.is_exported_as_named(facts) {
                    walk.fixed.insert(file);
                }
                let Some(reached) = meant.filter(|_| is_renamed) else { continue };
                if !matches!(each.place, Place::Declaration(_)) {
                    let how = How::of(self.generation, file, id, reached);
                    found.sites.push(Site { file, at: id, how, through: Through::of(facts, results, id) });
                }
                let is_more = results.set(id).is_some_and(|set| set.rest.is_some());
                match self.other_name(file, facts, id) {
                    _ if is_shared || is_more => found.obstacles.push(doubt(DoubtKind::SharedToken)),
                    Some(OtherName::Tied) => found.obstacles.push(doubt(DoubtKind::SharedToken)),
                    Some(OtherName::Shorthand) => {
                        found.shorthands.push((file, each.span.start, is_property(facts, each.place)));
                    }
                    None => {}
                }
                continue;
            }
            let Some(reason) = open else { continue };
            let is_candidate = |set: &Set| {
                let mut each = set.symbols.iter().filter_map(|symbol| Declared::of_symbol(self.generation, *symbol));
                each.any(|each| self.targets.contains(&each))
            };
            if !results.candidates(id).is_none_or(is_candidate) {
                continue;
            }
            let is_key = matches!(each.place, Place::Key(_)) && self.is_in_literal;
            if is_key && self.purpose != Purpose::Rename {
                // Another literal has a property of its own. The one here can also be a member of the type that is wanted.
                let is_target = |role: &Use| matches!(role.place, Place::Declaration(decl) if self.targets.contains(&Declared { file, decl }));
                let is_own = roles(facts, id).iter().any(is_target);
                walk.own_keys.extend(is_own.then(|| doubt(DoubtKind::OpenUse(reason))));
                continue;
            }
            if is_broken || self.unlike.iter().all(|decl| self.is_ruled_out(decl, file, facts, each)) {
                continue;
            }
            let is_known = match reason {
                Reason::MissingModule => self.is_of_another_module(facts, each),
                // A module is no value of a type that is declared here.
                Reason::NoSuchMember => !facts.is_untyped && self.wanted_module(facts, each).is_some(),
                Reason::UnknownReceiver => self.is_no_module(file, facts, id),
                _ => false,
            };
            if is_known {
                continue;
            }
            found.doubts.push(doubt(match reason {
                Reason::MissingModule => DoubtKind::UnresolvedImport,
                _ => DoubtKind::OpenUse(reason),
            }));
        }
    }

    /// Whether another script declares the same name in the same place. The two are one thing if both scripts run in one
    /// program, and nothing says whether they do.
    fn is_rival(&self, file: FileId, facts: &FileFacts, other: &Decl) -> bool {
        let is_global =
            self.is_global && file != self.target.file && !facts.is_module && !other.flags.has(Flags::LOCAL);
        is_global && self.unlike.iter().any(|decl| decl.container == other.container)
    }

    /// Whether a use changes with the name of the declaration. One that goes through an alias keeps its spelling, also
    /// when the alias happens to be spelled the same.
    fn takes_new_name(&self, facts: &FileFacts, each: &Use) -> bool {
        let is_alias = match (each.place, each.lexical) {
            (Place::ImportAlias(_) | Place::ExportAlias(_), _) => true,
            (Place::Bare, Lexical::Import(id)) => facts.imports[id].imported_span != facts.imports[id].local_span,
            _ => false,
        };
        !is_alias && facts.name(each.name) == self.name
    }

    /// Whether the file exports the declaration under its own name, which changes with it. A file with such a clause has no
    /// other exports to the compiler, so there `module.exports = { name }` is a value like any other.
    fn is_exported_as_named(&self, facts: &FileFacts) -> bool {
        let is_own = |export: &Export| {
            let is_public = export.name.is_some_and(|public| facts.name(public) == self.name);
            is_public && matches!(export.target, ExportTarget::Local(local) if facts.name(local) == self.name)
        };
        let is_keeping = |id: UseId, each: &Use| match each.place {
            Place::ExportAlias(export) => is_own(&facts.exports[export]),
            // The clause behind `import name from` passes on what the import calls the value.
            Place::Bare if each.usage == Usage::Either => !self.takes_new_name(facts, each),
            Place::Bare => is_exported_key(facts, id),
            _ => false,
        };
        let named = facts.uses.iter().filter(|(_, each)| facts.name(each.name) == self.name);
        let keeping = named.filter(|(id, each)| is_keeping(*id, each)).count();
        facts.exports.iter().filter(|(_, export)| is_own(export)).count() > keeping
    }

    /// Whether a name for the one value of a module that is not there has nothing to do with the target. That name never
    /// changes with the one of the target, and only a mapping that nobody here reads could lead to its module. An ordinary
    /// mapping keeps a part of the path, or the name says what is meant.
    fn is_of_another_module(&self, facts: &FileFacts, each: &Use) -> bool {
        let ((Place::ImportAlias(import), _) | (Place::Bare, Lexical::Import(import))) = (each.place, each.lexical)
        else {
            return false;
        };
        let import = &facts.imports[import];
        if !matches!(import.kind, ImportKind::Default | ImportKind::Whole) {
            return false;
        }
        let ways = self.ways.get_or_init(|| ways_out(self.generation, &[self.target.file], About::PassesOn));
        let is_part =
            |part: &str| ways.iter().any(|way| segments(&self.generation.file(*way).path).any(|other| other == part));
        let own_name = self.target.get(self.generation).zip(self.generation.facts(self.target.file));
        let is_named = own_name.is_some_and(|(decl, own)| own.name(decl.name) == facts.name(each.name));
        self.purpose == Purpose::Rename || !is_named && !segments(&import.from).any(is_part)
    }

    /// The value in front of a name, if it has to be a module to give one of the targets.
    fn wanted_module(&self, facts: &FileFacts, each: &Use) -> Option<TermId> {
        let Place::Member(of) = each.place else { return None };
        // An export without a name of its own is a member of the exports. Untyped code can use their object as well.
        let has_object = self.generation.facts(self.target.file).is_none_or(|own| own.is_untyped);
        let is_of_type = |decl: &&Decl| decl.flags.has(Flags::MEMBER) && (has_object || decl.container != EXPORTS_PATH);
        let has_member = self.unlike.iter().any(is_of_type);
        (!has_member && !self.is_global && facts.rules().has_module_values).then_some(of)
    }

    /// Whether the unknown value in front of a name cannot be a module that gives one of the targets out by it. Only the
    /// type of the value may be unknown, not where it comes from.
    fn is_no_module(&self, file: FileId, facts: &FileFacts, id: UseId) -> bool {
        let Some(of) = self.wanted_module(facts, &facts.uses[id]) else { return false };
        // Untyped code can pass a loaded module on to anywhere.
        let near = self.near_loads.get_or_init(|| near_open_loads(self.generation, facts.language.family()));
        if near.contains(&file) || facts.is_untyped && !near.is_empty() {
            return false;
        }
        // `({ name }) => name` takes a parameter apart.
        let is_parameter = |role: &Use| matches!(role.place, Place::Declaration(decl) if facts.decls[decl].flags.has(Flags::PARAMETER));
        if !roles(facts, id).iter().any(is_parameter) && !self.is_followed(file, of, false, 0) {
            return false;
        }
        let name = facts.name(facts.uses[id].name);
        let known = self.in_values.borrow().get(&name).copied();
        !known.unwrap_or_else(|| {
            let is_in = can_be_in_a_value(self.generation, &self.targets, name, self.threads);
            self.in_values.borrow_mut().insert(name, is_in);
            is_in
        })
    }

    /// Whether everything that a value is made of is declared here or comes from outside, and nothing of it is a module.
    /// With `is_passed` it is made of whatever a caller passes.
    fn is_followed(&self, file: FileId, value: TermId, is_passed: bool, depth: u32) -> bool {
        const MAX_DEPTH: u32 = 16;
        let Some((facts, results)) = self.generation.facts(file).zip(self.generation.results(file)) else {
            return false;
        };
        if depth >= MAX_DEPTH {
            return false;
        }
        let inside = |value: TermId| self.is_followed(file, value, is_passed, depth + 1);
        match facts.terms[value] {
            Term::Unknown => is_passed,
            Term::Name(id) => match results.uses[id.index()] {
                Resolution::External => true,
                Resolution::Module(_) => false,
                Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_) => {
                    let is_followed = |each: Declared| {
                        let Some(them) = self.generation.facts(each.file) else { return false };
                        let decl = &them.decls[each.decl];
                        let is_parameter = decl.flags.has(Flags::PARAMETER);
                        match decl.typing {
                            Typing::Written(_) => true,
                            Typing::Value(value) => self.is_followed(each.file, value, is_parameter, depth + 1),
                            Typing::Unknown => {
                                is_parameter || decl.kind != DeclKind::Variable || decl.signature.is_some()
                            }
                        }
                    };
                    Declared::all(self.generation, file, results, id).all(is_followed)
                }
                _ => matches!(facts.uses[id].place, Place::Member(of) if inside(of)),
            },
            Term::Call { callee: of, .. }
            | Term::Applied { base: of, .. }
            | Term::Element { of, .. }
            | Term::Item { of, .. }
            | Term::Await(of)
            | Term::TypeOf(of) => inside(of),
            Term::Either(one, other) => inside(one) && inside(other),
            Term::OneOf(list) => facts.list(list).iter().all(|each| inside(*each)),
            Term::This { .. }
            | Term::Literal(_)
            | Term::Construct(_)
            | Term::Cast(_)
            | Term::Function(_)
            | Term::Inline(_)
            | Term::Sequence(_) => true,
            _ => false,
        }
    }

    /// Whether code in a file can have a value of one of the types that declare the targets. A type comes with what the file
    /// imports, but untyped code can get any value, and a form that nobody understands can be an import.
    fn is_seen_from(&self, file: FileId, facts: &FileFacts) -> bool {
        let is_open = |(_, each): (UseId, &Use)| each.place == Place::Unplaced;
        if facts.is_untyped || !facts.errors.is_empty() || facts.uses.iter().any(is_open) {
            return true;
        }
        let seeing = self.seeing.get_or_init(|| files_that_see(self.generation, &self.targets));
        seeing.as_ref().is_none_or(|seeing| seeing.contains(&file))
    }

    /// Whether the place of a name without a target proves that the declaration is not meant. Only proof keeps the name
    /// from being a doubt.
    fn is_ruled_out(&self, decl: &Decl, file: FileId, facts: &FileFacts, each: &Use) -> bool {
        let is_member = decl.flags.has(Flags::MEMBER);
        let has_no_role = each.place == Place::Unplaced;
        if is_inner(decl) {
            // The scopes of its own file find an inner declaration, unless a name in them is not understood, or the use is
            // a key that means this variable if it is no field.
            let is_key = match (each.place, each.lexical) {
                (Place::KeyOrName(_), Lexical::Local(id)) => self.targets.contains(&Declared { file, decl: id }),
                _ => false,
            };
            let is_open = has_no_role || each.lexical == Lexical::Unsure || is_key;
            return !is_open || !self.is_in_scope(decl, file, facts, each);
        }
        if has_no_role {
            return false;
        }
        let rules = facts.rules();
        if !decl.meaning.overlaps(each.usage.meaning(rules)) {
            return true;
        }
        let is_hidden = rules.hides_unexported && !is_member && !decl.flags.has(Flags::EXPORTED);
        // What a module exports is a member of the module and of no type.
        let is_of_type = is_member && decl.container != EXPORTS_PATH;
        let is_unseen = || is_of_type && rules.has_module_values && !self.is_seen_from(file, facts);
        match each.place {
            // Whatever stands before the dot can be a module as a whole, from `await import("./other")`, or the global
            // object.
            Place::Member(_) => {
                is_hidden && !self.is_global || !self.public.contains(&facts.name(each.name)) || is_unseen()
            }
            Place::Key(_) => !is_of_type || is_unseen(),
            // An import that finds nothing asked for a name that the module does not export.
            Place::Import(_) | Place::ImportAlias(_) | Place::ReExport(_) => is_hidden,
            Place::Bare if rules.hides_unexported && matches!(each.lexical, Lexical::Import(_)) => is_hidden,
            Place::Bare => is_member,
            _ => false,
        }
    }

    fn is_in_scope(&self, decl: &Decl, file: FileId, facts: &FileFacts, each: &Use) -> bool {
        file == self.target.file && facts.scopes[decl.scope].span.contains(each.span)
    }

    /// `{ name }` is one token with two meanings, and a preview can spell out both. An embedded field always has the name
    /// of its type, so there it cannot, unless the field is renamed with the type.
    fn other_name(&self, file: FileId, facts: &FileFacts, id: UseId) -> Option<OtherName> {
        let place = facts.uses[id].place;
        let own = is_property(facts, place);
        let is_other = |each: &&Use| {
            // Two declarations of one token are renamed together, and so is what stands in the targets.
            let is_renamed = match (each.place, place) {
                (Place::Declaration(_), Place::Declaration(_)) => true,
                (Place::Declaration(decl), _) | (_, Place::Declaration(decl)) => {
                    facts.decls[decl].flags.has(Flags::EMBEDDED) && self.targets.contains(&Declared { file, decl })
                }
                _ => false,
            };
            is_property(facts, each.place) != own && !is_renamed
        };
        let roles = roles(facts, id).iter();
        let is_tied =
            |each: &Use| matches!(each.place, Place::Declaration(decl) if facts.decls[decl].flags.has(Flags::EMBEDDED));
        roles.clone().find(is_other)?;
        Some(if roles.into_iter().any(is_tied) { OtherName::Tied } else { OtherName::Shorthand })
    }
}

/// Whether a name at a place is the one of a property.
fn is_property(facts: &FileFacts, place: Place) -> bool {
    match place {
        Place::Member(_) | Place::Key(_) | Place::KeyOrName(_) => true,
        Place::Declaration(decl) => facts.decls[decl].flags.has(Flags::MEMBER),
        _ => false,
    }
}

/// All roles of the token of a use. `{ name }` for a value of a known type has three.
pub(super) fn roles(facts: &FileFacts, id: UseId) -> &[Use] {
    let (before, from) = facts.uses.as_slice().split_at(id.index());
    let is_one = |each: &&Use| each.span == from[0].span;
    let first = before.len() - before.iter().rev().take_while(is_one).count();
    let last = before.len() + from.iter().take_while(is_one).count();
    &facts.uses.as_slice()[first..last]
}

/// Whether a use is the `name` in `module.exports = { name }`, which others go on to find under the same name.
fn is_exported_key(facts: &FileFacts, id: UseId) -> bool {
    let is_key =
        |role: &Use| matches!(role.place, Place::Declaration(decl) if facts.decls[decl].container == EXPORTS_PATH);
    facts.uses[id].place == Place::Bare && roles(facts, id).iter().any(is_key)
}

/// What else the token of a use stands for.
enum OtherName {
    /// Something that always has the same name.
    Tied,
    /// A property or a variable, which the longer form names apart: `{ name: name }`.
    Shorthand,
}

/// Whether several declarations of one name make one thing, whose uses belong to all of them. Others only collide.
fn adds_up(decl: &Decl) -> bool {
    matches!(decl.kind, DeclKind::Interface | DeclKind::Namespace | DeclKind::Enum)
        || decl.flags.has(Flags::STRUCTURAL)
        || decl.flags.has(Flags::SIGNATURE)
}
