//! Which files have to do with a name or with a module, for questions that start at a declaration and ask who uses it.
//!
//! Each file says so itself, in its facts and in where its imports lead. So nobody makes the index before somebody asks,
//! and from then on an update only looks at the files that changed.

use std::collections::HashMap;
use std::sync::Arc;

use super::facts::{ExportTarget, Family, FileFacts, Flags, ImportKind, WHOLE};
use super::name::{hash_of, HashedMap, Name};
use super::parallel;
use super::resolve::{ImportResults, ImportTarget};
use super::tables::{FileId, FileIndex, KeyHash, Moves, UnitId};
use super::work::{count, Work};

/// What a file can have to do with something.
#[derive(Clone, Copy, Debug, Hash)]
pub(crate) enum About<'a> {
    /// It has a name that can mean something there that other files see as well.
    Name(Name),
    /// One of its imports or exports gives what has the name another one.
    Renames(Name),
    /// It belongs to the family, and nobody could read it.
    Unread(Family),
    /// It belongs to the family, and only a skim of its text was possible.
    Opaque(Family),
    /// It belongs to the family, and some of its bytes were no text and got replaced.
    Replaced(Family),
    /// It imports something from the module.
    Takes(FileId),
    /// It names the module and imports nothing: `import "./module"`, `declare module "./module"`.
    Runs(FileId),
    /// It imports the module as a whole under a name: `import * as module`.
    Holds(FileId),
    /// It gives a name of its own to the one value of the module: `import name from "./module"`.
    TakesValue(FileId),
    /// It loads the module as a value that nobody follows: `import("./module")`.
    Loads(FileId),
    /// It exports something of the module.
    PassesOn(FileId),
    /// `export * from "./module"`
    PassesOnAll(FileId),
    /// It exports the module as a whole under a name: `export * as module`.
    HandsOut(FileId),
    /// It imports something under a specifier that leads to no file.
    TakesFromOutside(&'a str),
    /// One of its types supplies member names for a computed name or lookup.
    Derives(Family),
    /// It belongs to the family, and one of its classes has a base that is made when the code runs.
    Makes(Family),
    /// It belongs to the family, and one of its imports leads nowhere.
    Misses(Family),
    /// It imports code that was found but not read by this engine.
    Reaches(Family),
    /// The same for an import that finds no package, while a relative path at least says where it leads.
    Strays(Family),
    /// It has the word in a text that no rule took, where it can name anything.
    Lost(Name),
    /// It belongs to the family, and the usual build leaves a part of it out.
    LeavesOut(Family),
    /// It belongs to the family, and has a form that nobody understands, which can be an import or give something away.
    Unclear(Family),
    /// It belongs to the family, and gives others something without an import ([`FileFacts::shares`]).
    Shares(Family),
}

impl From<About<'_>> for KeyHash {
    fn from(about: About) -> Self {
        // Most keys are names, which are hashes already.
        if let About::Name(name) = about {
            Self(name.0)
        } else {
            Self(hash_of(about))
        }
    }
}

/// All that decides what a file has to do with anything.
#[derive(Clone)]
pub(crate) struct Source {
    pub family: Family,
    /// Without their details, or nothing for a file that nobody could read.
    pub facts: Option<Arc<FileFacts>>,
    /// See [`said`].
    pub said: Arc<[KeyHash]>,
    /// Where its imports lead, if the clauses of its family say more than its names do.
    pub leads: Option<Arc<ImportResults>>,
    pub is_utf8: bool,
}

impl Source {
    /// Sorted, each key once.
    fn keys(&self) -> Vec<KeyHash> {
        let Some(facts) = &self.facts else { return vec![About::Unread(self.family).into()] };
        let mut keys = self.said.to_vec();
        if !self.is_utf8 {
            // Where bytes were replaced, any name can have stood.
            keys.extend(facts.names.iter().map(|(_, name)| KeyHash::from(About::Name(name))));
            keys.push(About::Replaced(self.family).into());
        }
        if let Some(leads) = &self.leads {
            if facts.rules().renames_imports || facts.rules().takes_text {
                keys.extend(renamed_in_clauses(facts, leads).map(|(known, ..)| KeyHash::from(About::Renames(known))));
                clauses(facts, leads, |about| keys.push(about.into()));
            }
            let mut targets = leads.targets.iter().chain(leads.exports.iter().flatten());
            let is_lost = targets.any(|target| *target == ImportTarget::Missing);
            keys.extend(is_lost.then(|| KeyHash::from(About::Misses(self.family))));
            keys.extend((!leads.reached.is_empty()).then(|| KeyHash::from(About::Reaches(self.family))));
        }
        keys.sort_unstable();
        keys.dedup();
        keys
    }
}

