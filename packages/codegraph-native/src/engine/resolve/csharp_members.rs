//! Which member of a type a name means in C#, and which of several methods a call runs.
//!
//! A type has what it declares and what the types above it declare, of which the nearest counts. A call runs a method of
//! the nearest type that has one for its arguments. Nothing here ranks conversions: an argument certainly fits, certainly
//! does not, or nobody knows. So a method is certain if it is the only one left, or if it asks for exactly the types of the
//! arguments. A type from a package has methods that nobody sees. Below one, a method has to fit for certain.

use super::calls::{fit, tagged};
use super::csharp::{HIDDEN, LOST, MISSING};
use super::csharp_platform::{basic_has, function_type, is_collection_without, OF_OBJECT};
use super::*;
use crate::engine::answers::is_type;
use crate::engine::facts::{DeclKind, Marks, Part, Scope, Tag};
use crate::engine::tables::Item;

/// What a type has under a name, itself or from one above it.
#[derive(Default)]
pub(super) struct Hits {
    /// The nearest first, without what another one hides. Each has the number of the type that counts for calls: an
    /// `override` stands for the method that it replaces.
    each: Vec<(usize, Found)>,
    /// By the number of a type, the numbers of all types above it.
    above: Vec<Vec<usize>>,
    /// Whether a type from a package is among those above.
    pub is_open: bool,
    /// Whether a tool can have written a part of one of those above.
    pub is_partial: bool,
    /// Whether nobody knows what all of those above it are.
    pub is_lost: bool,
    /// Whether one of the types has a word of the name that nobody understood, which can be one more.
    is_unclear: bool,
}

/// Whether an argument can take a parameter.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Fit {
    No,
    Unknown,
    Yes,
    /// It has exactly the type that the parameter asks for.
    Same,
}

/// A call as its arguments show it.
struct Call<'g> {
    args: Vec<(Tag<Name, u64>, Written<'g>)>,
    /// The number of written type arguments, if it has any.
    types: Option<usize>,
    callee: TermId,
    /// Whether only static methods run here, or only others. Nothing if nobody can tell, or if no type has both.
    is_static: Option<bool>,
}

/// A method that the number of arguments, their labels and the type arguments of a call allow.
struct Choice<'g> {
    level: usize,
    found: Found,
    item: Item<'g>,
    params: Vec<(Tag<Name, u64>, Written<'g>)>,
    /// The number of the parameter that takes each argument.
    taken: Vec<Option<usize>>,
    fit: Fit,
    access: Fit,
}

impl Hits {
    pub fn is_empty(&self) -> bool {
        self.each.is_empty() && !self.is_unclear
    }
}

