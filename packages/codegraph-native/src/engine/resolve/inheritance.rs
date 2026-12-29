//! Members of a type and its bases, and which declarations must keep one name.

use super::calls::tagged;
use super::overloads::Fit;
use super::*;
use crate::engine::facts::{Marks, Scope, Tag};
use crate::engine::tables::{Candidates, Item};

/// What a type has under a name, itself or from one above it.
#[derive(Default)]
pub(super) struct Hits {
    /// The nearest first, without what another one hides. Each has the number of the type that counts for calls: an
    /// `override` stands for the method that it replaces.
    pub each: Vec<(usize, Found)>,
    /// By the number of a type, the numbers of all types above it.
    pub above: Vec<Vec<usize>>,
    /// Whether a type from a package is among those above.
    pub is_open: bool,
    /// Whether a tool can have written a part of one of those above.
    pub is_partial: bool,
    /// Whether nobody knows what all of those above it are.
    pub is_lost: bool,
    /// Whether one of the types has a word of the name that nobody understood, which can be one more.
    pub is_unclear: bool,
}

/// How the members of one name in a type stand to those of the types above it.
#[derive(Default)]
pub(crate) struct Slots {
    /// Two members that keep one name.
    pub tied: Vec<(Symbol, Symbol)>,
    /// The same if they take the same, which nobody knows.
    pub unknown: Vec<(Symbol, Symbol)>,
    /// Members that a type from outside can know by their name.
    pub outside: Vec<Symbol>,
    /// What an interface asks for, and no code that others can call by the name.
    pub missing: Vec<Symbol>,
}

/// What stands above a type.
#[derive(Default)]
pub(super) struct Above {
    /// The type itself, if it is no interface, and the classes that it extends, the nearest first.
    classes: Vec<ThingKey>,
    /// What it asks for itself, and what those ask for.
    interfaces: Vec<ThingKey>,
    /// The same from outside, by their names.
    asked: Vec<Option<Name>>,
    /// Whether a class from outside is above it that can find members by their names, or something that nobody knows.
    is_open: bool,
}

impl Hits {
    pub fn is_empty(&self) -> bool {
        self.each.is_empty() && !self.is_unclear
    }

    pub fn include(&mut self, types: &mut Vec<ThingKey>, bases: &[ThingKey]) {
        let numbers = bases.iter().map(|base| {
            types.iter().position(|known| known == base).unwrap_or_else(|| {
                types.push(*base);
                types.len() - 1
            })
        });
        let numbers = numbers.collect();
        self.above.push(numbers);
    }
}

/// Which members a language inherits, and how it says that one replaces another.
pub(super) trait Inheritance<'g>: std::ops::Deref<Target = Resolver<'g>> {
    fn declared(&self, key: ThingKey, name: Name, meaning: Meaning) -> Candidates;
    fn inherit(&self, key: ThingKey, hits: &mut Hits, types: &mut Vec<ThingKey>);
    fn counts(&self, near: &Found, far: &Found, unclear: &Cell<bool>) -> bool;
    fn shares_level(&self, near: &Found, far: &Found) -> bool;
    /// Whether a method takes the place of those above that take the same, wherever code calls it.
    fn hides(&self, _: &Found) -> bool {
        true
    }
    fn overrides(&self, near: &Found) -> bool;
    fn is_harmless(&self, origin: Origin) -> bool;
    fn can_ask(&self, interface: Option<Name>, name: Name) -> bool;
    fn takes(&self, value: &Ty<'g>, wanted: &Ty<'g>, is_receiver: bool) -> Fit;