/// What the details of a file have to do with anything, worked out while they are at hand. So the first question about
/// uses need not read those of the whole project.
pub(crate) fn said(facts: &FileFacts) -> Arc<[KeyHash]> {
    let family = facts.language.family();
    let mut keys: Vec<_> = names(facts).map(|name| KeyHash::from(About::Name(name))).collect();
    let mut lost = facts.uses.iter().filter(|(_, each)| each.is_unplaced()).peekable();
    keys.extend(lost.peek().map(|_| KeyHash::from(About::Unclear(family))));
    let mut leaves_out = false;
    for (_, each) in lost {
        leaves_out |= each.is_unplaced_use();
        keys.push(KeyHash::from(About::Lost(facts.name(each.name))));
    }
    if leaves_out && facts.rules().symbols.is_some() {
        keys.push(KeyHash::from(About::LeavesOut(family)));
    }
    keys.extend(facts.shares.then(|| KeyHash::from(About::Shares(family))));
    keys.extend(facts.is_opaque.then(|| KeyHash::from(About::Opaque(family))));
    keys.extend((!facts.derived.is_empty()).then(|| KeyHash::from(About::Derives(family))));
    keys.extend(facts.made_bases().next().map(|_| KeyHash::from(About::Makes(family))));
    keys.extend(renamed_by_itself(facts).map(|(known, ..)| KeyHash::from(About::Renames(known))));
    keys.into()
}

/// The names that a question about a declaration in another file has to look at here.
fn names(facts: &FileFacts) -> impl Iterator<Item = Name> + use<'_> {
    count(Work::NamesSeen, facts.names.len());
    count(Work::UsesSeen, facts.uses.len());
    let mut is_open = vec![false; facts.names.len()];
    for (_, each) in facts.uses.iter() {
        is_open[each.name.index()] |= !facts.is_confined(each);
    }
    let quoted = facts.quotes.iter().map(|(name, _)| name).chain(facts.use_names.iter().map(|(_, name)| name));
    for name in facts.documented.iter().map(|(name, _)| name).chain(quoted) {
        is_open[name.index()] = true;
    }
    facts.names.iter().filter(move |(id, _)| is_open[id.index()]).map(|(_, name)| name)
}

/// The names that the imports and exports of a file give to what has another one: the name, the new one, and whether it
/// is for other files. An import that takes the one value of a module spells no name for it. The module tells what it is
/// ([`About::TakesValue`]), so it is only among these if that module cannot be found.
pub(crate) fn renames<'f>(
    facts: &'f FileFacts,
    leads: &'f ImportResults,
) -> impl Iterator<Item = (Name, Name, bool)> + use<'f> {
    renamed_in_clauses(facts, leads).chain(renamed_by_itself(facts))
}

/// Those of declarations that no clause names: `exports.other = function name() {}` and `using other = Kit.name;`.
fn renamed_by_itself(facts: &FileFacts) -> impl Iterator<Item = (Name, Name, bool)> + use<'_> {
    let own = facts.exports.iter().filter_map(|(_, export)| {
        let ExportTarget::Own(decl) = export.target else { return None };
        Some((facts.name(facts.decls[decl].name), facts.name(export.name?), true))
    });
    let others = facts.decls.iter().filter_map(|(_, decl)| {
        let name = facts.uses[facts.stands_for(decl)?].name;
        Some((facts.name(name), facts.name(decl.name), !decl.flags.has(Flags::REPLACED)))
    });
    own.filter(|(known, given, _)| known != given).chain(others)
}

