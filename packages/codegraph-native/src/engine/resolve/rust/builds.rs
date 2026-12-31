//! Which declaration a name means where `#[cfg(...)]` gives each build another one.
//!
//! A reader is shown the one of the usual build: the tests of a Unix machine with the default features of the crate. Its manifest
//! says which those are, so that is no fact of the source file. Every other declaration stays in the answer behind it.

use super::*;
use crate::engine::facts::{rust::usual, Binder, Condition};

/// What conditions that hold say about a word.
fn told(around: &[&Condition], word: &str) -> Option<bool> {
    let mut words = Vec::new();
    around.iter().for_each(|one| one.told(true, &mut words));
    words.into_iter().find(|(each, _)| *each == word).map(|(_, holds)| holds)
}

/// Whether all of them hold. If one does not, no other one can change that.
fn all_hold<'c>(all: impl IntoIterator<Item = &'c Condition>, is: &dyn Fn(&str) -> Option<bool>) -> Option<bool> {
    all_of(all.into_iter().map(|one| one.holds(is)))
}

/// Whether each of these is so. One that is not decides, whatever nobody knows about the others.
pub(super) fn all_of(each: impl Iterator<Item = Option<bool>>) -> Option<bool> {
    each.min_by_key(|holds| holds.map_or(1, |holds| u8::from(holds) * 2)).unwrap_or(Some(true))
}

/// Whether every build has one of several things, by the conditions of each.
pub(super) fn cover<'c>(each: impl Iterator<Item = Vec<&'c Condition>>) -> bool {
    let mut seen: Vec<&Condition> = Vec::new();
    for conditions in each {
        let is_covered = match conditions[..] {
            [] => true,
            [one] => seen.iter().any(|other| other.is_opposite(one)),
            _ => false,
        };
        if is_covered {
            return true;
        }
        seen.extend(Some(&conditions).filter(|each| each.len() == 1).into_iter().flatten());
    }
    false
}

impl<'g> Resolver<'g> {
    /// Whether a word in a condition of another file says the same there as here. Each package has features of its own, and
    /// only one crate of a build is under test.
    fn is_shared(&self, file: FileId, word: &str) -> bool {
        let package = |file| self.cargo(file).map(<[_]>::as_ptr);
        match word {
            "test" => self.rust_root(file) == self.rust_root(self.file),
            _ => !word.starts_with("feature = ") || package(file) == package(self.file),
        }
    }

    /// What the conditions around a use say about a word in a condition of another file.
    fn told_in(&self, file: FileId, around: &[&Condition], word: &str) -> Option<bool> {
        told(around, word).filter(|_| self.is_shared(file, word))
    }

    /// Whether a word of a condition holds in the usual build of the crate around a file. Nothing for one that a flag sets.
    fn is_set(&self, file: FileId, word: &str) -> Option<bool> {
        if word == "test" && !self.is_shared(file, word) {
            return Some(false);
        }
        let is_on = || {
            let on = self.cargo(file).filter(|_| word.starts_with("feature = "))?;
            Some(on.iter().any(|(name, _)| *name == Name::new(word)))
        };
        usual(word).or_else(is_on)
    }

