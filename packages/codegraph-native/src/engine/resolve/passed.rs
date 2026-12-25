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
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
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
}

impl Passes {
    pub(crate) const NOTHING: Self = Self { names: Vec::new(), all_of: Vec::new(), is_open: false, spreads: false };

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

/// All places where a name can come from. There are none for one that goes in a circle.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Ends {
    pub places: Arc<[End]>,
    /// How often the name changes on the way. After more than one change it can go by names that are neither the one
    /// asked for nor one at an end, and so it can when a part of the way goes in a circle. Both count as two.
    turns: u8,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum End {
    /// The module has a clause of its own for the name.
    Clause(Given),
    /// No module has one.
    Nobody(Rest),
}

/// What else can give a name that no clause gives.
#[derive(Clone, Debug, PartialEq)]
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
    /// The names at the ends.
    fn names(&self) -> impl Iterator<Item = Name> + '_ {
        self.places.iter().filter_map(|end| match end {
            End::Clause(at) => Some(at.name),
            End::Nobody(rest) => rest.taken.map(|taken| taken.name),
        })
    }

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
        Self { places: places.collect(), turns: self.turns }
    }
}

enum Step {
    End(End),
    /// A clause takes it from another module.
    Take(Given),
    /// Only this module behind the stars can have it.
    Star(FileId),
    /// It comes from each of these, which stand behind the stars.
    Fork(Vec<FileId>),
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
        if let Some(known) = known(&self.ends, &asked) {
            return known;
        }
        let mut places = Vec::<End>::new();
        let mut clauses = HashedSet::default();
        let mut turns = 0_u8;
        // Up to the first fork, each place has the same ends as the one before it.
        let (mut way, mut is_forked) = (Vec::new(), false);
        let mut seen = HashedSet::default();
        // Each place with what the last clause before it takes.
        let mut open = vec![(asked, None)];
        while let Some((at, taken)) = open.pop() {
            count(Work::ClausesSeen, 1);
            if !seen.insert(at) {
                continue;
            }
            let mut add = |end: End| match end {
                End::Clause(at) => places.extend(clauses.insert(at).then_some(end)),
                End::Nobody(rest) => {
                    let end = End::Nobody(Rest { taken: rest.taken.or(taken), ..rest });
                    places.extend((!places.contains(&end)).then_some(end));
                }
            };
            if let Some(known) = known(&self.ends, &at) {
                turns = turns.saturating_add(known.turns);
                known.places.iter().cloned().for_each(&mut add);
                continue;
            }
            if !is_forked {
                way.push((at, taken));
            }
            match self.step(modules, at) {
                Step::End(end) => add(end),
                Step::Take(from) => {
                    turns = turns.saturating_add(u8::from(from.name != at.name));
                    open.push((from, Some(from)));
                }
                Step::Star(module) => open.push((Given { module, ..at }, taken)),
                Step::Fork(modules) => {
                    is_forked = true;
                    open.extend(modules.into_iter().rev().map(|module| (Given { module, ..at }, taken)));
                }
            }
        }
        let ends = Ends { places: places.into(), turns };
        let is_known = |at: &Given| at.name == asked.name || ends.names().any(|name| name == at.name);
        let turns = if turns > 1 || !seen.iter().all(is_known) { 2 } else { turns };
        let ends = Ends { turns, ..ends };
        keep(&self.ends, way.into_iter().map(|(at, taken)| (at, ends.from_there(taken))));
        ends
    }

    fn step(&self, modules: &dyn Modules, at: Given) -> Step {
        let passes = modules.passes(at.module);
        if let Some(from) = passes.source(at.name) {
            return Step::Take(from);
        }
        if modules.exports(at) {
            return Step::End(End::Clause(at));
        }
        let nobody = |is_open, spreading: &[FileId]| {
            Step::End(End::Nobody(Rest { taken: None, is_open, spreading: spreading.into() }))
        };
        let kept = modules.facts(at.module).map(|facts| facts.rules().kept_from_stars);
        if kept.is_none_or(|kept| kept.contains(&at.name)) {
            return nobody(false, &[]);
        }
        match (&passes.all_of[..], passes.is_open, passes.spreads) {
            (&[only], false, false) => return Step::Star(only),
            ([], is_open, spreads) => {
                return nobody(is_open, if spreads { std::slice::from_ref(&at.module) } else { &[] })
            }
            _ => {}
        }
        let behind = self.behind(modules, at.module);
        match (behind.names.get(&at.name), behind.others.get(&at.name)) {
            (None, _) => nobody(behind.is_open, &behind.spreading),
            (Some(only), None) => Step::Star(*only),
            (Some(first), Some(others)) => {
                Step::Fork(nearest(modules, at.module, std::iter::once(first).chain(others).copied().collect()))
            }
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
        self.is_all |= was.1.all_of != is.1.all_of || rest(was.1) != rest(is.1);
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
    pub(crate) fn concern(&self, asked: Given, ends: &Ends) -> bool {
        let is_new = |name| self.names.contains(&name);
        self.is_all || is_new(asked.name) || ends.names().any(is_new) || ends.turns > 1 && !self.names.is_empty()
    }
}