    fn hits(&self, ty: ThingKey, name: Name, meaning: Meaning) -> Hits {
        let (mut hits, mut types, mut all) = (Hits::default(), vec![ty], Vec::<(usize, Found)>::new());
        while let Some(key) = types.get(hits.above.len()).copied() {
            let (at, known) = (hits.above.len(), self.declared(key, name, meaning));
            self.inherit(key, &mut hits, &mut types);
            hits.is_unclear |= known.is_open;
            let is_private = |found: &Found| {
                let is_only_private = found.flags.has(Flags::PRIVATE) && !found.flags.has(Flags::GUARDED);
                at > 0 && is_only_private && !self.is_within(ty, key)
            };
            all.extend(known.found.into_iter().filter(|found| !is_private(found)).map(|found| (at, found)));
        }
        for at in 0..types.len() {
            let mut next = 0;
            while let Some(base) = hits.above[at].get(next).copied() {
                next += 1;
                // In a program that does not compile, a type can stand above itself. It hides nothing of its own.
                let is_new = |each: &&usize| **each != at && !hits.above[at].contains(each);
                let further: Vec<_> = hits.above[base].iter().filter(is_new).copied().collect();
                hits.above[at].extend(further);
            }
        }
        let is_unclear = Cell::new(hits.is_unclear);
        let is_made = |(own, near): &(usize, Found)| {
            let is_above = |(above, far): &&(usize, Found)| hits.above[*own].contains(above) && !is_function(far);
            all.iter().find(is_above).is_none_or(|(_, far)| self.counts(near, far, &is_unclear))
        };
        let all: Vec<_> = all.iter().filter(|each| is_made(each)).copied().collect();
        let replaces = |near: &Found, far: &Found| {
            self.is_override(near, far).unwrap_or_else(|| {
                is_unclear.set(true);
                false
            })
        };
        for (at, (own, near)) in all.iter().enumerate() {
            let is_hidden = |(below, other): &(usize, Found)| {
                hits.above[*below].contains(own)
                    && (!is_function(near) || !is_function(other) || self.hides(other) && replaces(other, near))
            };
            if all[..at].iter().any(is_hidden) {
                continue;
            }
            let is_replaced = |(above, far): &&(usize, Found)| {
                let is_said = self.shares_level(near, far);
                is_said && is_function(near) && hits.above[*own].contains(above) && replaces(near, far)
            };
            let level = all[at + 1..].iter().filter(is_replaced).last().map_or(*own, |(above, _)| *above);
            hits.each.push((level, *near));
        }
        hits.is_unclear = is_unclear.get();
        hits
    }

    /// Whether a type of this file stands inside of another one.
    fn is_within(&self, ty: ThingKey, other: ThingKey) -> bool {
        let is_of = |scope: &Scope, key| {
            matches!(scope.opening, Some(Opening::MembersOf(of)) if matches!(self.facts.terms[of], Term::This { class, .. }
                if self.type_key(self.file, class) == Some(key)))
        };
        let own = self.facts.scopes.iter().filter(|(_, scope)| is_of(scope, ty));
        own.into_iter().any(|(id, _)| self.facts.scopes_from(id).any(|(_, scope)| is_of(scope, other)))
    }

    /// Whether a method takes the same as one of a type above its own, so that it hides that one. Nothing if nobody knows.
    fn is_override(&self, near: &Found, far: &Found) -> Option<bool> {
        let own = self.item_of(near.symbol)?;
        self.is_alike(self.type_at(near.symbol.file, own.container).as_ref(), near, far)
    }