/// Those that a clause gives, which needs no details of the file.
fn renamed_in_clauses<'f>(
    facts: &'f FileFacts,
    leads: &'f ImportResults,
) -> impl Iterator<Item = (Name, Name, bool)> + use<'f> {
    let (default, whole) = (Name::new("default"), Name::new(WHOLE));
    let imported = facts.imports.iter().filter_map(move |(id, import)| {
        // A path to a file that is not there says nothing about whom it is missed for.
        let is_lost = !import.from.starts_with('.') && leads.targets[id.index()] == ImportTarget::Missing;
        let known = match import.kind {
            ImportKind::Named(name) => facts.name(name),
            ImportKind::Default if is_lost => default,
            ImportKind::Whole if is_lost => whole,
            _ => return None,
        };
        // Without clauses, a file gives away whatever it has.
        Some((known, facts.name(import.local?), facts.rules().exported.is_none()))
    });
    let exported = facts.exports.iter().filter_map(|(_, export)| {
        let known = match &export.target {
            ExportTarget::Local(name) | ExportTarget::From { imported: name, .. } => *name,
            _ => return None,
        };
        Some((facts.name(known), facts.name(export.name?), true))
    });
    count(Work::ClausesSeen, facts.imports.len() + facts.exports.len());
    imported.chain(exported).filter(|(known, given, _)| known != given)
}

/// What the import and export clauses of a file have to do with modules.
fn clauses(facts: &FileFacts, leads: &ImportResults, mut add: impl FnMut(About)) {
    let family = facts.language.family();
    let is_stray = |target: ImportTarget, from: &str| target == ImportTarget::Missing && !from.starts_with('.');
    for (id, import) in facts.imports.iter() {
        let is_effect = matches!(import.kind, ImportKind::Effect | ImportKind::Around);
        for target in leads.targets_of(id) {
            if is_stray(target, &import.from) {
                add(About::Strays(family));
            }
            let ImportTarget::File(module) = target else {
                if !is_effect {
                    add(About::TakesFromOutside(&import.from));
                }
                continue;
            };
            add(if is_effect { About::Runs(module) } else { About::Takes(module) });
            match import.kind {
                ImportKind::Namespace => add(About::Holds(module)),
                ImportKind::Default => add(About::TakesValue(module)),
                ImportKind::Whole => {
                    add(About::Holds(module));
                    add(About::TakesValue(module));
                }
                ImportKind::Dynamic => add(About::Loads(module)),
                _ => {}
            }
        }
    }
    for (_, module) in &leads.holds {
        add(About::Takes(*module));
        add(About::Holds(*module));
    }
    if facts.exports.len() == 0 {
        return;
    }
    let bound: HashMap<_, _> = facts.imports.iter().map(|(id, import)| (import.local, id)).collect();
    for (id, export) in facts.exports.iter() {
        let mut pass_on = |target: ImportTarget, is_whole: bool| {
            let ImportTarget::File(module) = target else { return };
            add(About::PassesOn(module));
            if matches!(export.target, ExportTarget::Star { .. }) {
                add(About::PassesOnAll(module));
            }
            if is_whole {
                add(About::HandsOut(module));
            }
        };
        let (from, is_whole) = match &export.target {
            ExportTarget::Local(name) => {
                let Some(import) = bound.get(&Some(*name)) else { continue };
                let is_whole = matches!(facts.imports[*import].kind, ImportKind::Namespace | ImportKind::Whole);
                leads.targets_of(*import).for_each(|target| pass_on(target, is_whole));
                continue;
            }
            ExportTarget::From { from, imported } => (from, facts.text(*imported) == WHOLE),
            ExportTarget::Namespace { from } => (from, true),
            ExportTarget::Star { from } => (from, false),
            ExportTarget::Own(_) | ExportTarget::Open => continue,
        };
        leads.exports_of(id).for_each(|target| pass_on(target, is_whole));
        if leads.exports_of(id).any(|target| is_stray(target, from)) {
            add(About::Strays(family));
        }
    }
}

/// The index after some files changed, from the sorted keys that each of them had and has.
fn updated(mut index: FileIndex, files: impl IntoIterator<Item = (FileId, Vec<KeyHash>, Vec<KeyHash>)>) -> FileIndex {
    let mut moves = Moves::default();
    for (file, was, is) in files {
        for (keys, others, joins) in [(&was, &is, false), (&is, &was, true)] {
            for key in keys.iter().filter(|key| others.binary_search(key).is_err()) {
                index.turn(*key, file, joins, &mut moves);
            }
        }
    }
    index.finish(moves, |file| file);
    index
}

