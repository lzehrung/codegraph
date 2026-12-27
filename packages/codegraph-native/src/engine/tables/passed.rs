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
//!
//! A walk sees the [`Passes`] of a module and nothing else of it, and an edit is news as far as they are others. So no
//! answer can rest on something whose change nobody hears of.

use std::collections::VecDeque;
use std::sync::{Arc, PoisonError, RwLock};

use super::{FileId, Reads};
use crate::engine::facts::{FileFacts, WHOLE};
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::work::{count, Work};

/// A name as a module gives it to others. So far a module is a whole file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Given {
    pub module: FileId,
    pub name: Name,
}

/// What a module gives to others and has from elsewhere.
#[derive(Debug, PartialEq)]
pub(crate) struct Passes {
    /// What its clauses say of each name, sorted by the names.
    clauses: Vec<(Name, Clause)>,
    pub stars: Stars,
    /// The names that stay when what they stand for gets another one, sorted. No lookup asks for that.
    pub kept: Vec<Name>,
}

/// What a module says itself of a name that it exports.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Clause {
    /// Its only clause for the name takes it from another module.
    Taken(Given),
    /// Whatever the clauses stand for is known in the module itself.
    Own,
}

/// Where a module has names from for which it has no clause.
#[derive(Debug, PartialEq)]
pub(crate) struct Stars {
    /// The modules of which it passes on all names, in the order of its clauses.
    pub all_of: Vec<FileId>,
    /// Whether it also passes on all names of something that nobody can read.
    pub is_open: bool,
    /// Whether one value holds its exports and takes in what others have: `module.exports = { ...other }`.
    pub spreads: bool,
    /// For each clause that passes on all names of another module in every build: those modules. Nothing stands for one
    /// that nobody can read.
    pub versions: Vec<Box<[Option<FileId>]>>,
    /// The names that its clauses of this kind leave out. Without this it has only names with a clause.
    pub kept: Option<&'static HashedSet<Name>>,
}

impl Stars {
    pub(crate) const NONE: Self =
        Self { all_of: Vec::new(), is_open: false, spreads: false, versions: Vec::new(), kept: None };
}

impl Passes {
    pub(crate) const NOTHING: Self = Self { clauses: Vec::new(), stars: Stars::NONE, kept: Vec::new() };

    /// The clauses can come in any order.
    pub(crate) fn new(mut clauses: Vec<(Name, Clause)>, stars: Stars) -> Self {
        clauses.sort_unstable_by_key(|(name, _)| *name);
        clauses.dedup_by(|(name, _), (known, clause)| {
            let is_known = name == known;
            if is_known {
                // Only a lookup by meaning tells which of two things a name is.
                *clause = Clause::Own;
            }
            is_known
        });
        clauses.shrink_to_fit();
        Self { clauses, stars, kept: Vec::new() }
    }

    pub(crate) fn clause(&self, name: Name) -> Option<Clause> {
        let index = self.clauses.binary_search_by_key(&name, |(name, _)| *name).ok()?;
        Some(self.clauses[index].1)
    }

    pub(crate) fn keeps(&self, name: Name) -> bool {
        self.kept.binary_search(&name).is_ok()
    }
}

/// What anybody may ask a generation about any module.
pub(crate) trait Modules {
    fn passes(&self, module: FileId) -> &Passes;
    fn passed(&self) -> &Passed;
    /// What a file says itself. A reader notes a key before it looks here ([`Told`]).
    fn facts(&self, file: FileId) -> Option<&FileFacts>;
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

