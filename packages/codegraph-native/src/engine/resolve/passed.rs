//! Where the names come from that modules pass on.
//!
//! `export { name } from "./module"` passes on one name and `export * from "./module"` all of them. So a name can come a
//! long way through modules, and ways can meet, part, and lead back to where they started. [`Passed::ends`] finds where
//! they end: at the modules with a clause of their own for the name. What such a clause stands for, a type or a value,
//! is up to whoever asked.
//!
//! An end is a place that can be reached. So neither the start of a walk nor the order of the clauses makes a
//! difference, also not in a circle. All of this belongs to one generation, and is worked out when somebody asks. A file
//! that asked keeps the answer, and after an edit that changes clauses the next generation is asked again ([`News`]). So
//! nobody has to note which modules a walk went through, and nothing of an earlier state can get into an answer.

use std::collections::VecDeque;
use std::sync::{Arc, PoisonError, RwLock};

use crate::engine::facts::FileFacts;
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// A name as a module gives it to others. So far a module is a whole file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Given {
    pub module: FileId,
    pub name: Name,
}

/// What a module gives to others and has from elsewhere.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Passes {
    /// The names that it takes from another module each, sorted.
    pub names: Vec<(Name, Given)>,
    /// The modules of which it passes on all names, in the order of its clauses.
    pub all_of: Vec<FileId>,
    /// Whether it also passes on all names of something that nobody can read.
    pub is_open: bool,
    /// Whether one value holds its exports and takes in what others have: `module.exports = { ...other }`.
    pub spreads: bool,
    /// For each clause that passes on all names of another module in every build: those modules. Nothing stands for one
    /// that nobody can read.
    pub versions: Vec<Box<[Option<FileId>]>>,
}

impl Passes {
    pub(crate) const NOTHING: Self =
        Self { names: Vec::new(), all_of: Vec::new(), is_open: false, spreads: false, versions: Vec::new() };

    /// Where the module has a name from, if its only clause for the name takes it from another module.
    pub(crate) fn source(&self, name: Name) -> Option<Given> {
        let index = self.names.binary_search_by_key(&name, |(name, _)| *name).ok()?;
        Some(self.names[index].1)
    }
}

/// What a lookup may ask a generation about any module.
pub(crate) trait Modules {
    fn facts(&self, module: FileId) -> Option<&FileFacts>;
    fn passes(&self, module: FileId) -> &Passes;
    /// Whether the module has a clause for the name.
    fn exports(&self, given: Given) -> bool;
    fn passed(&self) -> &Passed;
}

/// All places where a name can come from. There are none for one that goes in a circle. Both parts follow from the clauses
/// alone, so equal clauses give equal ends, whoever asked for them and for what before.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Ends {
    /// Sorted, because they have no order.
    pub places: Arc<[End]>,
    /// The names that it has on the way. Whatever happens to other names makes no difference.
    names: Names,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum End {
    /// The module has a clause of its own for the name.
    Clause(Given),
    /// No module has one.
    Nobody(Rest),
    /// Clauses of the module lead every build to a module of its own ([`Passes::versions`]), which can have the name. What
    /// that is in all builds together, only a lookup can say.
    Versions(Given, Box<[Box<[Option<FileId>]>]>),
}

/// A few names, sorted. Nothing if there are more than anybody writes, which can then be any.
#[derive(Clone, Debug, PartialEq)]
struct Names(Option<Arc<[Name]>>);

impl Names {
    const MOST: usize = 8;

    fn add(&mut self, name: Name) {
        let Some(known) = &self.0 else { return };
        if let Err(at) = known.binary_search(&name) {
            let names = [&known[..at], &[name], &known[at..]].concat();
            self.0 = (names.len() <= Self::MOST).then(|| names.into());
        }
    }

    fn add_all(&mut self, others: &Self) {
        match &others.0 {
            Some(names) => names.iter().for_each(|name| self.add(*name)),
            None => self.0 = None,
        }
    }
}

/// What else can give a name that no clause gives.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Rest {
    /// What the last clause on the way takes in vain: `export { name } from "./module"`. Without one, only stars lead on
    /// from what was asked for.
    pub taken: Option<Given>,
    /// It passes on all names of something that nobody can read.
    pub is_open: bool,
    /// The modules with a value that takes in what others have, among those of which it passes on all names and itself.
    pub spreading: Box<[FileId]>,
}