    /// How many of the conditions the usual build does not meet.
    fn unmet<'c>(&self, file: FileId, conditions: impl IntoIterator<Item = &'c Condition>) -> usize {
        let is_unmet = |one: &&Condition| one.holds(&|word| self.is_set(file, word)) == Some(false);
        conditions.into_iter().filter(is_unmet).count()
    }

    fn meet(&self, holds: Option<bool>) {
        let kind = holds.map_or(4, |holds| if holds { 1 } else { 2 });
        self.memory.rust.met.set(self.memory.rust.met.get() | kind);
    }

    /// What a module declares, or else what it imports by that name. A build that lacks a declaration under a condition has the
    /// import, so then it can be both, and the one of the usual build comes first.
    pub(super) fn rust_or_imported(&self, direct: Resolution, imported: impl FnOnce() -> Resolution) -> Resolution {
        let variant = self.item_behind(direct).filter(|item| item.flags.has(Flags::VARIANT));
        if !direct.is_missing() && variant.is_none() {
            return direct;
        }
        let is_lacking = variant.is_some_and(|item| self.unmet(item.symbol.file, item.conditions()) > 0);
        let imported = imported();
        let both = if is_lacking { [imported, direct] } else { [direct, imported] };
        self.whichever(both.into_iter().filter(|found| !found.is_missing())).unwrap_or(imported)
    }

    /// What an import says about the builds that have it, like the flags of a declaration.
    pub(super) fn rust_builds(&self, file: FileId, import: &ImportShape) -> Flags {
        let is_shared = !import.is_sole && !import.conditions.is_empty();
        self.meet(all_hold(&import.conditions, &|word| self.is_set(file, word)));
        let shared = if is_shared { Flags::VARIANT } else { Flags::default() };
        if self.unmet(file, &import.conditions) > 0 {
            shared | Flags::OPTIONAL
        } else {
            shared
        }
    }

    /// What declarations stand for, with their flags. Of those in modules that the usual build lacks altogether, the one comes
    /// first that it lacks for the fewest reasons.
    pub(super) fn rust_found<'f>(&self, found: impl Iterator<Item = &'f Found>) -> Vec<(Flags, Resolution)> {
        let unmet = |each: &Found| {
            let item = self.item_of(each.symbol).filter(|_| each.flags.has(Flags::VARIANT));
            item.map_or(0, |item| self.unmet(each.symbol.file, item.conditions()))
        };
        let mut all: Vec<_> = found.map(|each| (unmet(each), each.flags.shared, self.found(each))).collect();
        // No build has two of one name. So beside one that is there, one without conditions is for tests, which nobody notes.
        all.sort_by_key(|(unmet, flags, _)| (*unmet, !flags.has(Flags::VARIANT)));
        let lacking = |unmet| if unmet > 0 { Flags::OPTIONAL } else { Flags::default() };
        all.into_iter().map(|(unmet, flags, found)| (flags | lacking(unmet), found)).collect()
    }

    /// What must hold for a build to have a file, by the clauses that load it: `#[cfg(windows)] mod windows;`
    fn file_conditions(&self, file: FileId) -> Rc<[Condition]> {
        let known = &self.memory.rust.conditions;
        if let Some(known) = known.borrow().get(&file) {
            return known.clone();
        }
        known.borrow_mut().insert(file, Rc::default());
        let mut all = Vec::new();
        if let Some(parent) = self.rust_parent(file) {
            let path = self.reader.path_of(file);
            let (dir, last) = path.rsplit_once('/').unwrap_or(("", path));
            let named = source_module(path).into_iter().flat_map(|module| {
                let around = directory_of(module.directory).unwrap_or_default();
                self.clauses(module.directory, module.name).chain(self.clauses(around, module.name))
            });
            let mut loading = self.clauses(dir, last).chain(named).filter(|(from, _)| *from == parent);
            // Two clauses can load one file, each in builds of its own.
            if let (Some((_, only)), None) = (loading.next(), loading.next()) {
                all.extend(only.conditions.iter().cloned());
            }
            all.extend(self.file_conditions(parent).iter().cloned());
        }
        let all: Rc<[_]> = all.into();
        known.borrow_mut().insert(file, all.clone());
        all
    }

    /// The conditions of the code around a use, also those of the clauses that load its file.
    fn conditions_around<'c>(&'c self, at: UseId, file: &'c [Condition]) -> Vec<&'c Condition> {
        let Use { scope, span, .. } = self.facts.uses[at];
        self.facts.conditions_at((scope, span.start)).into_iter().chain(file).collect()
    }

    /// All that must hold for a build to have something, and the file that says so.
    fn needs(&self, target: Target) -> (FileId, Vec<Condition>) {
        let (file, own) = match target {
            Target::Declaration(symbol) => (symbol.file, self.item_of(symbol).map(|item| item.conditions())),
            Target::File(file) => (file, None),
        };
        (file, own.into_iter().flatten().chain(self.file_conditions(file).iter()).cloned().collect())
    }

    /// Where code stands under a condition, that one holds for all that it names.
    pub(crate) fn rust_in_build(&self, at: UseId, all: &[Target]) -> Vec<Target> {
        let file = self.file_conditions(self.file);
        let around = self.conditions_around(at, &file);
        if around.is_empty() {
            return all.to_vec();
        }
        let each: Vec<_> = all.iter().map(|target| self.needs(*target)).collect();
        let holds = |(file, own): &(FileId, Vec<Condition>)| all_hold(own, &|word| self.told_in(*file, &around, word));
        let certain: Vec<_> = each.iter().filter(|needs| holds(needs) == Some(true)).collect();
        // No build has two of one name, so whatever is there excludes what can be without it. If the other one never is, it
        // only hides this one, which a glob brings. A macro can take the place of one before it.
        let is_only = self.facts.uses[at].usage != Usage::Qualifier;
        let is_excluded =
            |own: &[Condition]| certain.iter().any(|(_, other)| other.iter().any(|one| is_only && !own.contains(one)));
        let kept = all.iter().zip(&each).filter(|(_, needs)| holds(needs) != Some(false) && !is_excluded(&needs.1));
        kept.map(|(target, _)| *target).collect()
    }

    /// Whether a use certainly means what a reader is shown first: the usual build has it, or the one with the code around the
    /// use. Only a flag can say that of `#[cfg(loom)]`. What nothing else competes with only has to fit into one build with it.
    pub(crate) fn rust_is_decided(&self, at: UseId, shown: Target, is_only: bool) -> bool {
        let file = self.file_conditions(self.file);
        let around = self.conditions_around(at, &file);
        let (of, own) = self.needs(shown);
        let is_told = |word: &str| self.told_in(of, &around, word);
        if is_only {
            return all_hold(&own, &is_told) != Some(false);
        }
        let is_usual = self.unmet(self.file, around.iter().copied()) == 0;
        let is = |word: &str| is_told(word).or_else(|| self.is_set(of, word).filter(|_| is_usual));
        if own.is_empty() {
            // Conditions of the imports tell these apart. In code that the usual build lacks, it says nothing.
            self.resolve(at);
            return is_usual && matches!(self.memory.rust.met.get(), 0 | 1 | 3);
        }
        all_hold(&own, &is) == Some(true)
    }

    /// Bindings of one name in a file, for the use at a place. The usual build means the nearest one that it has. If only a flag
    /// can tell which it has, the first one in the text counts.
    pub(crate) fn rust_ordered(&self, at: UseId, each: &[Binder], found: Vec<Resolution>) -> Vec<Resolution> {
        let facts = self.facts;
        let Use { name, usage, .. } = facts.uses[at];
        // Where code stands under a condition, that one holds. If the usual build lacks the code, it says nothing about it.
        let file = self.file_conditions(self.file);
        let around = self.conditions_around(at, &file);
        let is_told = |word: &str| told(&around, word);
        let is_usual = self.unmet(self.file, around.iter().copied()) == 0;
        let is = |word: &str| is_told(word).or_else(|| self.is_set(self.file, word).filter(|_| is_usual));
        // For each binding whether it is there, its scope and place, and what it means.
        let mut all: Vec<(Option<bool>, (Option<ScopeId>, u32), Resolution)> = Vec::new();
        // No scope has two of a name for one use, so the one is meant that is known. Otherwise an import that nobody can follow
        // may have nothing for this use.
        let is_known_in =
            |scope| each.iter().zip(&found).any(|(one, found)| is_known(*found) && facts.place_of(*one).0 == scope);
        let (mut unread, mut seen) = (None, Vec::new());
        for (binder, found) in each.iter().zip(&found) {
            let (scope, place) = facts.place_of(*binder);
            // Of two items in one scope no build has both. A variable can hide the one before it.
            let is_variable = matches!(*binder, Binder::Decl(id) if facts.decls[id].visible_from > 0);
            let scope_of_item = (!is_variable).then_some(scope);
            let mut own = facts.conditions_at((scope, place));
            own.retain(|one| !around.contains(one) && one.holds(&is_told) != Some(true));
            if own.is_empty() && !is_known(*found) && !found.is_missing() {
                let (is_known, is_mixed) = (is_known_in(scope), self.is_mixed(scope, facts.name(name)));
                unread = unread.or((is_mixed && !is_known).then_some(*found));
                if is_mixed || is_known {
                    continue;
                }
            }
            if found.is_missing() || own.iter().any(|one| one.holds(&is_told) == Some(false)) {
                continue;
            }
            let holds = all_hold(own.iter().copied(), &is);
            if own.is_empty() {
                all.retain(|(_, (other, _), _)| other.is_none() || *other != scope_of_item);
            }
            all.push((holds, (scope_of_item, place), *found));
            // No build gets to what stands further out.
            let is_last = own.is_empty();
            seen.push(own);
            if is_last {
                break;
            }
        }
        // A build with none of them has what a glob of the same scope brings.
        if !cover(seen.into_iter()) {
            let scopes = each.iter().map(|one| facts.place_of(*one).0);
            let mut brought = scopes.filter_map(|scope| self.rust_opened(scope, facts.name(name), usage));
            all.extend(brought.find(|found| is_known(*found)).map(|found| (Some(true), (None, u32::MAX), found)));
        }
        let sure = all.iter().position(|(holds, ..)| *holds == Some(true)).unwrap_or(all.len());
        let room = all.get(sure).and_then(|(_, (scope, _), _)| *scope);
        let mut order: Vec<_> = all.into_iter().enumerate().collect();
        order.sort_by_key(|(nth, (holds, (scope, place), _))| match holds {
            None if *nth < sure && (room.is_none() || *scope != room) => (0, *place),
            Some(true) if *nth == sure => (1, 0),
            _ => (2, *nth as u32),
        });
        order.first().into_iter().for_each(|(_, (holds, ..))| self.meet(*holds));
        let known: Vec<_> = order.into_iter().map(|(_, (.., found))| found).collect();
        // The facts cannot tell through which import the one comes that a reader is shown.
        let shown = each.iter().zip(&found).find(|(_, found)| known.first() == Some(found));
        if let Some((Binder::Import(import), _)) = shown {
            self.imports.borrow_mut().push((at, *import));
        }
        match (unread, &known[..]) {
            (Some(unread), []) => vec![unread],
            (None, []) => found,
            (None, _) => known,
            // `use std::mem;` in a function hides no variable `mem`.
            (Some(_), _) if usage == Usage::Read => known.into_iter().chain([Resolution::External]).collect(),
            (Some(unread), _) if self.reader.is_trusting => vec![unread],
            (Some(_), [first, ..]) => vec![self.perhaps(*first)],
        }
    }
}
