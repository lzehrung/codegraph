//! Every use of a declaration, every place that keeps the list from being called complete, and whatever stands against
//! a new name although the list is complete. The last two are different questions.

use std::collections::{HashMap, HashSet};

use super::parts::may_be_part;
use super::renames::obstacles;
use super::{is_type, Declared, How, Through};
use crate::engine::facts::{
    is_inner, Decl, DeclId, DeclKind, Export, ExportTarget, FileFacts, Flags, ImportKind, Lexical, Place, Use, UseId,
    EXPORTS_PATH, WHOLE,
};
use crate::engine::generation::Generation;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::{ImportTarget, Reason, Set};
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
    let mut found = References::default();
    let Some(facts) = generation.facts(target.file) else { return found };
    found.twins = (facts.rules().twins)(generation, target, purpose);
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
        let is_renamed_back = spellings(generation, name, &mut known_as, &mut public);
        found.doubts.extend(unfollowed(generation, target.file, &decls, false));
        // Code can take a name unseen from a module that is loaded as a value. Whoever spells it is a doubt already.
        found.obstacles.extend(unfollowed(generation, target.file, &decls, true));
        let linked = Doubt { kind: DoubtKind::Linked, file: target.file, at: None };
        found.obstacles.extend(is_renamed_back.then_some(linked));
    }
    if purpose == Purpose::Rename {
        found.obstacles.extend(obstacles(generation, &targets, threads));
    }
    let mentions = |file: &FileId| {
        let other = generation.facts(*file).filter(|other| other.language.family() == family);
        other.is_some_and(|other| {
            let mut names = other.names.iter().inspect(|_| count(Work::NamesSeen, 1));
            names.any(|(_, text)| known_as.contains(&text.name))
        })
    };
    let files: Vec<_> = match one_file {
        true => vec![target.file],
        false => generation.listed().iter().copied().filter(mentions).collect(),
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
    let search = Search { generation, purpose, targets, unlike, name, known_as, public, target, is_global };
    for &file in &files {
        search.collect(file, &mut found);
    }
    if purpose == Purpose::Rename {
        found.obstacles.extend((facts.rules().parted)(generation, &search.targets, &files, threads));
    }
    if !one_file {
        let unreadable = |file: &&FileId| {
            let each = generation.file(**file);
            each.language.is_some_and(|language| language.family() == family) && each.facts.is_none()
        };
        let doubt = |file: &FileId| Doubt { kind: DoubtKind::UnreadableFile, file: *file, at: None };
        count(Work::FilesSeen, generation.listed().len());
        found.doubts.extend(generation.listed().iter().filter(unreadable).map(doubt));
    }
    // Where bytes were replaced, the name itself can have stood, so there its spelling says nothing about a file.
    let is_replaced = |file: &&FileId| {
        let each = generation.file(**file);
        !each.is_utf8 && each.facts.as_ref().is_some_and(|facts| facts.language.family() == family)
    };
    let replaced: Vec<_> = generation.listed().iter().filter(is_replaced).copied().collect();
    if !replaced.is_empty() {
        let can_see = units_that_see(generation, target.file, &decls);
        let is_near = |file: &FileId| match one_file {
            true => *file == target.file,
            false => files.contains(file) || is_global || can_see.contains(&generation.unit(*file)),
        };
        let near = replaced.into_iter().filter(is_near);
        found.doubts.extend(near.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
    }
    if purpose == Purpose::Read {
        found.obstacles.clear();
    }
    found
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
    let mut importers = HashMap::<Option<UnitId>, Vec<Option<UnitId>>>::new();
    for &file in generation.listed() {
        let Some(leads) = generation.imports(file) else { continue };
        count(Work::ClausesSeen, leads.targets.len() + leads.exports.len());
        for lead in leads.targets.iter().chain(leads.exports.iter().flatten()) {
            let to = match lead {
                ImportTarget::File(to) => generation.unit(*to),
                ImportTarget::Missing => own,
                ImportTarget::Outside => continue,
            };
            importers.entry(to).or_default().push(generation.unit(file));
        }
    }
    let mut open = vec![own];
    while let Some(unit) = open.pop() {
        open.extend(importers.get(&unit).into_iter().flatten().filter(|unit| units.insert(**unit)));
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
    // What `export = value` gives to `import * as value from` depends on the compiler's options.
    let hands_out_one = own.exports.iter().any(|(_, export)| export.name.is_some_and(|name| own.text(name) == WHOLE));
    let is_open = |kind| match kind {
        ImportKind::Dynamic => as_value,
        ImportKind::Namespace => hands_out_one && !as_value,
        _ => false,
    };
    let is_star = |export: &Export| !as_value && matches!(export.target, ExportTarget::Star { .. });
    let starred = ways_out(generation, module, is_star);
    let leads_there = |file: &&FileId| {
        let Some((facts, leads)) = generation.facts(**file).zip(generation.imports(**file)) else { return false };
        count(Work::ClausesSeen, facts.imports.len() + facts.exports.len());
        let mut loads = facts.imports.iter().filter(|(_, import)| is_open(import.kind));
        // Behind `export * from "./missing"` could be the same name, and then nobody gets either.
        let mut stars = facts.exports.iter().filter(|(_, export)| starred.contains(*file) && is_star(export));
        loads.any(|(id, _)| leads.targets[id.index()] == ImportTarget::File(module))
            || stars.any(|(id, _)| leads.exports[id.index()] == Some(ImportTarget::Missing))
    };
    let files = generation.listed().iter().filter(leads_there);
    files.map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file: *file, at: None }).collect()
}

