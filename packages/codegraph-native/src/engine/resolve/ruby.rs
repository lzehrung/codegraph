//! What a name means in Ruby.
//!
//! A constant is looked for in each module that is written around it, of which only what the module declares itself counts.
//! Then come what the innermost of them includes and extends, and the top of the program. What stands before `::` gives its
//! own constants and those from above it. `@name` belongs to an object, so what its class and those above write is one
//! variable.
//!
//! A gem can add to any module. That is no doubt about what the project itself declares.

use super::*;
use crate::engine::facts::{of_values, path_of, ROOT_PATH};

/// How many names a path has at most.
const MAX_NAMES: usize = 16;

impl<'g> Resolver<'g> {
    pub(crate) fn ruby_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        let is_constant = ask.usage.meaning(self.rules) == Meaning::TYPE;
        let Some((key, _)) = of.clone().value().thing() else { return Said::No };
        // A class has names of its own, which its values do not have. Constants are no part of this.
        let key = if !is_constant && matches!(of, Ty::TypeName(_)) { key.of_name() } else { key };
        if is_constant && self.ruby_is_bare(ask) {
            return self.ruby_own(ask, key);
        }
        match self.ruby_line(ask, key, &mut Vec::new()) {
            // Whatever the project does not declare in one of its modules stands there by a gem.
            Said::No if is_constant => Said::Outside(None),
            said => said,
        }
    }

    fn ruby_is_bare(&self, ask: &Ask) -> bool {
        ask.id.is_none_or(|id| self.facts.uses[id].place == Place::Bare)
    }

    /// What a module declares itself, in whichever files.
    fn ruby_own(&self, ask: &Ask, key: ThingKey) -> Said {
        let meaning = ask.usage.meaning(self.rules);
        self.said(&if key == ThingKey::new(self.unit, self.file, ROOT_PATH) {
            self.reader.names(self.unit, meaning, ask.name)
        } else {
            self.reader.members(key, meaning, ask.name)
        })
    }

    /// What a module has itself or from above: from what it includes, the last first, then from the class that it extends.
    fn ruby_line(&self, ask: &Ask, key: ThingKey, seen: &mut Vec<ThingKey>) -> Said {
        if seen.contains(&key) {
            return Said::No;
        }
        seen.push(key);
        match self.ruby_own(ask, key) {
            Said::No => self.ruby_above(ask, key, seen),
            said => said,
        }
    }

    fn ruby_above(&self, ask: &Ask, key: ThingKey, seen: &mut Vec<ThingKey>) -> Said {
        let is_of_class = key == key.of_name();
        let mut bases = self.bases(ThingKey(key.0 & !1));
        // The name in such a clause only knows the clauses before it.
        let is_asked = |base: &crate::engine::tables::FoundBase| {
            base.written.is_own() && ask.id.is_some_and(|id| base.written.term() == Term::Name(id))
        };
        bases.truncate(bases.iter().position(is_asked).unwrap_or(bases.len()));
        bases.reverse();
        bases.sort_by_key(|base| base.kind == BaseKind::Extends);
        for base in bases {
            let said = match self.eval_value(base.written) {
                Ty::Outside(_) => Said::No,
                of => match of.thing() {
                    Some((above, _)) => {
                        let above = if is_of_class { above.of_name() } else { above };
                        self.bounded(Said::Unread(Reason::TooFar), || self.ruby_line(ask, above, seen))
                    }
                    // Code works out what stands there: `include(old ? Early : Late)`.
                    None => Said::Unread(Reason::Unsupported),
                },
            };
            if said != Said::No {
                return said;
            }
        }
        Said::No
    }

    /// The constants from above the innermost module, for a name in it.
    pub(crate) fn ruby_inherited(&self, ask: &Ask) -> Said {
        let Some(id) = ask.id.filter(|_| ask.usage.meaning(self.rules) == Meaning::TYPE) else { return Said::No };
        let mut around = self.facts.scopes_from(self.facts.uses[id].scope);
        let module = around.find(|(_, scope)| scope.opening.is_some());
        let Some(key) = module.and_then(|(_, scope)| self.type_key(self.file, scope.container)) else { return Said::No };
        self.ruby_above(ask, key, &mut vec![key])
    }

    /// What stands outside of every module. A constant that nobody declares comes from a gem or from Ruby, and so does `$name`.
    pub(crate) fn ruby_top(&self, ask: &Ask) -> Said {
        self.ruby_own(ask, ThingKey::new(self.unit, self.file, ROOT_PATH))
    }

    /// What a constant is that nobody declares. Of `Outer::Inner` alone, `class Outer::Inner::Box` says that there is such a
    /// module, and Rails makes one for each folder.
    pub(crate) fn ruby_outside(&self, at: Written<'g>, id: UseId) -> Ty<'g> {
        let (mut names, mut first, mut is_top) = (Vec::new(), id, false);
        loop {
            let NameShape { name, of, .. } = at.name(first);
            names.push(name);
            match of.map(|of| at.at(of).term()) {
                None => break,
                Some(Term::Space(_)) => {
                    is_top = true;
                    break;
                }
                Some(Term::Name(before)) if names.len() < MAX_NAMES => first = before,
                Some(_) => return Ty::Outside(Origin::Unread),
            }
        }
        let of_module = |(_, opening)| match opening {
            Opening::MembersOf(of) => match at.at(of).term() {
                Term::This { class, .. } => Some(class),
                _ => None,
            },
            _ => None,
        };
        let around = at.openings(first).filter_map(of_module).filter(|_| !is_top).chain([ROOT_PATH]);
        let keys = around.filter_map(|around| {
            let path = names.iter().rev().fold(around, |path, name| of_values(path_of(path, *name)));
            self.type_key(at.file(), path)
        });
        let known = keys.into_iter().find(|key| self.reader.member_names(*key).next().is_some());
        known.map_or(Ty::Outside(Origin::Unread), |key| Ty::Inline(key, None).type_name())
    }
}
