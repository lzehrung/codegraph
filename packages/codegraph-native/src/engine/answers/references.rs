//! Every use of a declaration, every place that keeps the list from being called complete, and whatever stands against
//! a new name although the list is complete. The last two are different questions.

use std::collections::HashSet;

use super::parts::may_be_part;
use super::renames::{new_name_obstacle, obstacles};
use super::{is_type, qualifier, Declared, How, Through};
use crate::engine::facts::{
    is_inner, Decl, DeclId, DeclKind, ExportTarget, FileFacts, Flags, ImportId, ImportKind, Lexical, Place, Term, Use,
    UseId, EXPORTS_PATH, WHOLE,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::{renames, About};
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::resolve::{Given, ImportTarget, Module, Modules, Reason, Resolution, Set};
use crate::engine::tables::{FileId, UnitId};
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
    /// A member can be needed by key or by structure where nothing spells it: `keyof`, `object[key]`, an assignment.
    Member,
    /// A comment that the compiler reads as code has the name.
    Documented,
    /// The module of the declaration is used as a value, which makes its names members.
    HandedOn,
    /// Another package uses the declaration, and could not see it under the new name.
    Hidden,
    /// Another type is one with the type of a member as long as both write the same.
    Alike,
    /// The new spelling has a different binding in a scope that the rename affects.
    Collision,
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
            Self::Member => 6,
            Self::Documented => 7,
            Self::HandedOn => 8,
            Self::Hidden => 9,
            Self::Alike => 10,
            Self::Collision => 11,
            Self::OpenUse(reason) => 16 + reason as u32,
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
    found.twins = (facts.rules().twins)(generation, target, purpose);
    if purpose == Purpose::Rename && !facts.rules().rename_twins {
        if let Some(twin) = found.twins.first() {
            let at = generation.facts(twin.file).and_then(|other| other.declaring_use(twin.decl));
            found.obstacles.push(Doubt { kind: DoubtKind::Linked, file: twin.file, at });
        }
    }
    // Whoever asks for one of them asks for all: `constructor(private store: Store)` is a parameter and a field.
    let mut targets: Vec<_> = std::iter::once(target).chain(found.twins.iter().copied()).collect();
    let decls: Vec<_> = targets.iter().filter_map(|each| each.get(generation)).collect();
    let family = facts.language.family();
    let one_file = decls.iter().all(|decl| is_inner(decl));
    let is_handed_out = decls.iter().any(|decl| decl.flags.has(Flags::HANDED_OUT));
    let handed_out = Doubt { kind: DoubtKind::UnresolvedImport, file: target.file, at: None };
    found.doubts.extend(is_handed_out.then_some(handed_out));
    let name = facts.name(facts.decls[target.decl].name);
    let mut known_as = HashedSet::from_iter([name]);
    let mut public = known_as.clone();
    if facts.rules().renames_imports && !one_file {
        let modules = targets.iter().map(|each| each.file).collect();
        let is_renamed_back = spellings(generation, name, modules, &mut known_as, &mut public);
        found.doubts.extend(unfollowed(generation, target.file, &decls, false));
        // Code can take a name unseen from a module that is loaded as a value. Whoever spells it is a doubt already.
        found.obstacles.extend(unfollowed(generation, target.file, &decls, true));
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
    if purpose == Purpose::Rename && decls.iter().any(|decl| is_type(decl.kind)) {
        let (fields, others) = embedded(generation, &files, name, &targets);
        // Two structs with fields of one name and one type convert into each other, also if one names an alias.
        found.obstacles.extend(others.into_iter().filter(|_| !fields.is_empty()));
        targets.extend(fields);
    }
    let is_global = !facts.is_module && !one_file;
    let unlike = unlike(targets.iter().filter_map(|each| each.get(generation)).collect());
    let targets = targets.into_iter().collect();
    let proposed = new_name.filter(|_| facts.rules().new_name_obstacle.is_some()).map(Name::new);
    let proposed = proposed.filter(|proposed| *proposed != name);
    let search = Search { generation, purpose, targets, unlike, name, known_as, public, target, is_global, proposed };
    let mut fixed = HashedSet::default();
    let mut mentions = Vec::new();
    for &file in &files {
        search.collect(file, &mut found, &mut fixed, &mut mentions);
    }
    if !fixed.is_empty() {
        let mut kept = HashedMap::default();
        found.sites.retain(|site| {
            let Some(module) = source_module(generation, site) else { return true };
            !*kept
                .entry(module)
                .or_insert_with(|| generation.passed().keeps_spelling(generation, Given { module, name }, &fixed))
        });
    }
    if purpose == Purpose::Rename {
        let parted = facts.rules().parted.map(|parted| parted(generation, &search.targets, &files, threads));
        found.obstacles.extend(parted.into_iter().flatten());
        if let Some(name) = new_name {
            let obstacle = new_name_obstacle(generation, target, &found.sites, name, &mentions);
            found.obstacles.extend(obstacle);
        }
    }
    if !one_file {
        let unread = generation.mentions().of([About::Unread(family)]).into_iter();
        found.doubts.extend(unread.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
        if facts.rules().opaque_package_doubts {
            // A skim cannot see embedded owners or implicit interface satisfaction; keep exact witnesses where it can.
            let named: HashSet<_> =
                found.doubts.iter().filter(|each| each.kind == DoubtKind::UnreadableFile).map(|each| each.file).collect();
            let is_exported = decls.iter().any(|decl| decl.flags.has(Flags::EXPORTED));
            let unit = generation.unit(target.file);
            let opaque = generation.mentions().of([About::Opaque(family)]).into_iter();
            let visible = opaque.filter(|file| !named.contains(file) && (is_exported || generation.unit(*file) == unit));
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
    if purpose == Purpose::Read {
        found.obstacles.clear();
    }
    found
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

/// The fields that Go structs declare by embedding one of the types, whose name they take, and a doubt for each one with
/// the same name from a type that could be the same one under an alias.
fn embedded(generation: &Generation, files: &[FileId], name: Name, types: &[Declared]) -> (Vec<Declared>, Vec<Doubt>) {
    let (mut fields, mut others) = (Vec::new(), Vec::new());
    let is_alias = |each: &Declared| each.get(generation).is_some_and(|decl| decl.flags.has(Flags::ALIAS));
    for &file in files {
        let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { continue };
        count(Work::UsesSeen, facts.uses.len());
        let named = facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name);
        for (id, field) in named.filter_map(|(id, _)| Some((id, embedded_field(facts, id)?))) {
            // The token is a use of the type first.
            let written = UseId::new(id.index() - 1);
            let mut embeds = Declared::all(generation, file, results, written).peekable();
            if embeds.peek().is_some_and(|ty| types.contains(ty)) {
                fields.push(Declared { file, decl: field });
            } else if embeds.any(|ty| is_alias(&ty)) || types.iter().any(is_alias) {
                others.push(Doubt { kind: DoubtKind::Linked, file, at: Some(written) });
            }
        }
    }
    (fields, others)
}

/// The field that a token declares by embedding a type.
fn embedded_field(facts: &FileFacts, id: UseId) -> Option<DeclId> {
    let Place::Declaration(decl) = facts.uses[id].place else { return None };
    facts.decls[decl].flags.has(Flags::EMBEDDED).then_some(decl)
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
        files = mentions.of([About::Loads(module)]);
    } else {
        // What `export = value` gives to `import * as value from` depends on the compiler's options.
        if own.exports.iter().any(|(_, export)| export.name.is_some_and(|name| own.text(name) == WHOLE)) {
            files = mentions.of([About::Holds(module)]);
            files.retain(|file| binds_all_names(generation, *file, module));
        }
        // Behind `export * from "./missing"` could be the same name, and then nobody gets either.
        let starred = ways_out(generation, &[module], About::PassesOnAll);
        files.extend(starred.into_iter().filter(|file| passes_on_the_unknown(generation, *file)));
        mentions.sort(&mut files);
    }
    files.into_iter().map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file, at: None }).collect()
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
    let mut is_renamed_back = false;
    let mut open = vec![own];
    while let Some(name) = open.pop() {
        // `import value from` takes the one value that a module exports in place of names.
        let mut given = if name == whole { vec![(default, true)] } else { Vec::new() };
        for file in generation.mentions().of([About::Renames(name)]) {
            let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
            let known = renames(facts, leads).filter(|(known, ..)| *known == name);
            given.extend(known.map(|(_, given, is_public)| (given, is_public)));
        }
        if name == default || name == whole {
            let kind = if name == default { ImportKind::Default } else { ImportKind::Whole };
            let ways = ways_out(generation, &modules, About::PassesOn);
            for file in generation.mentions().of(ways.iter().map(|way| About::TakesValue(*way))) {
                let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
                count(Work::ClausesSeen, facts.imports.len());
                let is_way = |id: ImportId| {
                    let mut targets = leads.targets_of(id);
                    targets.any(|target| matches!(target, ImportTarget::File(module) if ways.contains(&module)))
                };
                let taken = facts.imports.iter().filter(|(id, import)| import.kind == kind && is_way(*id));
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
    proposed: Option<Name>,
}

impl Search<'_> {
    fn collect(
        &self,
        file: FileId,
        found: &mut References,
        fixed: &mut HashedSet<FileId>,
        mentions: &mut Vec<(FileId, UseId)>,
    ) {
        let (Some(facts), Some(results)) = (self.generation.facts(file), self.generation.results(file)) else { return };
        count(Work::UsesSeen, facts.uses.len());
        // Looking up each name once is much faster than looking up every use.
        let mut proposed = None;
        let is_known: Vec<_> = facts
            .names
            .iter()
            .map(|(id, text)| {
                if self.proposed == Some(text.name) {
                    proposed = Some(id);
                }
                self.known_as.contains(&text.name)
            })
            .collect();
        let mut named = facts.uses.iter().filter(|&(id, each)| {
            if proposed == Some(each.name) {
                mentions.push((file, id));
            }
            is_known[each.name.index()]
        });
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
        for (id, each) in named {
            let doubt = |kind| Doubt { kind, file, at: Some(id) };
            if let Place::Declaration(decl) = each.place {
                let other = &facts.decls[decl];
                let is_rival = self.is_rival(file, facts, other);
                let is_part = || may_be_part(self.generation, Declared { file, decl }, &self.targets);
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
                let is_renamed = self.purpose == Purpose::Read || self.takes_new_name(facts, each);
                // `export { name as name }`: whoever takes the name from here keeps it, although it is spelled the same.
                let is_kept = matches!(each.place, Place::ExportAlias(_)) && facts.name(each.name) == self.name;
                if !is_renamed && is_kept {
                    found.obstacles.push(doubt(DoubtKind::Linked));
                    fixed.insert(file);
                }
                let Some(reached) = meant.filter(|_| is_renamed) else { continue };
                if !matches!(each.place, Place::Declaration(_)) {
                    let how = How::of(self.generation, file, id, reached);
                    found.sites.push(Site { file, at: id, how, through: Through::of(facts, results, id) });
                }
                let is_more = results.set(id).is_some_and(|set| set.rest.is_some());
                if is_shared || is_more || self.names_two(file, facts, id) {
                    found.obstacles.push(doubt(DoubtKind::SharedToken));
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
            if is_broken || self.unlike.iter().all(|decl| self.is_ruled_out(decl, file, facts, each)) {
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
        match each.place {
            // Whatever stands before the dot can be a module as a whole, from `await import("./other")`, or the global
            // object.
            Place::Member(_) => is_hidden && !self.is_global || !self.public.contains(&facts.name(each.name)),
            Place::Key(_) => !is_member,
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

    /// `{ name }` is one token with two meanings, so a new name for one renames the other. A preview can spell out the
    /// variable in it, but not the property. In `module.exports = { name }` the property is what other files import, so
    /// there it cannot spell out the variable either. An embedded field always has the name of its type, so it is one as
    /// well, unless it is renamed with the type.
    fn names_two(&self, file: FileId, facts: &FileFacts, id: UseId) -> bool {
        let uses = facts.uses.as_slice();
        let Use { span, place, .. } = uses[id.index()];
        let is_property =
            matches!(place, Place::Member(_) | Place::Key(_) | Place::KeyOrName(_) | Place::Declaration(_));
        // Two declarations of one token are renamed together.
        let is_other = |index: usize| {
            let Some(each) = uses.get(index).filter(|each| each.span == span) else { return false };
            let both_declare = matches!((each.place, place), (Place::Declaration(_), Place::Declaration(_)));
            let field = embedded_field(facts, UseId::new(index)).or_else(|| embedded_field(facts, id));
            let is_renamed = field.is_some_and(|decl| self.targets.contains(&Declared { file, decl }));
            !is_renamed && !both_declare
        };
        let is_tied = |index: usize| match uses[index].place {
            Place::Declaration(decl) => {
                facts.decls[decl].container == EXPORTS_PATH || facts.decls[decl].flags.has(Flags::EMBEDDED)
            }
            _ => false,
        };
        let neighbours = [id.index().checked_sub(1), Some(id.index() + 1)];
        let mut others = neighbours.into_iter().flatten().filter(|index| is_other(*index));
        others.any(|other| is_property || is_tied(other))
    }
}

/// Whether several declarations of one name make one thing, whose uses belong to all of them. Others only collide.
fn adds_up(decl: &Decl) -> bool {
    matches!(decl.kind, DeclKind::Interface | DeclKind::Namespace | DeclKind::Enum)
        || decl.flags.has(Flags::STRUCTURAL)
        || decl.flags.has(Flags::SIGNATURE)
}