/// The modules from which others can take a name of `module`: itself, and step by step those that export from one of
/// them in a way that `counts`.
pub(super) fn ways_out(generation: &Generation, module: FileId, counts: impl Fn(&Export) -> bool) -> HashSet<FileId> {
    let mut takers = HashMap::<FileId, Vec<FileId>>::new();
    for &file in generation.listed() {
        let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
        count(Work::ClausesSeen, facts.imports.len() + facts.exports.len());
        let mut exports = facts.exports.iter().filter(|(_, export)| counts(export)).peekable();
        if exports.peek().is_none() {
            continue;
        }
        let imports = facts.imports.iter().map(|(id, import)| (import.local, leads.targets[id.index()]));
        let imported: HashMap<_, _> = imports.collect();
        for (id, export) in exports {
            let lead = match export.target {
                ExportTarget::Local(name) => imported.get(&Some(name)).copied(),
                _ => leads.exports[id.index()],
            };
            if let Some(ImportTarget::File(from)) = lead {
                takers.entry(from).or_default().push(file);
            }
        }
    }
    let mut ways = HashSet::from([module]);
    let mut open = vec![module];
    while let Some(from) = open.pop() {
        open.extend(takers.get(&from).into_iter().flatten().filter(|file| ways.insert(**file)));
    }
    ways
}

/// Adds the names that ECMAScript imports and exports give a declaration on its way, and to `public` those that exports
/// give it. Returns whether one of them gets back to its own name, so that an equal spelling no longer means the same
/// name.
fn spellings(generation: &Generation, own: Name, names: &mut HashedSet<Name>, public: &mut HashedSet<Name>) -> bool {
    let (default, whole) = (Name::new("default"), Name::new(WHOLE));
    // `import value from` takes the one value that a module exports in place of names.
    let mut given = vec![(whole, default, true)];
    let files = generation.listed().iter().filter_map(|file| generation.facts(*file).zip(generation.imports(*file)));
    for (file, leads) in files {
        count(Work::ClausesSeen, file.imports.len() + file.exports.len());
        let imported = file.imports.iter().filter_map(|(id, import)| {
            // Without a name, a module that is not there says nothing about whom it is missed for.
            let is_nowhere = import.from.starts_with('.') && leads.targets[id.index()] == ImportTarget::Missing;
            let known = match import.kind {
                ImportKind::Named(name) => file.name(name),
                ImportKind::Default if !is_nowhere => default,
                ImportKind::Whole if !is_nowhere => whole,
                _ => return None,
            };
            Some((known, file.name(import.local?), false))
        });
        let exported = file.exports.iter().filter_map(|(_, export)| {
            let known = match &export.target {
                ExportTarget::Local(name) | ExportTarget::From { imported: name, .. } => *name,
                ExportTarget::Own(decl) => file.decls[*decl].name,
                _ => return None,
            };
            Some((file.name(known), file.name(export.name?), true))
        });
        given.extend(imported.chain(exported).filter(|(from, to, _)| from != to));
    }
    given.sort_unstable_by_key(|(from, ..)| *from);
    let mut is_renamed_back = false;
    let mut open = vec![own];
    while let Some(name) = open.pop() {
        let first = given.partition_point(|(from, ..)| *from < name);
        for (_, to, is_public) in given[first..].iter().take_while(|(from, ..)| *from == name) {
            is_renamed_back |= *is_public && *to == own;
            if *is_public {
                public.insert(*to);
            }
            if names.insert(*to) {
                open.push(*to);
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
}

impl Search<'_> {
    fn collect(&self, file: FileId, found: &mut References) {
        let (Some(facts), Some(results)) = (self.generation.facts(file), self.generation.results(file)) else { return };
        count(Work::UsesSeen, facts.uses.len());
        let spelled = |each: &Use| facts.name(each.name);
        let mut named = facts.uses.iter().filter(|(_, each)| self.known_as.contains(&spelled(each)));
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
