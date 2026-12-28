//! Which members of related types have to keep one name in C#: a method and the one whose place it takes, and what an
//! interface asks for with the member that a type has for it.
//!
//! Each type answers for itself. A class can also bring an inherited member together with an interface that the class of
//! the member has never heard of.

use super::csharp::LOST;
use super::csharp_members::is_shown;
use super::csharp_platform::{can_ask, is_harmless, OF_OBJECT};
use super::*;
use crate::engine::facts::{BaseKind, DeclKind};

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
struct Above {
    /// The type itself, if it is no interface, and the classes that it extends, the nearest first.
    classes: Vec<ThingKey>,
    /// What it asks for itself, and what those ask for.
    interfaces: Vec<ThingKey>,
    /// The same from outside, by their names.
    asked: Vec<Option<Name>>,
    /// Whether a class from outside is above it that can find members by their names, or something that nobody knows.
    is_open: bool,
}

pub(crate) fn csharp_slots(file: FileId, facts: &FileFacts, reader: Reader, path: TypePath, name: Name) -> Slots {
    let resolver = Resolver::new(file, facts, reader);
    resolver.type_at(file, path).map_or_else(Slots::default, |own| resolver.csharp_slots(&own, name))
}

/// Whether every type has a member of the name.
pub(crate) fn csharp_is_of_object(name: Name) -> bool {
    OF_OBJECT.contains(&name)
}

/// What an interface asks for that a member stands for with the name of the interface in front: `int IShape.Area => 1`.
/// Nothing for any other member.
pub(crate) fn csharp_stands_for(file: FileId, facts: &FileFacts, reader: Reader, id: DeclId) -> Option<Resolution> {
    Resolver::new(file, facts, reader).csharp_stands_for(id)
}

impl<'g> Resolver<'g> {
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
                    Ty::Outside(origin) if is_class => found.is_open |= !is_harmless(origin),
                    Ty::Outside(Origin::Named(name)) if is_asked => found.asked.push(Some(name)),
                    Ty::Outside(_) | Ty::Plain if is_asked => found.asked.push(None),
                    Ty::Outside(_) | Ty::Plain => {}
                    _ => found.is_open = true,
                }
            }
        }
        found
    }

    fn csharp_slots(&self, own: &Ty<'g>, name: Name) -> Slots {
        let mut found = Slots::default();
        let Some((key, Some(symbol))) = own.thing() else { return found };
        let is_interface = self.item_of(symbol).is_some_and(|item| item.kind == DeclKind::Interface);
        let above = self.all_above(key, is_interface);
        let declared = |key: &ThingKey| {
            let known = self.csharp_declared(*key, name, Meaning::VALUE).found.into_iter();
            known.filter(|each| !is_type(each.kind)).collect::<Vec<_>>()
        };
        let here: Vec<_> = above.classes.first().map(&declared).unwrap_or_default();
        let further: Vec<_> = above.classes.iter().skip(1).flat_map(&declared).collect();
        for near in here.iter().filter(|each| each.flags.has(Flags::OVERRIDES)) {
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
        let is_asked = above.asked.iter().any(|asked| can_ask(*asked, name));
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

    fn csharp_stands_for(&self, id: DeclId) -> Option<Resolution> {
        let decl = &self.facts.decls[id];
        if !decl.flags.has(Flags::REPLACED) || !decl.flags.has(Flags::MEMBER) || is_type(decl.kind) {
            return None;
        }
        let mut bases = self.facts.bases.iter().filter(|base| base.kind == BaseKind::Implements && base.at.is_none());
        let base = bases.find(|base| self.facts.scopes[base.scope].decl == Some(id))?;
        let ty = self.eval_value(self.own(base.term)).unapplied();
        if matches!(ty, Ty::Outside(_) | Ty::Plain) {
            return Some(Resolution::External);
        }
        let Some(((key, _), own)) = ty.thing().zip(self.type_key(self.file, decl.path)) else { return Some(LOST) };
        let symbol = Symbol { file: self.file, stable: decl.stable };
        let own = Found { symbol, kind: decl.kind, flags: decl.flags, ty: own };
        let owner = self.type_at(self.file, decl.container);
        let mut asked = self.csharp_declared(key, self.facts.name(decl.name), Meaning::VALUE).found;
        asked.retain(|asked| self.is_alike(owner.as_ref(), &own, asked) != Some(false));
        Some(self.thing(&asked, Reason::SeveralMembers).unwrap_or(LOST))
    }
}