impl<'g> Resolver<'g> {
    pub(super) fn csharp_hits(&self, ty: ThingKey, name: Name, meaning: Meaning) -> Rc<Hits> {
        let asked = (ty, meaning, name);
        if let Some(known) = self.memory.csharp.hits.borrow().get(&asked) {
            return known.clone();
        }
        let (mut hits, mut types, mut all) = (Hits::default(), vec![ty], Vec::<(usize, Found)>::new());
        while let Some(key) = types.get(hits.above.len()).copied() {
            let (at, known, brought) = (hits.above.len(), self.csharp_declared(key, name, meaning), self.brought(key));
            hits.is_open |= brought.is_open;
            hits.is_partial |= brought.is_partial;
            hits.is_lost |= brought.is_lost;
            hits.is_unclear |= known.is_open;
            let hidden_private = |found: &Found| {
                let private_only = found.flags.has(Flags::PRIVATE) && !found.flags.has(Flags::GUARDED);
                at > 0 && private_only && !self.is_within(ty, key)
            };
            all.extend(known.found.into_iter().filter(|found| !hidden_private(found)).map(|found| (at, found)));
            let numbers = brought.types.iter().map(|base| {
                types.iter().position(|known| known == base).unwrap_or_else(|| {
                    types.push(*base);
                    types.len() - 1
                })
            });
            let numbers = numbers.collect();
            hits.above.push(numbers);
        }
        for at in 0..types.len() {
            let mut next = 0;
            while let Some(base) = hits.above[at].get(next).copied() {
                next += 1;
                let further: Vec<_> =
                    hits.above[base].iter().filter(|each| !hits.above[at].contains(each)).copied().collect();
                hits.above[at].extend(further);
            }
        }
        let is_unclear = Cell::new(hits.is_unclear);
        // A record makes no property for its parameter where a type above it has the same one.
        let is_made = |(own, near): &(usize, Found)| {
            let is_above = |(above, far): &&(usize, Found)| hits.above[*own].contains(above) && !is_function(far);
            let Some((_, far)) = all.iter().find(is_above).filter(|_| near.flags.has(Flags::OPTIONAL)) else {
                return true;
            };
            let ty = |found: &Found| self.item_of(found.symbol).map_or(Ty::Unknown, |item| self.type_of_item(item));
            let fit = self.csharp_takes(&ty(near), &ty(far), true);
            let is_open = fit == Fit::Unknown || fit == Fit::Same && far.flags.has(Flags::OVERRIDABLE);
            is_unclear.set(is_unclear.get() || is_open);
            is_open || fit != Fit::Same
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
                let restricted = other.flags.has(Flags::PRIVATE | Flags::GUARDED | Flags::INTERNAL)
                    && !other.flags.has(Flags::OVERRIDES);
                hits.above[*below].contains(own)
                    && (!is_function(near) || !is_function(other) || !restricted && replaces(other, near))
            };
            if all[..at].iter().any(is_hidden) {
                continue;
            }
            let is_replaced = |(above, far): &&(usize, Found)| {
                let is_said = near.flags.has(Flags::OVERRIDABLE) && far.flags.has(Flags::OVERRIDABLE);
                is_said && is_function(near) && hits.above[*own].contains(above) && replaces(near, far)
            };
            let level = all[at + 1..].iter().filter(is_replaced).last().map_or(*own, |(above, _)| *above);
            hits.each.push((level, *near));
        }
        hits.is_unclear = is_unclear.get();
        let hits = Rc::new(hits);
        self.memory.csharp.hits.borrow_mut().insert(asked, hits.clone());
        hits
    }

    /// A nested type can see members of its enclosing type that another subtype cannot inherit.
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
    pub(super) fn is_alike(&self, owner: Option<&Ty<'g>>, near: &Found, far: &Found) -> Option<bool> {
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
            if self.csharp_takes(&one, &two, true) != Fit::Same {
                if !has_unknown(&one) && !has_unknown(&two) {
                    return Some(false);
                }
                is_known = false;
            }
        }
        is_known.then_some(true)
    }

    /// What a type has under a name: a type inside of it, or the members of which one is meant.
    pub(super) fn csharp_inside(&self, ty: ThingKey, name: Name, meaning: Meaning) -> Resolution {
        let hits = self.csharp_hits(ty, name, meaning);
        let found: Vec<_> = hits.each.iter().map(|(_, found)| *found).collect();
        if hits.is_unclear {
            return LOST;
        }
        self.thing(&found, Reason::SeveralMembers).unwrap_or_else(|| match () {
            _ if hits.is_lost => LOST,
            // A package can have a type inside of a class, but nobody writes its name alone.
            _ if hits.is_open && meaning == Meaning::VALUE => HIDDEN,
            _ => MISSING,
        })
    }

    /// What a name behind a value means.
    pub(super) fn csharp_of_value(&self, receiver: &Ty<'g>, name: Name) -> Resolution {
        let of = match self.csharp_plain(receiver) {
            Ty::Unknown | Ty::Parameter { .. } | Ty::PerBuild(_) | Ty::Module(_) => {
                return Resolution::Unresolved(Reason::UnknownReceiver);
            }
            // `size?.Value`, and what the project adds to such values.
            Ty::Pointer(_) => None,
            ty => ty.unapplied().thing(),
        };
        let found = of.map_or(MISSING, |(key, _)| self.csharp_inside(key, name, Meaning::VALUE));
        if ![MISSING, HIDDEN].contains(&found) {
            return found;
        }
        if let Some((key, symbol)) = of {
            if found == MISSING && self.can_have_more(key, symbol, name) {
                return MISSING;
            }
        }
        // Nobody declares it, so a package does, unless the project has a function for such values.
        let mut added = self.reader.extensions(self.unit, name).found;
        // A function has a row for its class and one for what holds the class.
        added.dedup_by_key(|each| each.symbol);
        added.retain(|each| self.can_extend(each.symbol, receiver));
        if added.is_empty() || OF_OBJECT.contains(&name) {
            self.of_package(name)
        } else {
            self.at_most(added.into_iter().map(|each| each.symbol), Reason::Unsupported)
        }
    }

    /// Whether a function can take the value as its first argument.
    fn can_extend(&self, function: Symbol, value: &Ty<'g>) -> bool {
        let own = self.item_of(function).and_then(|item| {
            let first = item.place.list(item.place.signature(item.signature?).params).next()?;
            Some(self.eval_value(first))
        });
        own.is_none_or(|own| self.csharp_takes(value, &own, true) != Fit::No)
    }

    /// Whether a tool can have written a part of a type or of one above it, which then has names that nobody here sees.
    pub(super) fn can_have_more(&self, key: ThingKey, symbol: Option<Symbol>, name: Name) -> bool {
        let is_part = |symbol| self.item_of(symbol).is_some_and(|item| item.flags.has(Flags::PART));
        !OF_OBJECT.contains(&name)
            && (symbol.is_some_and(is_part) || self.csharp_hits(key, name, Meaning::VALUE).is_partial)
    }

    fn access(&self, id: UseId, symbol: Symbol, flags: Flags, before: Option<ThingKey>) -> Fit {
        let internal = flags.has(Flags::INTERNAL);
        let protected = flags.has(Flags::GUARDED);
        let private = flags.has(Flags::PRIVATE);
        if flags.has(Flags::LOCAL) || !(internal || protected || private) {
            return Fit::Yes;
        }
        let together = || super::csharp::relation(&self.reader, self.file, symbol.file) == Relation::Together;
        let needs_assembly = internal || (private && protected);
        let assembly = if needs_assembly { self.csharp_assembly(symbol.file) } else { Fit::No };
        if !private && (!protected || assembly == Fit::Yes) {
            return assembly;
        }
        let Some(item) = self.item_of(symbol) else { return Fit::Unknown };
        let Some(owner) = self.type_key(symbol.file, item.container) else { return Fit::Unknown };
        let place = self.facts.uses[id].place;
        let mut can_see = Fit::No;
        for (scope, _) in self.csharp_blocks(id).into_iter().filter(|(_, is_type)| *is_type) {
            if scope == owner && together() {
                return Fit::Yes;
            }
            if !protected {
                continue;
            }
            let is_base = matches!(place, Place::Member(of) if matches!(self.facts.terms[of], Term::Cast(base)
                if self.bases(scope).iter().any(|each| each.written.id().2 == base && each.written.file() == self.file)));
            let receiver = before.filter(|_| !is_base && !flags.has(Flags::STATIC) && !is_type(item.kind));
            let needed = receiver.map_or(Fit::Yes, |key| self.derives(key, scope));
            can_see = can_see.max(self.derives(scope, owner).min(needed));
        }
        if private { can_see.min(assembly) } else { can_see.max(assembly) }
    }

    fn derives(&self, key: ThingKey, base: ThingKey) -> Fit {
        if key == base {
            return Fit::Yes;
        }
        self.bounded(Fit::Unknown, || {
            let brought = self.brought(key);
            let outside = if brought.is_open || brought.is_lost { Fit::Unknown } else { Fit::No };
            brought.types.iter().fold(outside, |best, key| best.max(self.derives(*key, base)))
        })
    }

    fn checked_access(&self, id: UseId, found: Resolution) -> Resolution {
        let restricted = Flags::PRIVATE | Flags::INTERNAL | Flags::GUARDED;
        let Some(item) = self.item_behind(found).filter(|item| item.flags.has(restricted)) else { return found };
        let before = match self.facts.uses[id].place {
            Place::Member(of) => self.eval_value(self.own(of)).unapplied().thing().map(|(key, _)| key),
            _ => None,
        };
        match self.access(id, item.symbol, item.flags, before) {
            Fit::No => MISSING,
            Fit::Unknown => self.at_most(std::iter::once(item.symbol), Reason::MayBeHidden),
            _ => found,
        }
    }

    /// What a use means out of all that its name can mean there: the method that a call runs, or for `Size.Empty`, where a
    /// member has the name of its type, either of the two.
    pub(crate) fn csharp_picked(&self, id: UseId, found: Resolution) -> Resolution {
        match self.facts.uses[id].usage {
            // Documentation names a function without its arguments here, or a type, for which there is another role.
            Usage::Call(None) if self.leads_to_type(found) => Resolution::External,
            Usage::Call(_) => self.csharp_run(id, found),
            // What documentation says about a function names its parameters.
            Usage::Read if self.csharp_call(id).is_some() => self.csharp_run(id, found),
            Usage::Read if self.wrong_type_arity(id, found) => LOST,
            Usage::Read => self.member_or_type(id, self.checked_access(id, found)),
            _ => self.checked_access(id, found),
        }
    }

    fn leads_to_type(&self, found: Resolution) -> bool {
        self.first_target(found).and_then(|symbol| self.item_of(symbol)).is_some_and(|item| is_type(item.kind))
    }

    fn wrong_type_arity(&self, id: UseId, found: Resolution) -> bool {
        let Some(item) = self.item_behind(found).filter(|item| is_type(item.kind)) else { return false };
        let Some(&term) = self.csharp_terms().get(&id) else { return false };
        matches!(self.facts.terms[term], Term::Applied { args, .. } if args.range().len() != item.type_parameters())
    }

    /// Whether a name stands where a pattern has a type or a constant.
    fn is_tested(&self, id: UseId) -> bool {
        self.csharp_terms().get(&id).is_some_and(|term| matches!(self.facts.terms[*term], Term::TypeOf(_)))
    }

    /// A member and its type can have one name. What stands behind the dot says which of them is meant.
    fn member_or_type(&self, id: UseId, found: Resolution) -> Resolution {
        let name = self.name_of(id);
        let Some(member) = self.item_behind(found).filter(|item| !is_type(item.kind)) else {
            return if self.is_inherited(id, found) { Resolution::External } else { found };
        };
        // Neither a property nor a method is a constant, so `any is Shape` means the type.
        let is_constant = member.flags.has(Flags::STATIC) && member.kind != DeclKind::Function;
        let is_no_constant = !is_constant && self.is_tested(id);
        let Typing::Written(term) = member.typing else { return if is_no_constant { LOST } else { found } };
        let written = member.written(term);
        let written = if let Term::Pointer(of) = written.term() { written.at(of) } else { written };
        let ty = if let Term::Name(ty) = written.term() { Some(ty) } else { None };
        let Some(_) = ty.filter(|ty| written.name(*ty).name == name) else {
            return if is_no_constant { LOST } else { found };
        };
        let value = self.eval_value(written).unapplied();
        // Nobody knows what a type means that a package could have as well.
        let nothing = if value.is_of_platform() { Resolution::External } else { LOST };
        let ty = value.thing();
        if is_no_constant {
            return ty.map_or(nothing, |(_, symbol)| symbol.map_or(LOST, Resolution::Target));
        }
        let Some(asked) = self.behind(id) else {
            // Nobody understood the word behind the dot.
            let (own, next) = (&self.facts.uses[id], self.facts.uses.as_slice().get(id.index() + 1));
            let is_lost = next.is_some_and(|next| next.place == Place::Unplaced && next.span.start == own.span.end + 1);
            return if is_lost { LOST } else { found };
        };
        let each = &self.facts.uses[id];
        // `this.Color` is no type.
        if each.place != Place::Bare {
            return found;
        }
        // What a field gets first sees no other member of the object: `Color Color { get; } = Color.Red;`
        let mut around = self.facts.scopes_from(each.scope).map(|(_, scope)| scope.kind);
        let is_first = around.find(|kind| *kind != ScopeKind::Block) == Some(ScopeKind::Type);
        if is_first && !member.flags.has(Flags::STATIC) {
            return ty.map_or(nothing, |(_, symbol)| symbol.map_or(found, Resolution::Target));
        }
        let first = ty.and_then(|(key, _)| {
            self.csharp_hits(key, self.facts.name(asked.name), Meaning::VALUE).each.first().map(|(_, first)| *first)
        });
        match (first, ty.and_then(|(_, symbol)| symbol)) {
            (Some(first), Some(ty)) if first.flags.has(Flags::STATIC) || is_type(first.kind) => Resolution::Target(ty),
            (Some(_), _) => found,
            // Every value has it: `Color.ToString()`.
            (None, _)
                if ["GetHashCode", "GetType", "ToString"].map(Name::new).contains(&self.facts.name(asked.name)) =>
            {
                found
            }
            (None, ty) => match self.as_shared(found) {
                Resolution::Target(own) => self.at_most([own].into_iter().chain(ty), Reason::SeveralMembers),
                found => found,
            },
        }
    }

    /// Whether a name before a dot is one that a type around has from a package, although a type of the project has the name
    /// too: `User.Identity` in a controller, beside a class `User` without anything of the name `Identity`.
    fn is_inherited(&self, id: UseId, found: Resolution) -> bool {
        let Some(asked) = self.behind(id).filter(|_| self.facts.uses[id].place == Place::Bare) else { return false };
        let Ty::TypeName(ty) = self.type_of(found) else { return false };
        let Ty::Named { key, symbol, kind } = ty.as_ref().clone().unapplied() else { return false };
        let name = self.facts.name(asked.name);
        let hits = self.csharp_hits(key, name, Meaning::VALUE);
        let is_known =
            hits.is_empty() && !hits.is_open && !hits.is_lost && !self.can_have_more(key, Some(symbol), name);
        is_known && is_type(kind) && !OF_OBJECT.contains(&name) && self.can_inherit(id)
    }

    /// The calls of the file by the name that they call or construct, and the patterns by the name that they start with.
    fn csharp_terms(&self) -> &HashedMap<UseId, TermId> {
        self.memory.csharp.terms.get_or_init(|| {
            let name = |of: TermId| match self.facts.terms[of] {
                Term::Name(id) => Some(id),
                Term::Applied { base, .. } => match self.facts.terms[base] {
                    Term::Name(id) => Some(id),
                    _ => None,
                },
                _ => None,
            };
            let calls = self.facts.terms.iter().filter_map(|(call, term)| match *term {
                Term::Call { callee: of, .. } | Term::Construct(of, _) | Term::TypeOf(of) => Some((name(of)?, call)),
                Term::Applied { base, .. } => Some((name(base)?, call)),
                _ => None,
            });
            let mut terms = HashedMap::default();
            for (id, term) in calls {
                if matches!(self.facts.terms[term], Term::Applied { .. }) {
                    terms.entry(id).or_insert(term);
                } else {
                    terms.insert(id, term);
                }
            }
            terms
        })
    }

    fn csharp_call(&self, id: UseId) -> Option<Call<'g>> {
        let term = *self.csharp_terms().get(&id)?;
        let (Term::Call { callee, args } | Term::Construct(callee, args)) = self.facts.terms[term] else { return None };
        let place = self.own(callee);
        let types = if let Term::Applied { args, .. } = place.term() { Some(args.range().len()) } else { None };
        Some(Call {
            args: tagged(place, args).into_iter().zip(place.list(args)).collect(),
            types,
            callee,
            is_static: None,
        })
    }

    /// The type of an argument of a call.
    pub(super) fn csharp_argument(&self, id: UseId, place: usize) -> Option<Ty<'g>> {
        let call = self.csharp_call(id)?;
        call.args.get(place).map(|(_, arg)| self.eval_value(*arg))
    }

    /// The types that code writes behind the name of the method that it calls.
    pub(super) fn given_types(&self, id: UseId) -> Vec<Ty<'g>> {
        let callee = self.csharp_call(id).map(|call| self.own(call.callee));
        let list = callee.and_then(|callee| {
            if let Term::Applied { args, .. } = callee.term() {
                Some(callee.list(args))
            } else {
                None
            }
        });
        list.into_iter().flatten().map(|ty| self.eval_value(ty)).collect()
    }

    /// The method that a call runs.
    fn csharp_run(&self, id: UseId, found: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        let (name, Some(mut call)) = (self.name_of(id), self.csharp_call(id)) else {
            return self.checked_access(id, found);
        };
        let is_bare = !matches!(each.place, Place::Member(_));
        // The scopes of the file came upon something else, or upon what nobody understands.
        if is_bare && !matches!(found, Resolution::Target(_) | Resolution::Several(_) | Resolution::OneOf(_)) {
            return found;
        }
        // A type or a namespace of the name comes before what `using static` brings, and nobody can call one.
        let is_no_function = |item: Item| is_type(item.kind) || item.kind == DeclKind::Namespace;
        if is_bare && self.item_behind(found).is_some_and(is_no_function) {
            return if call.types.is_some() { LOST } else { found };
        }
        let receiver = match each.place {
            Place::Member(of) => Some(self.seen_from(each.scope, self.eval(self.own(of)))),
            _ => None,
        };
        let hits = match &receiver {
            Some(Ty::TypeName(ty)) => ty.as_ref().clone().unapplied().thing(),
            Some(Ty::Unknown) => return found,
            Some(value) => self.csharp_plain(value).unapplied().thing(),
            None => None,
        };
        let of = hits.and_then(|(_, symbol)| symbol);
        let before = hits.map(|(key, _)| key);
        let hits = match hits {
            Some((key, _)) => self.csharp_hits(key, name, Meaning::VALUE),
            None if is_bare => self.csharp_around(id, name),
            None => Rc::default(),
        };
        if hits.is_unclear {
            return LOST;
        }
        // A call passes over a value that nobody can call: `shapes.Count()` beside a property `Count`.
        let is_callable = |(_, found): &&(usize, Found)| is_function(found) || self.can_be_called(found.symbol);
        let access = |found: &Found| self.access(id, found.symbol, found.flags, before);
        let mut callable = hits.each.iter().filter(is_callable).filter(|(_, found)| access(found) != Fit::No).peekable();
        if let Some((_, first)) = callable.peek().filter(|(_, first)| !is_function(first)) {
            return self.checked_access(id, self.found(first));
        }
        let functions: Vec<_> = callable.filter(|(_, found)| is_function(found)).collect();
        let is_static = |(_, found): &&(usize, Found)| found.flags.has(Flags::STATIC);
        if functions.iter().any(is_static) && !functions.iter().all(is_static) {
            call.is_static = self.wants_static(id, of, matches!(receiver, Some(Ty::TypeName(_))));
        }
        let given = |item: &Item<'g>| self.csharp_given(id, item, &call, &[], false);
        let choices = functions.iter();
        let choices = choices.filter_map(|(level, found)| {
            let mut choice = self.csharp_choice(&call, *level, *found, false)?;
            choice.access = access(found);
            Some(choice)
        }).collect();
        let value = receiver.filter(|receiver| !matches!(receiver, Ty::TypeName(_)));
        // If the method does not take the arguments, a function for such values can.
        let others = value.as_ref().map_or(Vec::new(), |value| {
            let mut others = self.reader.extensions(self.unit, name).found;
            // One has a row for its class and one for what holds the class.
            others.dedup_by_key(|each| each.symbol);
            others.retain(|each| self.csharp_choice(&call, 0, *each, true).is_some());
            others.retain(|each| self.access(id, each.symbol, each.flags, None) != Fit::No);
            others.retain(|each| self.can_extend(each.symbol, value));
            others
        });
        match self.csharp_choose(choices, &call, given, &hits, others.is_empty(), false) {
            Some(Resolution::OneOf(set)) if !others.is_empty() => {
                let own = self.sets.borrow()[set as usize].targets.clone();
                let own = own.iter().filter_map(|target| match target {
                    Target::Declaration(symbol) => Some(*symbol),
                    Target::File(_) => None,
                });
                return self.at_most(own.chain(others.iter().map(|each| each.symbol)), Reason::SeveralMembers);
            }
            Some(run) => return run,
            None => {}
        }
        let has_value = value.is_some();
        let is_of_object = OF_OBJECT.contains(&name) && call.args.is_empty();
        if let Some(value) = value.filter(|_| !is_of_object) {
            if let Some(run) = self.csharp_added(id, name, &call, &value) {
                return run;
            }
            if hits.each.is_empty() && matches!(found, Resolution::OneOf(_)) {
                return Resolution::External;
            }
        }
        let left: Vec<_> = if functions.is_empty() {
            hits.each.iter().filter(|(_, found)| access(found) != Fit::No).collect()
        } else {
            functions
        };
        match left[..] {
            [] if !hits.each.is_empty() => self.of_package(name),
            [] if call.types.is_some() && self.leads_to_type(found) => LOST,
            [] => self.checked_access(id, found),
            _ if left.iter().any(|(_, found)| access(found) == Fit::Unknown) =>
                self.at_most(left.iter().map(|(_, found)| found.symbol), Reason::MayBeHidden),
            _ if hits.is_lost => LOST,
            // The type from the package has the one that fits.
            _ if hits.is_open => Resolution::External,
            // Nothing else can be meant: the method changed, and this call did not follow yet.
            [(_, only)] if !has_value || !self.can_be_extended(id) => {
                self.unfit.borrow_mut().push(id);
                self.found(only)
            }
            [(_, only)] => self.at_most(std::iter::once(only.symbol), Reason::MayBeHidden),
            _ => self.at_most(left.iter().map(|(_, found)| found.symbol), Reason::SeveralMembers),
        }
    }

    /// Whether a package can have a function for any value here, because some `using` around opens a namespace of it.
    fn can_be_extended(&self, id: UseId) -> bool {
        let spaces = self.csharp_blocks(id).into_iter().filter(|(_, is_type)| !is_type);
        let mut brought = spaces.map(|(key, _)| self.brought(key));
        brought.any(|brought| brought.is_open || brought.is_lost || brought.perhaps.is_some())
    }

    /// See [`Call::is_static`]. `of` is the type before the dot, and `is_name` says that its name stands there.
    fn wants_static(&self, id: UseId, of: Option<Symbol>, is_name: bool) -> Option<bool> {
        match self.facts.uses[id].place {
            Place::Member(before) => (!self.is_value_and_type(before, of, is_name)).then_some(is_name),
            _ => self.has_no_value(id).then_some(true),
        }
    }

    /// Whether a name before a dot means the type and also a value of it: `Color.Of()` beside a property `Color`.
    fn is_value_and_type(&self, before: TermId, of: Option<Symbol>, is_name: bool) -> bool {
        let Term::Name(before) = self.facts.terms[before] else { return false };
        let name = self.name_of(before);
        let is_same = of.and_then(|of| self.item_of(of)).is_some_and(|of| of.name == name);
        let has_value = || self.csharp_around(before, name).each.iter().any(|(_, found)| !is_type(found.kind));
        is_same && self.facts.uses[before].place == Place::Bare && (!is_name || has_value())
    }

    /// Whether a bare name stands where no `this` is at hand: in something static, or in what a field gets first.
    fn has_no_value(&self, id: UseId) -> bool {
        let around = self.facts.scopes_from(self.facts.uses[id].scope).map(|(_, scope)| scope);
        let mut members = around.take_while(|scope| scope.kind != ScopeKind::Type).filter_map(|scope| scope.decl);
        let member = members.find(|own| self.facts.decls[*own].flags.has(Flags::MEMBER));
        member.is_none_or(|own| self.facts.decls[own].flags.has(Flags::STATIC))
    }

    /// What the nearest type around a name has, or what `using static` brings.
    fn csharp_around(&self, id: UseId, name: Name) -> Rc<Hits> {
        for block in self.csharp_blocks(id) {
            let hits = match block {
                (key, true) => self.csharp_hits(key, name, Meaning::VALUE),
                (key, false) => {
                    let mut all = Hits::default();
                    for (at, ty) in self.static_holders(&self.brought(key), name, Meaning::VALUE).iter().enumerate() {
                        let known = self.csharp_declared(*ty, name, Meaning::VALUE);
                        let shown = known.found.into_iter().filter(is_brought);
                        all.each.extend(shown.map(|found| (at, found)));
                        all.is_unclear |= known.is_open;
                    }
                    Rc::new(all)
                }
            };
            if !hits.each.is_empty() {
                return hits;
            }
        }
        Rc::default()
    }

    /// The types and the blocks of namespaces around a name from the inside out, and whether each is a type.
    fn csharp_blocks(&self, id: UseId) -> Vec<(ThingKey, bool)> {
        let scopes = self.facts.scopes_from(self.facts.uses[id].scope);
        let block = |scope: &Scope| {
            let Some(Opening::MembersOf(term)) = scope.opening else { return None };
            let Ty::TypeName(ty) = self.eval(self.own(term)) else { return None };
            if let Ty::Inline(key, symbol) = *ty {
                Some((key, symbol.is_some()))
            } else {
                None
            }
        };
        scopes.filter_map(|(_, scope)| block(scope)).collect()
    }

    fn can_be_called(&self, symbol: Symbol) -> bool {
        self.item_of(symbol).is_none_or(|item| is_type(item.kind) || self.csharp_can_run(&self.type_of_item(item)))
    }

    fn csharp_choice(&self, call: &Call<'g>, level: usize, found: Found, is_added: bool) -> Option<Choice<'g>> {
        let item = self.item_of(found.symbol)?;
        let list = item.place.signature(item.signature?).params;
        if call.types.is_some_and(|count| count != item.type_parameters()) {
            return None;
        }
        let all = tagged(item.place, list).into_iter().zip(item.place.list(list));
        let params: Vec<_> = all.skip(usize::from(is_added)).collect();
        let tags = |all: &[(Tag<Name, u64>, Written<'g>)]| all.iter().map(|(tag, _)| *tag).collect::<Vec<_>>();
        let taken = fit(&tags(&call.args), &tags(&params))?;
        Some(Choice { level, found, item, params, taken, fit: Fit::Same, access: Fit::Yes })
    }

    /// The one of several methods that a call certainly runs, or all that it can run. Nothing if none fits. The last one that
    /// is left only runs for certain if nothing else has the name.
    fn csharp_choose(
        &self,
        mut choices: Vec<Choice<'g>>,
        call: &Call<'g>,
        given: impl Fn(&Item<'g>) -> Vec<(usize, Rc<[Ty<'g>]>)>,
        hits: &Hits,
        is_alone: bool,
        is_added: bool,
    ) -> Option<Resolution> {
        let is_sure = !hits.is_open && !hits.is_lost;
        let check_constraints = choices.len() > 1 || !is_sure || !is_alone;
        if is_added || check_constraints {
            for choice in &mut choices {
                let given = given(&choice.item);
                choice.fit = choice.fit.min(self.csharp_fit(call, choice, &given));
                if check_constraints {
                    choice.fit = choice.fit.min(self.is_allowed(&choice.item, &given));
                }
            }
            choices.retain(|choice| choice.fit != Fit::No);
        }
        // What does not take the arguments is no choice, also if it is the only one of the right kind.
        let is_wanted = |choice: &Choice| Some(choice.found.flags.has(Flags::STATIC)) == call.is_static;
        if choices.iter().any(is_wanted) {
            choices.retain(is_wanted);
        }
        let is_near = |choice: &&Choice| {
            !choices.iter().any(|other| hits.above.get(other.level).is_some_and(|above| above.contains(&choice.level)))
        };
        let nearest: Vec<_> = choices.iter().filter(is_near).collect();
        // A method that replaces one of the package can lose against another one there.
        let is_enough = |choice: &&&Choice| {
            let least = if !is_sure && choice.found.flags.has(Flags::OVERRIDABLE) { Fit::Same } else { Fit::Yes };
            choice.fit >= least
        };
        let is_here =
            nearest.iter().any(|choice| is_enough(&choice)) || is_sure && is_alone && nearest.len() == choices.len();
        let mut left: Vec<_> = if is_here { nearest } else { choices.iter().collect() };
        // Whatever else is passed over: a method with exactly these types comes first, then one that is written with them
        // and not with a type parameter, then one without further parameters.
        let is_plain = |choice: &&Choice<'g>| {
            choice.params.iter().all(|(_, ty)| !matches!(self.eval_value(*ty), Ty::Parameter { .. }))
        };
        let is_whole = |choice: &&Choice<'g>| choice.params.len() == call.args.len();
        let is_exact = |choice: &&Choice<'g>| choice.fit == Fit::Same;
        for is_better in [&is_exact as &dyn Fn(&&Choice<'g>) -> bool, &is_plain, &is_whole] {
            if is_here && left.len() > 1 && left.iter().any(|choice| choice.fit == Fit::Same && is_better(choice)) {
                left.retain(|choice| choice.fit == Fit::Same && is_better(choice));
            }
        }
        let (first, others) = left.split_first()?;
        if left.iter().any(|choice| choice.access == Fit::Unknown) {
            return Some(self.at_most(choices.iter().map(|choice| choice.found.symbol), Reason::MayBeHidden));
        }
        let is_part = |other: &&Choice| {
            let both = first.found.flags.has(Flags::PART) && other.found.flags.has(Flags::PART);
            both && first.level == other.level && self.is_override(&first.found, &other.found) == Some(true)
        };
        if is_here && others.iter().all(is_part) {
            let parts: Vec<_> = left.iter().map(|choice| choice.found).collect();
            return self.thing(&parts, Reason::SeveralMembers);
        }
        let reason = if is_sure { Reason::SeveralMembers } else { Reason::MayBeHidden };
        Some(self.at_most(left.iter().map(|choice| choice.found.symbol), reason))
    }

    /// Whether the constraints of a method allow what stands for its type parameters.
    fn is_allowed(&self, item: &Item<'g>, given: &[(usize, Rc<[Ty<'g>]>)]) -> Fit {
        let first = item.first_type_parameter();
        let own = given.iter().filter(|(at, _)| *at == first).flat_map(|(_, types)| types.iter().zip(0..));
        let fits = own.take(item.type_parameters()).flat_map(|(ty, at)| {
            let all = self.reader.constraint(item.symbol, at).and_then(|all| self.eval_value(all).thing());
            let each = all.into_iter().flat_map(|(all, _)| self.bases(all));
            each.map(|one| self.csharp_takes(ty, &self.eval_value(one.written).with_each(given), true))
        });
        fits.filter(|fit| *fit < Fit::Yes).min().unwrap_or(Fit::Same)
    }

    /// How the arguments of a call fit the parameters that they take.
    fn csharp_fit(&self, call: &Call<'g>, choice: &Choice<'g>, given: &[(usize, Rc<[Ty<'g>]>)]) -> Fit {
        let args = call.args.iter().zip(&choice.taken).map(|((tag, arg), at)| {
            let Some((param, ty)) = at.map(|at| &choice.params[at]) else { return Fit::Unknown };
            let is_place = tag.marks.has(Marks::PLACE);
            let wanted = || self.eval_value(*ty).with_each(given);
            let group = matches!(arg.term(), Term::Name(id) if self.item_behind(self.meaning(*arg, id))
                .is_some_and(|item| item.kind == DeclKind::Function));
            let literal = if let Term::Function(id) = arg.term() { Some(id) } else { None };
            if group || literal.is_some() {
                let wanted = wanted();
                if let (true, Ty::Sequence(each)) = (param.marks.has(Marks::MANY), &wanted) {
                    return self.takes_function(literal, each);
                }
                return self.takes_function(literal, &wanted);
            }
            if self.asks_callee(arg.id().2, call.callee) {
                // `out var size` has the type of the parameter.
                return if is_place { Fit::Yes } else { Fit::Unknown };
            }
            let (value, wanted) = (self.eval_value(*arg), wanted());
            let fit = self.csharp_takes(&value, &wanted, false);
            match &wanted {
                Ty::Sequence(each) if param.marks.has(Marks::MANY) && fit != Fit::Same => {
                    fit.max(self.csharp_takes(&value, each, false).min(Fit::Yes))
                }
                // What takes a variable takes no other type.
                _ if is_place && fit != Fit::Same => fit.min(Fit::Unknown),
                _ => fit,
            }
        });
        args.min().unwrap_or(Fit::Same)
    }

    /// Whether the type of an argument follows from the method that the call runs, as for `new()` and a function literal.
    fn asks_callee(&self, arg: TermId, callee: TermId) -> bool {
        match self.facts.terms[arg] {
            Term::Element { of, part: Part::Nth(_) } if of == callee => true,
            Term::Cast(of) | Term::Construct(of, _) | Term::Element { of, .. } | Term::Pointer(of) => {
                self.asks_callee(of, callee)
            }
            Term::OneOf(list) => self.facts.list(list).iter().any(|each| self.asks_callee(*each, callee)),
            Term::Function(_) => true,
            _ => false,
        }
    }

    /// The function of the project that takes the value before the dot as its first argument. One of the nearest block counts,
    /// where those of the namespace itself come before those that a `using` brings.
    fn csharp_added(&self, id: UseId, name: Name, call: &Call<'g>, value: &Ty<'g>) -> Option<Resolution> {
        let known = self.reader.extensions(self.unit, name).found;
        if known.is_empty() {
            return None;
        }
        let mut is_lost = false;
        for (block, _) in self.csharp_blocks(id).into_iter().filter(|(_, is_type)| !is_type) {
            let brought = self.brought(block);
            is_lost |= brought.is_lost;
            let own = brought.own.unwrap_or(block);
            let groups = [(None, true), (Some(brought.as_ref()), true)];
            let conditional = brought.perhaps.as_deref().map(|imports| (Some(imports), false));
            for (imports, is_certain) in groups.into_iter().chain(conditional) {
                let seen = known.iter().filter(|each| imports.map_or(each.ty == own, |b| b.imports_extension(each.ty)));
                let choices = seen.filter_map(|found| {
                    let mut choice = self.csharp_choice(call, 0, *found, true)?;
                    choice.access = self.access(id, found.symbol, found.flags, None);
                    if choice.access == Fit::No {
                        return None;
                    }
                    let list = choice.item.place.signature(choice.item.signature?).params;
                    let own = choice.item.place.list(list).next()?;
                    let given = self.csharp_given(id, &choice.item, call, std::slice::from_ref(value), false);
                    let wanted = self.eval_value(own).with_each(&given);
                    let is_plain = self.is_plain_form(value, &wanted);
                    choice.fit = if is_plain { Fit::Same } else { self.csharp_takes(value, &wanted, true) };
                    // A type of a package can have a method of the name itself, which comes first. Nobody writes a
                    // function that such a method hides, but a new name can be the one of a method.
                    let is_new = self.reader.renamed.is_some_and(|renamed| renamed.new == name);
                    let is_free = || basic_has(value, name).map_or(!is_new, |has| !has);
                    let is_known = self.csharp_plain(value).unapplied().thing().is_some()
                        || choice.fit == Fit::Same && is_free()
                        || is_collection_without(value, name);
                    if !is_known || !is_certain {
                        choice.fit = choice.fit.min(Fit::Unknown);
                    }
                    (choice.fit != Fit::No).then_some(choice)
                });
                let choices: Vec<_> = choices.collect();
                if choices.is_empty() {
                    continue;
                }
                let is_open = choices.iter().all(|choice| choice.fit < Fit::Yes);
                let given = |item: &Item<'g>| self.csharp_given(id, item, call, std::slice::from_ref(value), false);
                let hits = Hits { is_open, above: vec![Vec::new()], ..Hits::default() };
                if let Some(run) = self.csharp_choose(choices, call, given, &hits, true, true) {
                    return Some(run);
                }
            }
        }
        is_lost.then_some(LOST)
    }

    /// What stands for the type parameters of a method and of the type around it, where code calls it by a name. `before` is
    /// the value that a function of the project takes from before the dot. What a function literal gives back only counts for
    /// what the call gives back, because the literal itself can ask what it is given.
    fn csharp_given(
        &self,
        id: UseId,
        item: &Item<'g>,
        call: &Call<'g>,
        before: &[Ty<'g>],
        with_results: bool,
    ) -> Vec<(usize, Rc<[Ty<'g>]>)> {
        let (each, at) = (&self.facts.uses[id], self.own(call.callee));
        let owner = match each.place {
            Place::Member(of) => self.arguments(&self.eval_value(self.own(of)), item),
            _ => self.types_around(at, id).find_map(|ty| self.arguments(&ty, item)),
        };
        let mut given: Vec<_> = owner.into_iter().collect();
        let (count, first) = (item.type_parameters(), item.first_type_parameter());
        if count == 0 {
            return given;
        }
        let own = if let Term::Applied { args, .. } = at.term() {
            at.list(args).map(|ty| self.eval_value(ty)).collect()
        } else {
            let mut found = vec![None; count];
            let params = self.params_of(item);
            for ((_, wanted), value) in params.iter().zip(before) {
                self.csharp_infer(&self.eval_value(*wanted), value, first, &mut found);
            }
            let params = params.get(before.len()..).unwrap_or_default();
            let taken = call.args.iter().enumerate();
            let taken =
                taken.filter_map(|(at, (tag, arg))| Some((arg, self.eval_value(param_for(params, at, tag)?.1))));
            for (arg, wanted) in taken.clone().filter(|(arg, _)| !self.asks_callee(arg.id().2, call.callee)) {
                self.csharp_infer(&wanted, &self.eval_value(*arg), first, &mut found);
            }
            for (arg, wanted) in taken.filter(|_| with_results) {
                if let Term::Function(literal) = arg.term() {
                    self.infer_result(&wanted, &self.results(*arg, literal), first, &mut found);
                }
            }
            found.into_iter().map(|ty| ty.unwrap_or(Ty::Unknown)).collect()
        };
        given.push((first, own));
        given
    }

    fn params_of(&self, item: &Item<'g>) -> Vec<(Tag<Name, u64>, Written<'g>)> {
        let list = item.signature.map(|id| item.place.signature(id).params);
        list.map_or(Vec::new(), |list| tagged(item.place, list).into_iter().zip(item.place.list(list)).collect())
    }

    /// The same for a parameter that gets a function which gives this back.
    fn infer_result(&self, wanted: &Ty<'g>, result: &Ty<'g>, first: usize, found: &mut [Option<Ty<'g>>]) {
        let Some((output, inputs)) = function_type(wanted) else { return };
        let mut fresh = vec![None; found.len()];
        self.csharp_infer(output, result, first, &mut fresh);
        for (at, (known, new)) in found.iter_mut().zip(fresh).enumerate() {
            let Some(new) = new else { continue };
            // What the function takes is settled before anybody looks at what it gives.
            let is_settled = known.is_some() && inputs.iter().any(|ty| mentions(ty, first + at));
            let is_same = known.as_ref().is_none_or(|known| self.csharp_takes(known, &new, true) == Fit::Same);
            if !is_settled {
                *known = Some(if is_same { new } else { Ty::Unknown });
            }
        }
    }

    /// Takes note of what the type parameters from a number on stand for if a parameter gets this value.
    fn csharp_infer(&self, wanted: &Ty<'g>, value: &Ty<'g>, first: usize, found: &mut [Option<Ty<'g>>]) {
        match (wanted, value) {
            (Ty::Parameter { index, .. }, value) => {
                let Some(place) = index.checked_sub(first).and_then(|at| found.get_mut(at)) else { return };
                // The type that several values have in common is not looked for.
                let is_other = place.as_ref().is_some_and(|known| self.csharp_takes(known, value, true) != Fit::Same);
                *place = Some(if is_other { Ty::Unknown } else { value.clone() });
            }
            (Ty::Pointer(wanted), Ty::Pointer(value)) | (Ty::Sequence(wanted), Ty::Sequence(value)) => {
                self.csharp_infer(wanted, value, first, found);
            }
            (Ty::Pointer(wanted), value) => self.csharp_infer(wanted, value, first, found),
            (Ty::Applied(of, wanted), Ty::Applied(other, given)) if of.is_same(other) => {
                wanted
                    .iter()
                    .zip(given.iter())
                    .for_each(|(wanted, value)| self.csharp_infer(wanted, value, first, found));
            }
            (Ty::Applied(_, args), value) if args.len() == 1 && self.csharp_is_list(wanted) => {
                self.csharp_infer(&args[0], &self.csharp_each(value), first, found);
            }
            // `IRule<T>` asks for what the type above gives it: `class Rules : IRule<Box>`.
            (Ty::Applied(of, _), value) if of.thing().is_some() => {
                let above = self.csharp_above(value);
                self.bounded((), || above.iter().for_each(|base| self.csharp_infer(wanted, base, first, found)));
            }
            _ => {}
        }
    }

    /// What a call gives back that a method of the project runs.
    pub(super) fn csharp_result(&self, id: UseId, item: &Item<'g>) -> Ty<'g> {
        let Some((call, signature)) = self.csharp_call(id).zip(item.signature) else { return Ty::Unknown };
        let ty = self.results(item.place, signature);
        if ty.is_generic() {
            ty.with_each(&self.csharp_given(id, item, &call, &self.csharp_before(id, item), true))
        } else {
            ty
        }
    }

    /// What a method asks for as the argument at a place.
    pub(super) fn csharp_asked(&self, id: UseId, item: &Item<'g>, at: usize) -> Ty<'g> {
        let Some(call) = self.csharp_call(id) else { return Ty::Unknown };
        let before = self.csharp_before(id, item);
        let params = self.params_of(item);
        let params = params.get(before.len()..).unwrap_or_default();
        let own = call.args.get(at).and_then(|(tag, _)| param_for(params, at, tag));
        let Some((tag, ty)) = own else { return Ty::Unknown };
        let ty = self.eval_value(*ty).with_each(&self.csharp_given(id, item, &call, &before, false));
        match ty {
            Ty::Sequence(each) if tag.marks.has(Marks::MANY) => each.as_ref().clone(),
            ty => ty,
        }
    }

    /// Whether something else in a call than the argument at a place comes from the project, so that a package can hand it
    /// to that one.
    pub(super) fn has_told_others(&self, id: UseId, place: usize) -> bool {
        let Some(call) = self.csharp_call(id) else { return true };
        let callee = self.own(call.callee);
        let types = if let Term::Applied { args, .. } = callee.term() { Some(callee.list(args)) } else { None };
        let is_told = |arg: Written<'g>| match arg.term() {
            Term::Function(_) => true,
            _ => !self.asks_callee(arg.id().2, call.callee) && self.eval_value(arg).touches_project(),
        };
        let others = call.args.iter().enumerate().filter(|(at, _)| *at != place).map(|(_, (_, arg))| *arg);
        types.into_iter().flatten().chain(others).any(is_told)
    }

    /// The declarations that a name can mean.
    pub(super) fn items_behind(&self, found: Resolution) -> Vec<Item<'g>> {
        let targets = self.parted(std::iter::once(found)).0;
        targets.into_iter().filter_map(|target| self.item_behind(target.into())).collect()
    }

    /// What a call gives to code of the project that takes it for something else, such as `Send(object value)` and
    /// `ToJson<T>(T value)`, and what stands for that code.
    pub(super) fn csharp_lost(&self, id: UseId) -> Vec<(ThingKey, TermId)> {
        let Some(call) = self.csharp_call(id) else { return Vec::new() };
        let Use { place, usage, .. } = self.facts.uses[id];
        let mut lost = Vec::new();
        for item in self.items_behind(self.resolve(id)) {
            let item = if is_type(item.kind) {
                self.csharp_constructor(&self.type_of(Resolution::Target(item.symbol)).value(), usage)
            } else {
                Some(item).filter(|item| item.kind == DeclKind::Function)
            };
            let Some((item, inside)) = item.and_then(|item| Some((item, self.put_into(&item)?))) else { continue };
            let (params, first) = (self.params_of(&item), item.first_type_parameter());
            let own = first..first + item.type_parameters();
            let is_lost = |param: Option<&(Tag<Name, u64>, Written<'g>)>| {
                let ty = param.map(|(_, ty)| self.eval_value(*ty));
                ty.is_some_and(|ty| self.csharp_hides(&ty) || own.clone().any(|number| mentions(&ty, number)))
            };
            let is_taken = !self.csharp_before(id, &item).is_empty();
            if let (Place::Member(of), true) = (place, is_taken && is_lost(params.first())) {
                lost.push((inside, of));
            }
            let params = &params[usize::from(is_taken).min(params.len())..];
            let args = call.args.iter().enumerate().filter(|(at, (tag, _))| is_lost(param_for(params, *at, tag)));
            lost.extend(args.map(|(_, (_, arg))| (inside, arg.id().2)));
        }
        lost
    }

    /// The value before the dot, if the method takes it as its first argument.
    fn csharp_before(&self, id: UseId, item: &Item<'g>) -> Vec<Ty<'g>> {
        let Place::Member(of) = self.facts.uses[id].place else { return Vec::new() };
        let value = self.eval(self.own(of));
        let is_taken = item.flags.has(Flags::EXTENSION) && !matches!(value, Ty::TypeName(_));
        is_taken.then_some(value).into_iter().collect()
    }
}

/// The parameter that takes the argument at a place, or the one that its label names.
fn param_for<'p, 'g>(
    params: &'p [(Tag<Name, u64>, Written<'g>)],
    at: usize,
    arg: &Tag<Name, u64>,
) -> Option<&'p (Tag<Name, u64>, Written<'g>)> {
    match arg.label {
        Some(_) => params.iter().find(|(tag, _)| tag.label == arg.label),
        None => params.get(at).or(params.last().filter(|(tag, _)| tag.marks.has(Marks::MANY))),
    }
}

/// Whether a type is made with the type parameter that has a number.
fn mentions(ty: &Ty, number: usize) -> bool {
    match ty {
        Ty::Parameter { index, .. } => *index == number,
        Ty::Pointer(of) | Ty::Sequence(of) => mentions(of, number),
        Ty::Applied(of, given) => mentions(of, number) || given.iter().any(|ty| mentions(ty, number)),
        _ => false,
    }
}

/// A static import brings only names usable bare; extension calls look up imported owners separately.
pub(super) fn is_brought(found: &Found) -> bool {
    let is_free = found.flags.has(Flags::STATIC) || is_type(found.kind) || found.kind == DeclKind::Namespace;
    is_free && is_shown(found.flags) && !found.flags.has(Flags::EXTENSION)
}

fn is_function(found: &Found) -> bool {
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