impl Ends {
    /// What is left of the way for whoever stands behind the clause that takes a name in vain.
    fn from_there(&self, taken: Option<Given>) -> Self {
        let is_there = |end: &End| matches!(end, End::Nobody(rest) if taken.is_some() && rest.taken == taken);
        if !self.places.iter().any(is_there) {
            return self.clone();
        }
        let places = self.places.iter().map(|end| match end {
            End::Nobody(rest) if is_there(end) => End::Nobody(Rest { taken: None, ..rest.clone() }),
            other => other.clone(),
        });
        let mut places: Vec<_> = places.collect();
        places.sort_unstable();
        Self { places: places.into(), names: self.names.clone() }
    }
}

enum Step {
    End(End),
    /// A clause takes it from another module.
    Take(Given),
    /// Only this module behind the stars can have it.
    Star(FileId),
    /// It comes from each of these, which stand behind the stars, and can come from the ends.
    Fork(Vec<FileId>, Vec<End>),
}

/// The names of all modules behind the stars of one.
#[derive(Default)]
struct Behind {
    /// The nearest module with a clause of its own for a name, by the order of the stars.
    names: HashedMap<Name, FileId>,
    /// The others for names that several have.
    others: HashedMap<Name, Vec<FileId>>,
    is_open: bool,
    spreading: Vec<FileId>,
    has_versions: bool,
}

/// What is known so far about the names that modules pass on.
#[derive(Default)]
pub(crate) struct Passed {
    ends: RwLock<HashedMap<Given, Ends>>,
    /// Only for modules with several stars.
    behind: RwLock<HashedMap<FileId, Arc<Behind>>>,
}

/// What is there stays right if a thread broke off, because entries never change.
fn known<K: std::hash::Hash + Eq, V: Clone>(map: &RwLock<HashedMap<K, V>>, key: &K) -> Option<V> {
    map.read().unwrap_or_else(PoisonError::into_inner).get(key).cloned()
}

fn keep<K: std::hash::Hash + Eq, V>(map: &RwLock<HashedMap<K, V>>, entries: impl IntoIterator<Item = (K, V)>) {
    map.write().unwrap_or_else(PoisonError::into_inner).extend(entries);
}

impl Passed {
    pub(crate) fn ends(&self, modules: &dyn Modules, asked: Given) -> Ends {
        let mut places = Vec::new();
        let mut names = Names(Some(Arc::default()));
        // Up to the first fork, each place has the same ends as the one before it.
        let (mut way, mut is_forked) = (Vec::new(), false);
        let mut seen = HashedMap::default();
        // What the stars behind a clause, or behind the place asked for, leave of a name that nobody there has.
        let mut in_vain = HashedMap::<Given, Rest>::default();
        // Each place with what the last clause before it takes.
        let mut open = vec![(asked, None)];
        while let Some((at, taken)) = open.pop() {
            count(Work::ClausesSeen, 1);
            let number = seen.len();
            let clause = taken.unwrap_or(asked);
            if let Some((first, other)) = seen.get(&at) {
                // Who stands in a circle has all of it before him, also what the way came through earlier.
                let circle = way.split_off(way.len().min(first + 1));
                circle.iter().for_each(|(at, _): &(Given, _)| names.add(at.name));
                // The stars behind two clauses can meet, and then both take the name in vain.
                if let Some(rest) = in_vain.get(other).filter(|_| *other != clause).cloned() {
                    places.push(End::Nobody(Rest { taken, ..rest.clone() }));
                    in_vain.insert(clause, rest);
                }
                continue;
            }
            seen.insert(at, (number, clause));
            let mut end_from_here = |end| match end {
                End::Nobody(rest) if rest.taken.is_none() => {
                    in_vain.insert(clause, rest.clone());
                    End::Nobody(Rest { taken, ..rest })
                }
                other => other,
            };
            if let Some(known) = known(&self.ends, &at) {
                if at == asked {
                    return known;
                }
                places.extend(known.places.iter().cloned().map(&mut end_from_here));
                names.add_all(&known.names);
                continue;
            }
            if is_forked {
                names.add(at.name);
            } else {
                way.push((at, taken));
            }
            match self.step(modules, at) {
                Step::End(end) => places.push(end_from_here(end)),
                Step::Take(from) => open.push((from, Some(from))),
                Step::Star(module) => open.push((Given { module, ..at }, taken)),
                Step::Fork(modules, ends) => {
                    is_forked = true;
                    places.extend(ends.into_iter().map(end_from_here));
                    open.extend(modules.into_iter().map(|module| (Given { module, ..at }, taken)));
                }
            }
        }
        places.sort_unstable();
        places.dedup();
        let mut ends = Ends { places: places.into(), names };
        let mut found = Vec::with_capacity(way.len());
        for (at, taken) in way.into_iter().rev() {
            ends.names.add(at.name);
            found.push((at, ends.from_there(taken)));
        }
        keep(&self.ends, found);
        ends
    }