/// The index of one generation.
pub(crate) struct Mentions {
    index: FileIndex,
    /// The place of each listed file in the project's order, by its number.
    places: Vec<u32>,
}

impl Mentions {
    /// The files that have to do with one of these, in the project's order.
    pub(crate) fn of<'a>(&self, abouts: impl IntoIterator<Item = About<'a>>) -> Vec<FileId> {
        let found = abouts.into_iter().flat_map(|about| self.index.files(about.into()));
        let mut files = found.inspect(|_| count(Work::FilesSeen, 1)).copied().collect();
        self.sort(&mut files);
        files
    }

    /// Puts files into the project's order, each once.
    pub(crate) fn sort(&self, files: &mut Vec<FileId>) {
        files.sort_unstable_by_key(|file| self.places[file.index()]);
        files.dedup();
    }

    #[cfg(test)]
    pub(crate) fn bytes(&self) -> usize {
        self.index.bytes() + size_of_val(&self.places[..])
    }
}

/// Which units import from which. Only a file with replaced bytes makes anybody ask, so no update keeps this.
#[derive(Default)]
pub(crate) struct Importers {
    pub of: HashMap<Option<UnitId>, Vec<Option<UnitId>>>,
    /// Those with an import that leads nowhere, and so could lead to any unit.
    pub anywhere: Vec<Option<UnitId>>,
}

impl Importers {
    /// `leads` tells where the imports and exports of a file lead, and `unit` to which unit a file belongs.
    pub(crate) fn new<'g>(
        listed: &[FileId],
        leads: impl Fn(FileId) -> Option<&'g Arc<ImportResults>>,
        unit: impl Fn(FileId) -> Option<UnitId>,
    ) -> Self {
        let mut importers = Self::default();
        for &file in listed {
            let Some(leads) = leads(file) else { continue };
            count(Work::ClausesSeen, leads.targets.len() + leads.exports.len());
            let others = leads.other_targets.iter().map(|(_, other)| other);
            let others = others.chain(leads.other_exports.iter().map(|(_, other)| other));
            for lead in leads.targets.iter().chain(leads.exports.iter().flatten()).chain(others) {
                match lead {
                    ImportTarget::File(to) => importers.of.entry(unit(*to)).or_default().push(unit(file)),
                    ImportTarget::Missing => importers.anywhere.push(unit(file)),
                    ImportTarget::Outside | ImportTarget::Directory(_) => {}
                }
            }
        }
        importers
    }
}

/// What the next generation takes over: the index as it last was, and the files that changed since, as they were then.
#[derive(Clone)]
pub(crate) struct Outdated {
    index: FileIndex,
    pub files: HashedMap<FileId, Option<Source>>,
}

impl From<&Mentions> for Outdated {
    fn from(mentions: &Mentions) -> Self {
        Self { index: mentions.index.clone(), files: HashedMap::default() }
    }
}

impl Mentions {
    /// `source` tells what a file is now.
    pub(crate) fn new(
        outdated: Option<&Outdated>,
        listed: &[FileId],
        source: impl Fn(FileId) -> Option<Source> + Sync,
        threads: usize,
    ) -> Self {
        let keys = |source: Option<&Source>| source.map_or_else(Vec::new, Source::keys);
        let index = match outdated {
            Some(Outdated { index, files }) => updated(
                index.clone(),
                files.iter().map(|(file, was)| (*file, keys(was.as_ref()), keys(source(*file).as_ref()))),
            ),
            None => {
                let threads = parallel::threads_for(listed.len(), threads);
                let all = parallel::map(listed, threads, |file| (*file, Vec::new(), keys(source(*file).as_ref())));
                updated(FileIndex::default(), all)
            }
        };
        let last = listed.iter().map(|file| file.index() + 1).max().unwrap_or(0);
        let mut places = vec![0; last];
        for (place, file) in listed.iter().enumerate() {
            places[file.index()] = place as u32;
        }
        Self { index, places }
    }
}
