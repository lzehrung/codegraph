//! Which member of a type a name means in C#, and which of several methods a call runs.
//!
//! A type has what it declares and what the types above it declare, of which the nearest counts. A call runs a method of
//! the nearest type that has one for its arguments. Nothing here ranks conversions: an argument certainly fits, certainly
//! does not, or nobody knows. So a method is certain if it is the only one left, or if it asks for exactly the types of the
//! arguments. A type from a package has methods that nobody sees. Below one, a method has to fit for certain.

use super::calls::tagged;
use super::csharp::{Csharp, HIDDEN, LOST, MISSING};
use super::csharp_platform::{basic_has, function_type, is_collection_without, OF_OBJECT};
use super::inheritance::{is_function, is_shown, Hits, Inheritance};
use super::overloads::{mentions, param_for, Call, Choice, Fit, Overloads};
use super::*;
use crate::engine::answers::is_type;
use crate::engine::facts::{name_in, DeclKind, Scope, SignatureId, Tag};
use crate::engine::tables::Item;

impl<'g> Overloads<'g> for Csharp<'_, 'g> {
    fn call(&self, id: UseId) -> Option<Call<'g>> {
        let term = *self.csharp_terms().get(&id)?;
        let (Term::Call { callee, args } | Term::Construct(callee, args)) = self.facts.terms[term] else { return None };
        let place = self.own(callee);
        let types = if let Term::Applied { args, .. } = place.term() { Some(args.range().len()) } else { None };
        Some(Call { args: tagged(place, args).into_iter().zip(place.list(args)).collect(), types, callee })
    }

    /// The value before the dot, if the method takes it as its first argument.
    fn before(&self, id: UseId, item: &Item<'g>) -> Vec<Ty<'g>> {
        let Place::Member(of) = self.facts.uses[id].place else { return Vec::new() };
        let value = self.eval(self.own(of));
        let is_taken = item.flags.has(Flags::EXTENSION) && !matches!(value, Ty::TypeName(_));
        is_taken.then_some(value).into_iter().collect()
    }

    fn takes_function(&self, literal: SignatureId, wanted: &Ty<'g>) -> Fit {
        self.0.takes_function(Some(literal), wanted)
    }
    fn takes_group(&self, wanted: &Ty<'g>) -> Fit {
        self.0.takes_function(None, wanted)
    }
    fn function_type<'t>(&self, ty: &'t Ty<'g>) -> Option<(&'t Ty<'g>, &'t [Ty<'g>])> {
        function_type(ty)
    }

    fn wants_static(&self, call: &Call<'g>) -> Option<bool> {
        let id = name_in(self.facts, call.callee)?;
        let Place::Member(before) = self.facts.uses[id].place else { return self.has_no_value(id).then_some(true) };
        let (receiver, thing) = self.receiver(id)?;
        let is_name = matches!(receiver, Ty::TypeName(_));
        let of = thing.and_then(|(_, symbol)| symbol);
        (!self.is_value_and_type(before, of, is_name)).then_some(is_name)
    }

    fn prefer(&self, call: &Call<'g>, left: &mut Vec<&Choice<'g>>) {
        // Whatever else is passed over: a method with exactly these types comes first, then one that is written with them
        // and not with a type parameter, then one without further parameters.
        let is_plain = |choice: &&Choice<'g>| {
            choice.params.iter().all(|(_, ty)| !matches!(self.eval_value(*ty), Ty::Parameter { .. }))
        };
        let is_whole = |choice: &&Choice<'g>| choice.params.len() == call.args.len();
        let is_exact = |choice: &&Choice<'g>| choice.fit == Fit::Same;
        for is_better in [&is_exact as &dyn Fn(&&Choice<'g>) -> bool, &is_plain, &is_whole] {
            if left.len() > 1 && left.iter().any(|choice| choice.fit == Fit::Same && is_better(choice)) {
                left.retain(|choice| choice.fit == Fit::Same && is_better(choice));
            }
        }
    }
}