    /// Does this exported name pass through a clause that keeps the old spelling?
    pub(crate) fn keeps_spelling(&self, modules: &dyn Modules, asked: Given, fixed: &HashedSet<FileId>) -> bool {
        let mut open = vec![asked];
        let mut seen = HashedSet::default();
        while let Some(at) = open.pop() {
            if !seen.insert(at) {
                continue;
            }
            if at.name == asked.name && fixed.contains(&at.module) {
                return true;
            }
            count(Work::ClausesSeen, 1);
            match self.step(modules, at) {
                Step::Take(from) => open.push(from),
                Step::Star(module) => open.push(Given { module, ..at }),
                Step::Fork(stars, ends) => {
                    open.extend(stars.into_iter().map(|module| Given { module, ..at }));
                    for end in ends {
                        if let End::Versions(given, variants) = end {
                            let files = variants.iter().flat_map(|files| files.iter().flatten());
                            open.extend(files.map(|&module| Given { module, ..given }));
                        }
                    }
                }
                Step::End(_) => {}
            }
        }
        false
    }

    fn step(&self, modules: &dyn Modules, at: Given) -> Step {
        let passes = modules.passes(at.module);
        if let Some(from) = passes.source(at.name) {
            return Step::Take(from);
        }
        if modules.exports(at) {
            return Step::End(End::Clause(at));
        }
        let nobody =
            |is_open, spreading: &[FileId]| End::Nobody(Rest { taken: None, is_open, spreading: spreading.into() });
        let kept = modules.facts(at.module).map(|facts| facts.rules().kept_from_stars);
        if kept.is_none_or(|kept| kept.contains(&at.name)) {
            return Step::End(nobody(false, &[]));
        }
        match (&passes.all_of[..], passes.is_open, passes.spreads) {
            _ if !passes.versions.is_empty() => {}
            (&[only], false, false) => return Step::Star(only),
            ([], is_open, spreads) => {
                let spreading = if spreads { std::slice::from_ref(&at.module) } else { &[] };
                return Step::End(nobody(is_open, spreading));
            }
            _ => {}
        }
        let behind = self.behind(modules, at.module);
        let first = behind.names.get(&at.name);
        let holders = || first.into_iter().chain(behind.others.get(&at.name).into_iter().flatten()).copied().collect();
        if behind.has_versions {
            let nobody = first.is_none().then(|| nobody(behind.is_open, &behind.spreading));
            return with_versions(modules, at, holders(), nobody);
        }
        match (first, behind.others.contains_key(&at.name)) {
            (None, _) => Step::End(nobody(behind.is_open, &behind.spreading)),
            (Some(only), false) => Step::Star(*only),
            (Some(_), true) => Step::Fork(nearest(modules, at.module, holders()), Vec::new()),
        }
    }

    fn behind(&self, modules: &dyn Modules, module: FileId) -> Arc<Behind> {
        if let Some(known) = known(&self.behind, &module) {
            return known;
        }
        let mut behind = Behind::default();
        for at in all_behind(modules, module, |_| true) {
            let passes = modules.passes(at);
            behind.is_open |= passes.is_open;
            behind.has_versions |= !passes.versions.is_empty();
            if passes.spreads {
                behind.spreading.push(at);
            }
            let Some(facts) = modules.facts(at).filter(|_| at != module) else { continue };
            let kept = facts.rules().kept_from_stars;
            let names = facts.exports.iter().filter_map(|(_, export)| Some(facts.name(export.name?)));
            for name in names.inspect(|_| count(Work::NamesSeen, 1)).filter(|name| !kept.contains(name)) {
                let first = *behind.names.entry(name).or_insert(at);
                if first != at {
                    let others = behind.others.entry(name).or_default();
                    others.extend((others.last() != Some(&at)).then_some(at));
                }
            }
        }
        let behind = Arc::new(behind);
        keep(&self.behind, [(module, behind.clone())]);
        behind
    }
}