    /// Whether two members take the same, as a type sees them that has both. Nothing if nobody knows.
    fn is_alike(&self, owner: Option<&Ty<'g>>, near: &Found, far: &Found) -> Option<bool> {
        if !is_function(near) || !is_function(far) {
            return Some(is_function(near) == is_function(far));
        }
        let (near, far) = (self.item_of(near.symbol)?, self.item_of(far.symbol)?);
        let params = |item: &Item<'g>| -> Option<Vec<_>> {
            let list = item.place.signature(item.signature?).params;
            let is_place = |tag: Tag<Name, u64>| tag.marks.has(Marks::PLACE);
            Some(tagged(item.place, list).into_iter().map(is_place).zip(item.place.list(list)).collect())
        };
        let (own, others, count) = (params(&near)?, params(&far)?, near.type_parameters());
        let is_alike = own.iter().map(|(is_place, _)| is_place).eq(others.iter().map(|(is_place, _)| is_place));
        if !is_alike || count != far.type_parameters() {
            return Some(false);
        }
        // The type parameters of both are the same ones.
        let same: Rc<[_]> = (0..count).map(|at| Ty::Outside(Origin::Named(Name::new(&format!("`{at}"))))).collect();
        let given = |item: &Item<'g>| -> Vec<_> {
            let of_type = owner.and_then(|owner| self.arguments(owner, item));
            of_type.into_iter().chain([(item.first_type_parameter(), same.clone())]).collect()
        };
        let (of_near, of_far) = (given(&near), given(&far));
        let mut is_known = true;
        for ((_, own), (_, other)) in own.into_iter().zip(others) {
            let one = self.eval_value(own).with_each(&of_near);
            let two = self.eval_value(other).with_each(&of_far);
            if self.takes(&one, &two, true) != Fit::Same {
                if !has_unknown(&one) && !has_unknown(&two) {
                    return Some(false);
                }
                is_known = false;
            }
        }
        is_known.then_some(true)
    }

    fn all_above(&self, own: ThingKey, is_interface: bool) -> Above {
        let mut found = Above::default();
        if is_interface {
            found.interfaces.push(own);
        } else {
            found.classes.push(own);
        }
        let mut open = vec![(own, is_interface)];
        while let Some((key, is_interface)) = open.pop() {
            for base in self.bases(key) {
                let is_class = base.kind == BaseKind::Extends && !is_interface;
                // What a class above asks for has its members there already.
                let is_asked = is_interface || key == own;
                match self.eval_value(base.written).unapplied() {
                    Ty::Named { key, kind: DeclKind::Interface, .. } if !found.interfaces.contains(&key) => {
                        if is_asked {
                            found.interfaces.push(key);
                            open.push((key, true));
                        }
                    }
                    Ty::Named { key, kind: DeclKind::Class, .. } if !found.classes.contains(&key) => {
                        found.classes.push(key);
                        open.push((key, false));
                    }
                    Ty::Named { .. } => {}
                    Ty::Outside(origin) if is_class => found.is_open |= !self.is_harmless(origin),
                    Ty::Outside(Origin::Named(name)) if is_asked => found.asked.push(Some(name)),
                    Ty::Outside(_) | Ty::Plain if is_asked => found.asked.push(None),
                    Ty::Outside(_) | Ty::Plain => {}
                    _ => found.is_open = true,
                }
            }
        }
        found
    }

    fn slots(&self, own: &Ty<'g>, name: Name) -> Slots {
        let mut found = Slots::default();
        let Some((key, Some(symbol))) = own.thing() else { return found };
        let is_interface = self.item_of(symbol).is_some_and(|item| item.kind == DeclKind::Interface);
        let above = self.all_above(key, is_interface);
        let declared = |key: &ThingKey| {
            let known = self.declared(*key, name, Meaning::VALUE).found.into_iter();
            known.filter(|each| !is_type(each.kind)).collect::<Vec<_>>()
        };
        let here: Vec<_> = above.classes.first().map(&declared).unwrap_or_default();
        let further: Vec<_> = above.classes.iter().skip(1).flat_map(&declared).collect();
        for near in here.iter().filter(|each| self.overrides(each)) {
            if !self.tie(own, near, &further, &mut found) {
                found.outside.push(near.symbol);
            }
        }
        // Only what every code can call stands for what an interface asks for.
        let open: Vec<_> = here.iter().chain(&further).filter(|each| is_shown(each.flags)).copied().collect();
        for asked in above.interfaces.iter().filter(|_| !is_interface).flat_map(&declared) {
            if !self.tie(own, &asked, &open, &mut found) {
                found.missing.push(asked.symbol);
            }
        }
        let is_asked = above.asked.iter().any(|asked| self.can_ask(*asked, name));
        found.outside.extend(open.iter().filter(|_| is_asked).map(|each| each.symbol));
        let seen = here.iter().filter(|each| above.is_open && !each.flags.has(Flags::PRIVATE));
        found.outside.extend(seen.map(|each| each.symbol));
        found
    }

    /// Ties a member to the first of some others that takes the same. No if there certainly is none.
    fn tie(&self, own: &Ty<'g>, one: &Found, others: &[Found], found: &mut Slots) -> bool {
        let is_static = |each: &Found| each.flags.has(Flags::STATIC);
        let mut is_known = true;
        for other in others.iter().filter(|other| is_static(other) == is_static(one)) {
            match self.is_alike(Some(own), one, other) {
                Some(true) => {
                    found.tied.push((one.symbol, other.symbol));
                    return true;
                }
                Some(false) => {}
                None => {
                    found.unknown.push((one.symbol, other.symbol));
                    is_known = false;
                }
            }
        }
        !is_known
    }
}

pub(super) fn is_function(found: &Found) -> bool {
    found.kind == DeclKind::Function
}

/// Whether code outside of a type and of those below it sees a member.
pub(super) fn is_shown(flags: Flags) -> bool {
    !flags.has(Flags::PRIVATE) && (!flags.has(Flags::GUARDED) || flags.has(Flags::INTERNAL))
}

fn has_unknown(ty: &Ty) -> bool {
    match ty {
        Ty::Unknown => true,
        Ty::Pointer(of) | Ty::Sequence(of) => has_unknown(of),
        Ty::Applied(of, given) => has_unknown(of) || given.iter().any(has_unknown),
        _ => false,
    }
}