impl<'g> Resolver<'g> {
    pub(super) fn csharp_hits(&self, ty: ThingKey, name: Name, meaning: Meaning) -> Rc<Hits> {
        let asked = (ty, meaning, name);
        if let Some(known) = self.memory.csharp.hits.borrow().get(&asked) {
            return known.clone();
        }
        let hits = Rc::new(Csharp(self).hits(ty, name, meaning));
        self.memory.csharp.hits.borrow_mut().insert(asked, hits.clone());
        hits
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
        if private {
            can_see.min(assembly)
        } else {
            can_see.max(assembly)
        }
    }

    fn derives(&self, key: ThingKey, base: ThingKey) -> Fit {
        let (mut above, mut at, mut found) = (vec![key], 0, Fit::No);
        while let Some(next) = above.get(at).copied() {
            if next == base {
                return Fit::Yes;
            }
            let brought = self.brought(next);
            if brought.is_open || brought.is_lost {
                found = Fit::Unknown;
            }
            let further: Vec<_> = brought.types.iter().filter(|each| !above.contains(each)).copied().collect();
            above.extend(further);
            at += 1;
        }
        found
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
            Usage::Read if Csharp(self).call(id).is_some() => self.csharp_run(id, found),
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

    /// The method that a call runs.
    fn csharp_run(&self, id: UseId, found: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        let (name, Some(call)) = (self.name_of(id), Csharp(self).call(id)) else {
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
        let (receiver, thing) = self.receiver(id).map_or((None, None), |(receiver, thing)| (Some(receiver), thing));
        if matches!(receiver, Some(Ty::Unknown)) {
            return found;
        }
        let before = thing.map(|(key, _)| key);
        let hits = match before {
            Some(key) => self.csharp_hits(key, name, Meaning::VALUE),
            None if is_bare => self.csharp_around(id, name),
            None => Rc::default(),
        };
        if hits.is_unclear {
            return LOST;
        }
        // A call passes over a value that nobody can call: `shapes.Count()` beside a property `Count`.
        let is_callable = |(_, found): &&(usize, Found)| is_function(found) || self.can_be_called(found.symbol);
        let access = |found: &Found| self.access(id, found.symbol, found.flags, before);
        let mut callable =
            hits.each.iter().filter(is_callable).filter(|(_, found)| access(found) != Fit::No).peekable();
        if let Some((_, first)) = callable.peek().filter(|(_, first)| !is_function(first)) {
            return self.checked_access(id, self.found(first));
        }
        let functions: Vec<_> = callable.filter(|(_, found)| is_function(found)).collect();
        let given = |item: &Item<'g>| Csharp(self).given(id, item, &call, &[], false);
        let choices = functions.iter();
        let choices = choices
            .filter_map(|(level, found)| {
                let mut choice = Csharp(self).choice(&call, *level, *found, false)?;
                choice.access = access(found);
                Some(choice)
            })
            .collect();
        let value = receiver.filter(|receiver| !matches!(receiver, Ty::TypeName(_)));
        // If the method does not take the arguments, a function for such values can.
        let others = value.as_ref().map_or(Vec::new(), |value| {
            let mut others = self.reader.extensions(self.unit, name).found;
            // One has a row for its class and one for what holds the class.
            others.dedup_by_key(|each| each.symbol);
            others.retain(|each| Csharp(self).choice(&call, 0, *each, true).is_some());
            others.retain(|each| self.access(id, each.symbol, each.flags, None) != Fit::No);
            others.retain(|each| self.can_extend(each.symbol, value));
            others
        });
        match Csharp(self).choose(choices, &call, given, &hits, others.is_empty()) {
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
            _ if left.iter().any(|(_, found)| access(found) == Fit::Unknown) => {
                self.at_most(left.iter().map(|(_, found)| found.symbol), Reason::MayBeHidden)
            }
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

    /// What stands before the dot of a name, as the code around it sees it, and the type that says what members it has.
    fn receiver(&self, id: UseId) -> Option<(Ty<'g>, Option<(ThingKey, Option<Symbol>)>)> {
        let each = &self.facts.uses[id];
        let Place::Member(of) = each.place else { return None };
        let receiver = self.seen_from(each.scope, self.eval(self.own(of)));
        let of = if let Ty::TypeName(ty) = &receiver { ty.as_ref().clone() } else { self.csharp_plain(&receiver) };
        let thing = of.unapplied().thing();
        Some((receiver, thing))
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
                let seen = |each: &&Found| imports.map_or(each.ty == own, |all| all.imports_extension(each.ty));
                let mut seen: Vec<_> = known.iter().filter(seen).collect();
                // `using Kit;` and `using static Kit.More;` can bring the same one.
                seen.dedup_by_key(|each| each.symbol);
                let choices = seen.into_iter().filter_map(|found| {
                    let mut choice = Csharp(self).choice(call, 0, *found, true)?;
                    choice.access = self.access(id, found.symbol, found.flags, None);
                    if choice.access == Fit::No {
                        return None;
                    }
                    let list = choice.item.place.signature(choice.item.signature?).params;
                    let own = choice.item.place.list(list).next()?;
                    let given = Csharp(self).given(id, &choice.item, call, std::slice::from_ref(value), false);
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
                let mut choices: Vec<_> = choices.collect();
                if choices.is_empty() {
                    continue;
                }
                let is_open = choices.iter().all(|choice| choice.fit < Fit::Yes);
                let given = |item: &Item<'g>| Csharp(self).given(id, item, call, std::slice::from_ref(value), false);
                // Also the only one has to take the arguments, because a package can have another one.
                for choice in &mut choices {
                    choice.fit = choice.fit.min(Csharp(self).fit(call, choice, &given(&choice.item)));
                }
                choices.retain(|choice| choice.fit != Fit::No);
                let hits = Hits { is_open, above: vec![Vec::new()], ..Hits::default() };
                if let Some(run) = Csharp(self).choose(choices, call, given, &hits, true) {
                    return Some(run);
                }
            }
        }
        is_lost.then_some(LOST)
    }

    /// The declarations that a name can mean.
    pub(super) fn items_behind(&self, found: Resolution) -> Vec<Item<'g>> {
        let targets = self.parted(std::iter::once(found)).0;
        targets.into_iter().filter_map(|target| self.item_behind(target.into())).collect()
    }

    /// What a call gives to code of the project that takes it for something else, such as `Send(object value)` and
    /// `ToJson<T>(T value)`, and what stands for that code.
    pub(super) fn csharp_lost(&self, id: UseId) -> Vec<(ThingKey, TermId)> {
        let Some(call) = Csharp(self).call(id) else { return Vec::new() };
        let Use { place, usage, .. } = self.facts.uses[id];
        let mut lost = Vec::new();
        for item in self.items_behind(self.resolve(id)) {
            let item = if is_type(item.kind) {
                self.csharp_constructor(&self.type_of(Resolution::Target(item.symbol)).value(), usage)
            } else {
                Some(item).filter(|item| item.kind == DeclKind::Function)
            };
            let Some((item, inside)) = item.and_then(|item| Some((item, self.put_into(&item)?))) else { continue };
            let (params, first) = (Csharp(self).params_of(&item), item.first_type_parameter());
            let own = first..first + item.type_parameters();
            let is_lost = |param: Option<&(Tag<Name, u64>, Written<'g>)>| {
                let ty = param.map(|(_, ty)| self.eval_value(*ty));
                ty.is_some_and(|ty| self.csharp_hides(&ty) || own.clone().any(|number| mentions(&ty, number)))
            };
            let is_taken = !Csharp(self).before(id, &item).is_empty();
            if let (Place::Member(of), true) = (place, is_taken && is_lost(params.first())) {
                lost.push((inside, of));
            }
            let params = &params[usize::from(is_taken).min(params.len())..];
            let args = call.args.iter().enumerate().filter(|(at, (tag, _))| is_lost(param_for(params, *at, tag)));
            lost.extend(args.map(|(_, (_, arg))| (inside, arg.id().2)));
        }
        lost
    }
}

/// A static import brings only names usable bare; extension calls look up imported owners separately.
pub(super) fn is_brought(found: &Found) -> bool {
    let is_free = found.flags.has(Flags::STATIC) || is_type(found.kind) || found.kind == DeclKind::Namespace;
    is_free && is_shown(found.flags) && !found.flags.has(Flags::EXTENSION)
}