/// A module and all behind its stars, the nearest first. Only the stars of those that are `open` are followed.
fn all_behind(modules: &dyn Modules, module: FileId, open: impl Fn(FileId) -> bool) -> Vec<FileId> {
    let mut seen = HashedSet::from_iter([module]);
    let mut found = Vec::new();
    let mut next = VecDeque::from([module]);
    while let Some(at) = next.pop_front() {
        found.push(at);
        if at == module || open(at) {
            let stars = &modules.passes(at).all_of;
            count(Work::ClausesSeen, stars.len());
            next.extend(stars.iter().copied().filter(|star| seen.insert(*star)));
        }
    }
    found
}

/// Those holders of a name to which a way leads from a module without going through another one. The nearer one hides what
/// is behind it. They come with the nearest first.
fn nearest(modules: &dyn Modules, module: FileId, holders: Vec<FileId>) -> Vec<FileId> {
    // Most modules that declare something pass on nothing, and hide nothing.
    if holders.iter().all(|holder| modules.passes(*holder).all_of.is_empty()) {
        return holders;
    }
    let holders: HashedSet<_> = holders.into_iter().collect();
    let mut found = all_behind(modules, module, |at| !holders.contains(&at));
    found.retain(|at| holders.contains(at));
    found
}

/// Where a name comes from behind a module if stars there lead every build to a module of its own. A nearer holder of the
/// name hides those as well.
fn with_versions(modules: &dyn Modules, at: Given, holders: Vec<FileId>, nobody: Option<End>) -> Step {
    let near = all_behind(modules, at.module, |module| !holders.contains(&module));
    let (holders, others): (Vec<_>, Vec<_>) = near.into_iter().partition(|module| holders.contains(module));
    let varying = others.into_iter().map(|module| (module, &modules.passes(module).versions));
    let varying = varying.filter(|(_, versions)| !versions.is_empty());
    let ends = varying.map(|(module, versions)| End::Versions(Given { module, ..at }, versions.clone().into()));
    Step::Fork(holders, ends.chain(nobody).collect())
}

/// What an edit changes about the names that modules give.
#[derive(Default)]
pub(crate) struct News {
    names: HashedSet<Name>,
    /// A module passes on all names of others than before, so that anything can have changed.
    is_all: bool,
}

impl News {
    /// Compares a module before and after the edit.
    pub(crate) fn note(&mut self, was: (Option<&FileFacts>, &Passes), is: (Option<&FileFacts>, &Passes)) {
        let rest = |passes: &Passes| (passes.is_open, passes.spreads);
        let has_other_stars = was.1.all_of != is.1.all_of || was.1.versions != is.1.versions;
        self.is_all |= has_other_stars || rest(was.1) != rest(is.1);
        let [was, is] = [was, is].map(|(facts, passes)| {
            let exports = facts.into_iter().flat_map(|facts| facts.exports.iter().map(move |(_, each)| (facts, each)));
            let names = exports.filter_map(|(facts, export)| Some(facts.name(export.name?)));
            names.map(|name| (name, passes.source(name))).collect::<HashedMap<_, _>>()
        });
        let changed = was.iter().filter(|(name, from)| is.get(name) != Some(from));
        let added = is.iter().filter(|(name, _)| !was.contains_key(name));
        self.names.extend(changed.chain(added).map(|(name, _)| *name));
    }

    /// Whether an answer can be another one now.
    pub(crate) fn concern(&self, ends: &Ends) -> bool {
        let is_new = |names: &Arc<[Name]>| names.iter().any(|name| self.names.contains(name));
        self.is_all || ends.names.0.as_ref().map_or(!self.names.is_empty(), is_new)
    }
}
