//! Which declaration a name means where `#[cfg(...)]` gives each build another one.
//!
//! A reader is shown the one of the usual build: the tests of a Unix machine with the default features of the crate. Its manifest
//! says which those are, so that is no fact of the source file. Every other declaration stays in the answer behind it.

use super::*;
use crate::engine::facts::{rust::usual, Binder, Condition};

impl<'g> Resolver<'g> {
    /// Whether a word of a condition holds in the usual build of the crate around a file. Nothing for one that a flag sets.
    fn is_set(&self, file: FileId, word: &str) -> Option<bool> {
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

    /// What an import says about the builds that have it, like the flags of a declaration.
    pub(super) fn rust_builds(&self, file: FileId, import: &ImportShape) -> Flags {
        let shared = if import.is_sole { Flags::default() } else { Flags::VARIANT };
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
        let mut all: Vec<_> = found.map(|each| (unmet(each), each.flags, self.found(each))).collect();
        all.sort_by_key(|(unmet, ..)| *unmet);
        let lacking = |unmet| if unmet > 0 { Flags::OPTIONAL } else { Flags::default() };
        all.into_iter().map(|(unmet, flags, found)| (flags | lacking(unmet), found)).collect()
    }

    /// Bindings of one name in a file, for the use at a place. The usual build means the nearest one that it has. If only a flag
    /// can tell which it has, the first one in the text counts.
    pub(crate) fn rust_ordered(&self, at: UseId, each: &[Binder], found: Vec<Resolution>) -> Vec<Resolution> {
        let facts = self.facts;
        let Use { scope, span, usage, .. } = facts.uses[at];
        // Where code stands under a condition, that one holds. If the usual build lacks the code, it says nothing about it.
        let (around, mut told) = (facts.conditions_at((scope, span.start)), Vec::new());
        around.iter().for_each(|one| one.told(true, &mut told));
        let is_told = |word: &str| told.iter().find(|(each, _)| *each == word).map(|(_, holds)| *holds);
        let is_usual = self.unmet(self.file, around.iter().copied()) == 0;
        let is = |word: &str| is_told(word).or_else(|| self.is_set(self.file, word).filter(|_| is_usual));
        // For each binding whether it is there, its scope and place, and what it means.
        let mut all: Vec<(Option<bool>, (Option<ScopeId>, u32), Resolution)> = Vec::new();
        for (binder, found) in each.iter().zip(&found) {
            let (scope, place) = facts.place_of(*binder);
            // Of two items in one scope no build has both. A variable can hide the one before it.
            let is_variable = matches!(*binder, Binder::Decl(id) if facts.decls[id].visible_from > 0);
            let scope_of_item = (!is_variable).then_some(scope);
            let mut own = facts.conditions_at((scope, place));
            own.retain(|one| !around.contains(one) && one.holds(&is_told) != Some(true));
            // `use std::mem;` in a function hides no variable `mem`. What it imports from outside is called, or it is a module.
            let is_module = own.is_empty() && *found == Resolution::External && usage == Usage::Read;
            if is_module || found.is_missing() || own.iter().any(|one| one.holds(&is_told) == Some(false)) {
                continue;
            }
            let holds =
                own.iter().map(|one| one.holds(&is)).min_by_key(|holds| holds.map_or(1, |holds| u8::from(holds) * 2));
            let holds = holds.unwrap_or(Some(true));
            if own.is_empty() {
                all.retain(|(_, (other, _), _)| other.is_none() || *other != scope_of_item);
            }
            all.push((holds, (scope_of_item, place), *found));
            // No build gets to what stands further out.
            if own.is_empty() {
                break;
            }
        }
        let sure = all.iter().position(|(holds, ..)| *holds == Some(true)).unwrap_or(all.len());
        let room = all.get(sure).and_then(|(_, (scope, _), _)| *scope);
        let mut order: Vec<_> = all.into_iter().enumerate().collect();
        order.sort_by_key(|(nth, (holds, (scope, place), _))| match holds {
            None if *nth < sure && (room.is_none() || *scope != room) => (0, *place),
            Some(true) if *nth == sure => (1, 0),
            _ => (2, *nth as u32),
        });
        if order.is_empty() {
            found
        } else {
            order.into_iter().map(|(_, (.., found))| found).collect()
        }
    }
}