    /// Whether a name that a module gives to others changes together with the one in `own`. It does not if a clause on the
    /// way keeps it. Nothing if the clauses do not tell where it comes from.
    pub(crate) fn follows(&self, modules: &dyn Modules, asked: Given, own: &[FileId]) -> Option<bool> {
        let (whole, mut found) = (Name::new(WHOLE), None);
        let mut open = vec![asked];
        let mut seen = HashedSet::default();
        while let Some(at) = open.pop() {
            if !seen.insert(at) {
                continue;
            }
            let passes = modules.passes(at.module);
            if passes.keeps(at.name) {
                return Some(false);
            }
            count(Work::ClausesSeen, 1);
            match (self.step(modules, at), passes.clause(whole)) {
                (Step::Take(from), _) => open.push(from),
                (Step::Star(module), _) => open.push(Given { module, ..at }),
                (Step::Fork(stars, ends), _) => {
                    open.extend(stars.into_iter().map(|module| Given { module, ..at }));
                    for end in ends {
                        if let End::Versions(given, variants) = end {
                            let files = variants.iter().flat_map(|files| files.iter().flatten());
                            open.extend(files.map(|&module| Given { module, ..given }));
                        }
                    }
                }
                // `module.exports = require("./module")` gives away all that the other one has.
                (Step::End(End::Nobody(_)), Some(Clause::Taken(from))) if from.name == whole => {
                    open.push(Given { module: from.module, ..at });
                }
                (Step::End(_), _) => found = found.or(own.contains(&at.module).then_some(true)),
            }
        }
        found
    }

    fn step(&self, modules: &dyn Modules, at: Given) -> Step {
        let passes = modules.passes(at.module);
        match passes.clause(at.name) {
            Some(Clause::Taken(from)) => return Step::Take(from),
            Some(Clause::Own) => return Step::End(End::Clause(at)),
            None => {}
        }
        let nobody =
            |is_open, spreading: &[FileId]| End::Nobody(Rest { taken: None, is_open, spreading: spreading.into() });
        let Stars { all_of, is_open, spreads, versions, kept } = &passes.stars;
        if kept.is_none_or(|kept| kept.contains(&at.name)) {
            return Step::End(nobody(false, &[]));
        }
        match (&all_of[..], *is_open, *spreads) {
            _ if !versions.is_empty() => {}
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
            let Passes { clauses, stars, .. } = modules.passes(at);
            behind.is_open |= stars.is_open;
            behind.has_versions |= !stars.versions.is_empty();
            if stars.spreads {
                behind.spreading.push(at);
            }
            let Some(kept) = stars.kept.filter(|_| at != module) else { continue };
            for (name, _) in
                clauses.iter().inspect(|_| count(Work::NamesSeen, 1)).filter(|(name, _)| !kept.contains(name))
            {
                if *behind.names.entry(*name).or_insert(at) != at {
                    behind.others.entry(*name).or_default().push(at);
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
            let stars = &modules.passes(at).stars.all_of;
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
    if holders.iter().all(|holder| modules.passes(*holder).stars.all_of.is_empty()) {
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
    let varying = others.into_iter().map(|module| (module, &modules.passes(module).stars.versions));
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
    /// Whether whoever asked an earlier generation gets the same answers from the next one.
    pub(crate) fn leaves(&self, reads: &Reads, next: &dyn Modules) -> bool {
        // The keys belong to the rows, which nobody compares here.
        let Reads { keys: _, own, ends } = reads;
        let is_own = |asked: &Given| next.passes(asked.module).clause(asked.name) == Some(Clause::Own);
        own.iter().all(|asked| !self.names.contains(&asked.name) || is_own(asked))
            && ends.iter().all(|(asked, ends)| !self.concern(ends) || next.passed().ends(next, *asked) == *ends)
    }

    /// Compares a module before and after the edit.
    pub(crate) fn note(&mut self, was: &Passes, is: &Passes) {
        let [Passes { clauses: was, stars: before, .. }, Passes { clauses: is, stars: after, .. }] = [was, is];
        self.is_all |= before != after;
        for (some, others) in [(was, is), (is, was)] {
            let is_there = |each: &&(Name, Clause)| {
                let known = others.binary_search_by_key(&each.0, |(name, _)| *name);
                known.is_ok_and(|at| others[at] == **each)
            };
            self.names.extend(some.iter().filter(|each| !is_there(each)).map(|(name, _)| *name));
        }
    }

    /// Whether an answer can be another one now.
    fn concern(&self, ends: &Ends) -> bool {
        let is_new = |names: &Arc<[Name]>| names.iter().any(|name| self.names.contains(name));
        self.is_all || ends.names.0.as_ref().map_or(!self.names.is_empty(), is_new)
    }
}
