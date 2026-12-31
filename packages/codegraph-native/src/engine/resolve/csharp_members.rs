//! Which member of a type a name means in C#, and which of several methods a call runs.
//!
//! A type has what it declares and what the types above it declare, of which the nearest counts. A call runs a method of
//! the nearest type that has one for its arguments. Nothing here ranks conversions: an argument certainly fits, certainly
//! does not, or nobody knows. So a method is certain if it is the only one left, or if it asks for exactly the types of the
//! arguments. A type from a package has methods that nobody sees. Below one, a method has to fit for certain.

use super::calls::tagged;
use super::collections::Collections;
use super::csharp::{Csharp, LOST};
use super::csharp_platform::{function_type, has_itself, is_free, is_of_every_sequence, OF_OBJECT, UNLIKELY};
use super::inheritance::{is_function, is_shown, Hits, Inheritance};
use super::overloads::{mentions, Call, Choice, Fit, Overloads};
use super::*;
use crate::engine::answers::is_type;
use crate::engine::facts::{name_in, DeclKind, Marks, Scope, SignatureId};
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

    fn prefer(&self, call: &Call<'g>, left: &mut Vec<&Choice<'g>>) {
        if self.reader.is_trusting {
            let against = |choice: &Choice<'g>| self.against(call, choice).sum::<usize>();
            let least = left.iter().map(|choice| against(choice)).min();
            left.retain(|choice| Some(against(choice)) == least);
        }
        // Only the place tells which of these can run, and nobody looks at that.
        let is_static = |choice: &&Choice<'g>| choice.found.flags.has(Flags::STATIC);
        if left.iter().any(is_static) && !left.iter().all(is_static) {
            return;
        }
        // Whatever else is passed over: a method with exactly these types comes first, then one that is written with them
        // and not with a type parameter, then one without further parameters.
        let is_plain = |choice: &&Choice<'g>| {
            choice.params.iter().all(|(_, ty)| !matches!(self.eval_value(*ty), Ty::Parameter { .. }))
        };
        let is_whole = |choice: &&Choice<'g>| choice.params.len() == call.args.len();
        for is_better in [&|_: &&Choice<'g>| true, &is_plain as &dyn Fn(&&Choice<'g>) -> bool, &is_whole] {
            if left.iter().any(|choice| choice.fit == Fit::Same && is_better(choice)) {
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
        let mut hits = Csharp(self).hits(ty, name, meaning);
        hits.is_unclear &= !self.reader.is_trusting;
        let hits = Rc::new(hits);
        self.memory.csharp.hits.borrow_mut().insert(asked, hits.clone());
        hits
    }

    /// What a type has under a name: a type inside of it, the member that is meant, or the method that a call runs.
    pub(super) fn csharp_inside(&self, ask: &Ask, ty: ThingKey, meaning: Meaning) -> Said {
        let hits = self.csharp_hits(ty, ask.name, meaning);
        let said = match ask.usage {
            Usage::Call(_) => self.csharp_run(ask, &hits, None),
            _ => self.csharp_seen(ask, &hits, None),
        };
        said.unwrap_or_else(|| self.csharp_rest(ask, ty, &hits, meaning))
    }

    /// The type of the value before the dot, on which it depends what code sees behind it. `base.Fill()` reads like a cast.
    fn before_dot(&self, id: UseId, value: Option<&Ty<'g>>) -> Option<ThingKey> {
        let is_base =
            matches!(self.facts.uses[id].place, Place::Member(of) if matches!(self.facts.terms[of], Term::Cast(_)));
        let value = value.filter(|_| !is_base)?.clone().unapplied();
        value.thing().map(|(key, _)| key)
    }

    /// What a type has under a name for the code that asks, if it has something. Behind a member that the code does not see most
    /// likely stands the one that it means.
    fn csharp_seen(&self, ask: &Ask, hits: &Hits, value: Option<&Ty<'g>>) -> Option<Said> {
        // Mostly nothing is hidden.
        let Some(id) = ask.id.filter(|_| !hits.hidden.is_empty()) else { return self.csharp_all(hits) };
        let before = self.before_dot(id, value);
        let is_seen = |(_, each): &&(usize, Found)| self.access(id, each, before) != Fit::No;
        let behind = if hits.each.iter().any(|each| is_seen(&each)) { None } else { hits.hidden.iter().find(is_seen) };
        let Some((level, _)) = behind.filter(|_| !hits.is_unclear) else { return self.csharp_all(hits) };
        let each = hits.hidden.iter().filter(|each| each.0 == *level && is_seen(each)).map(|(_, each)| *each);
        let found = self.thing(&each.collect::<Vec<_>>(), Reason::SeveralMembers)?;
        Some(Said::Here(self.unless_hidden(found)))
    }

    /// All that a type has under a name, if it has something.
    fn csharp_all(&self, hits: &Hits) -> Option<Said> {
        if hits.is_unclear {
            return Some(Said::Unread(Reason::Unsupported));
        }
        let found: Vec<_> = hits.each.iter().map(|(_, found)| *found).collect();
        self.thing(&found, Reason::SeveralMembers).map(Said::Here)
    }

    /// What is known about a name under which a type has nothing for whoever asks.
    fn csharp_rest(&self, ask: &Ask, ty: ThingKey, hits: &Hits, meaning: Meaning) -> Said {
        // A call passes over what nobody can call. What it comes upon further out is only likely.
        let is_passed = !hits.each.is_empty();
        match () {
            _ if hits.is_lost => Said::Unread(Reason::Unsupported),
            _ if self.reader.is_trusting && self.is_of_base(ty, ask.name) => Said::Given,
            // A package can have a type inside of a class, but nobody writes its name alone.
            _ if is_passed || hits.is_open && meaning == Meaning::VALUE => Said::Outside(None),
            _ => Said::No,
        }
    }

    /// Whether a type of .NET above one has the name itself, as `Exception` has `Message`.
    fn is_of_base(&self, ty: ThingKey, name: Name) -> bool {
        let above = Csharp(self).further_above(&Ty::Inline(ty, None));
        above.iter().any(|above| has_itself(above, name) == Some(true))
    }

    /// What a name behind a value means.
    pub(super) fn csharp_of_value(&self, ask: &Ask, receiver: &Ty<'g>) -> Said {
        let value = self.csharp_plain(receiver);
        if self.is_object(ask, &value) {
            return self.or_of_package(ask, Said::No);
        }
        let of = value.clone().unapplied().thing();
        let hits = of.map_or_else(Rc::default, |(key, _)| self.csharp_hits(key, ask.name, Meaning::VALUE));
        let said = match ask.usage {
            Usage::Call(_) if !matches!(receiver, Ty::Unknown) => self.csharp_run(ask, &hits, Some(&value)),
            _ => self.csharp_seen(ask, &hits, Some(&value)),
        };
        let rest = || match (of, &value) {
            (Some((key, symbol)), _) => {
                self.unless_partial(self.csharp_rest(ask, key, &hits, Meaning::VALUE), (key, symbol), ask.name)
            }
            (_, Ty::Unknown | Ty::Parameter { .. } | Ty::PerBuild(_) | Ty::Module(_)) => {
                Said::Unread(Reason::UnknownReceiver)
            }
            _ => Said::No,
        };
        said.unwrap_or_else(|| self.or_of_package(ask, rest()))
    }

    /// Whether the value before the dot is the `base` of a class that only has interfaces.
    fn is_object(&self, ask: &Ask, value: &Ty<'g>) -> bool {
        let Ty::Named { kind: DeclKind::Interface, .. } = value.clone().unapplied() else { return false };
        let of = ask.id.and_then(|id| if let Place::Member(of) = self.facts.uses[id].place { Some(of) } else { None });
        let base = of.and_then(|of| if let Term::Cast(base) = self.facts.terms[of] { Some(base) } else { None });
        base.is_some_and(|base| self.facts.bases.iter().any(|written| written.term == base))
    }

    /// Whether a function of the project extends such values under this name. Code can pass one on without calling it.
    pub(super) fn is_extended(&self, value: &Ty<'g>, name: Name) -> bool {
        let takes = |function: &Found| {
            let own = self.item_of(function.symbol).and_then(|item| {
                let first = item.place.list(item.place.signature(item.signature?).params).next()?;
                Some(self.eval_value(first))
            });
            own.is_none_or(|own| self.csharp_takes(value, &own, true) != Fit::No)
        };
        !OF_OBJECT.contains(&name) && self.reader.extensions(self.unit, name).found.iter().any(takes)
    }

    /// Whether a tool can have written a part of a type or of one above it, which then has names that nobody here sees.
    pub(super) fn can_have_more(&self, key: ThingKey, symbol: Option<Symbol>, name: Name) -> bool {
        let is_part = |symbol| self.item_of(symbol).is_some_and(|item| item.flags.has(Flags::PART));
        !OF_OBJECT.contains(&name)
            && (symbol.is_some_and(is_part) || self.csharp_hits(key, name, Meaning::VALUE).is_partial)
    }

    /// What a type says that has nothing of a name, if a tool can have written a part of it.
    pub(super) fn unless_partial(&self, said: Said, (key, symbol): (ThingKey, Option<Symbol>), name: Name) -> Said {
        if said == Said::No && self.can_have_more(key, symbol, name) {
            Said::Missed(Reason::NoSuchMember)
        } else {
            said
        }
    }

    /// Whether the code around a name sees a member of something, of whose value `before` is the type. A call passes over one
    /// that it does not see.
    fn access(&self, id: UseId, found: &Found, before: Option<ThingKey>) -> Fit {
        let has = |flag| found.flags.has(flag);
        let is_protected = has(Flags::GUARDED);
        let is_open = has(Flags::LOCAL) || !(has(Flags::PRIVATE) || is_protected || has(Flags::INTERNAL));
        // Documentation can name whatever there is.
        if is_open || self.facts.scopes[self.facts.uses[id].scope].is_discarded {
            return Fit::Yes;
        }
        let of_project = self.csharp_assembly(found.symbol.file);
        // In the type that declares it, or in one below that.
        let inside = || {
            let owner = self.item_of(found.symbol).and_then(|item| self.type_key(found.symbol.file, item.container));
            let Some(owner) = owner else { return Fit::Unknown };
            let types = self.csharp_blocks(id).into_iter().filter(|(_, is_type)| *is_type);
            let each = types.map(|(around, _)| match () {
                _ if around == owner => of_project,
                // `other.Fill()` sees a protected method only if `other` is such a type as well.
                _ if is_protected => {
                    let is_such =
                        before.filter(|_| !has(Flags::STATIC)).map_or(Fit::Yes, |key| self.derives(key, around));
                    self.derives(around, owner).min(is_such)
                }
                _ => Fit::No,
            });
            each.max().unwrap_or(Fit::No)
        };
        match (has(Flags::PRIVATE), is_protected, has(Flags::INTERNAL)) {
            // `private protected`
            (true, true, _) => inside().min(of_project),
            // `protected internal`
            (_, true, true) => inside().max(of_project),
            (_, _, true) => of_project,
            _ => inside(),
        }
    }

    /// Whether a type stands below another one.
    fn derives(&self, key: ThingKey, base: ThingKey) -> Fit {
        let (mut hits, mut types) = (Hits::default(), vec![key]);
        while let Some(next) = types.get(hits.above.len()).copied() {
            Csharp(self).inherit(next, &mut hits, &mut types);
        }
        match () {
            _ if types.contains(&base) => Fit::Yes,
            _ if hits.is_open || hits.is_lost => Fit::Unknown,
            _ => Fit::No,
        }
    }

    /// What a use means for which a lookup is not enough. In `Size.Empty`, where a member has the name of its type, it can be
    /// either of the two.
    pub(crate) fn csharp_picked(&self, id: UseId, found: Resolution) -> Resolution {
        let picked = match self.facts.uses[id].usage {
            Usage::Read => self.member_or_type(id, found),
            // `<see cref="Open{T}"/>` can also name a method, for which another role of the word asks.
            Usage::Type if found == Resolution::External => {
                let mut roles = self.facts.uses.as_slice()[id.index()..].iter().take(2);
                let is_method =
                    |other: &Use| other.usage == Usage::Call(None) && other.span == self.facts.uses[id].span;
                if roles.any(is_method) {
                    LOST
                } else {
                    found
                }
            }
            _ => found,
        };
        match picked {
            Resolution::OneOf(set) if self.reader.is_trusting => self.first_of_type(set).unwrap_or(LOST),
            _ => picked,
        }
    }

    /// The first of several methods, which stand in the order of the source, if all of them belong to one type.
    fn first_of_type(&self, set: u32) -> Option<Resolution> {
        let targets = self.sets.borrow()[set as usize].targets.clone();
        let holder = |target: &Target| {
            let symbol = self.first_target((*target).into())?;
            let item = self.item_of(symbol).filter(|item| item.flags.has(Flags::MEMBER))?;
            self.type_key(symbol.file, item.container)
        };
        let first = targets.first()?;
        let of_first = holder(first)?;
        targets.iter().all(|other| holder(other) == Some(of_first)).then_some((*first).into())
    }

    /// A member and its type can have one name: `Color Color { get; }`. What stands behind a dot says which of them is meant.
    fn member_or_type(&self, id: UseId, found: Resolution) -> Resolution {
        let Some(member) = self.item_behind(found).filter(|item| !is_type(item.kind)) else {
            return if self.is_inherited(id, found) { Resolution::External } else { found };
        };
        let written = if let Typing::Written(term) = member.typing { Some(member.written(term)) } else { None };
        let written = written.map(|ty| if let Term::Pointer(of) = ty.term() { ty.at(of) } else { ty });
        let has_name = |ty: &Written| matches!(ty.term(), Term::Name(of) if ty.name(of).name == self.name_of(id));
        let ty = written.filter(has_name).map(|ty| self.eval_value(ty).unapplied());
        // What the name means as the one of the type.
        let of_type = match &ty {
            Some(ty) if ty.is_of_platform() => Resolution::External,
            Some(ty) => ty.thing().and_then(|(_, symbol)| symbol).map_or(LOST, Resolution::Target),
            None => LOST,
        };
        // Neither a property nor a method is a constant, so `any is Shape` means the type.
        let is_tested = self.csharp_terms().get(&id).is_some_and(|at| matches!(self.facts.terms[*at], Term::TypeOf(_)));
        if is_tested && (!member.flags.has(Flags::STATIC) || member.kind == DeclKind::Function) {
            return of_type;
        }
        // `this.Color` is no type, and `Color` alone is the member.
        let each = &self.facts.uses[id];
        let Some(ty) = ty.filter(|_| each.place == Place::Bare) else { return found };
        let Some(asked) = self.behind(id) else {
            // Nobody understood the word behind the dot.
            let next = self.facts.uses.as_slice().get(id.index() + 1);
            let is_lost =
                next.is_some_and(|next| next.place == Place::Unplaced && next.span.start == each.span.end + 1);
            return if is_lost { LOST } else { found };
        };
        // What a field gets first sees no other member of the object: `Color Color { get; } = Color.Red;`
        let mut around = self.facts.scopes_from(each.scope).map(|(_, scope)| scope.kind);
        let is_first = around.find(|kind| *kind != ScopeKind::Block) == Some(ScopeKind::Type);
        if is_first && !member.flags.has(Flags::STATIC) {
            return of_type;
        }
        let asked = self.facts.name(asked.name);
        let first = ty.thing().and_then(|(key, _)| self.csharp_hits(key, asked, Meaning::VALUE).each.first().copied());
        match first {
            Some((_, first)) if first.flags.has(Flags::STATIC) || is_type(first.kind) => of_type,
            Some(_) => found,
            // Every value has it: `Color.ToString()`.
            None if ["GetHashCode", "GetType", "ToString"].map(Name::new).contains(&asked) => found,
            // A value has the method, and an enum has nothing else than what it declares.
            None if self.reader.is_trusting => {
                let is_called = self.behind(id).is_some_and(|asked| matches!(asked.usage, Usage::Call(_)));
                let is_class = matches!(ty, Ty::Named { kind: DeclKind::Class | DeclKind::Interface, .. });
                if is_called || is_class {
                    found
                } else {
                    LOST
                }
            }
            None => {
                let both = [Some(member.symbol), ty.thing().and_then(|(_, symbol)| symbol)];
                self.at_most(both.into_iter().flatten(), Reason::SeveralMembers)
            }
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

    /// The terms that call, construct or test something, by its name.
    fn csharp_terms(&self) -> &HashedMap<UseId, TermId> {
        self.memory.csharp.terms.get_or_init(|| {
            let named = |of| name_in(self.facts, of);
            let each = self.facts.terms.iter().filter_map(|(at, term)| match *term {
                Term::Call { callee: of, .. } | Term::Construct(of, _) | Term::TypeOf(of) => Some((named(of)?, at)),
                _ => None,
            });
            each.collect()
        })
    }

    /// Whether something is a type or a namespace, which nobody can call.
    pub(super) fn is_no_function(&self, found: Resolution) -> bool {
        let item = self.first_target(found).and_then(|symbol| self.item_of(symbol));
        item.is_some_and(|item| is_type(item.kind) || item.kind == DeclKind::Namespace)
    }

    /// Whether a name is called, and not only named by a comment.
    pub(super) fn is_called(&self, ask: &Ask) -> bool {
        ask.id.is_some_and(|id| self.csharp_terms().contains_key(&id))
    }

    /// The method that a call runs: one of those that a type or `using static` has, or a function of the project for the value
    /// before the dot. Nothing if nobody can call anything of the name there, so that the call passes over it.
    pub(super) fn csharp_run(&self, ask: &Ask, hits: &Hits, value: Option<&Ty<'g>>) -> Option<Said> {
        if hits.is_unclear {
            return Some(Said::Unread(Reason::Unsupported));
        }
        let Some((id, call)) = ask.id.and_then(|id| Some((id, Csharp(self).call(id)?))) else {
            // Documentation can name a method without a call. For a type there is another role.
            return self.csharp_all(hits).map(|said| match said {
                Said::Here(found) if self.is_no_function(found) => Said::Given,
                said => said,
            });
        };
        let (name, before) = (ask.name, self.before_dot(id, value));
        // `Fill<int>(1)` runs a method with as many type parameters, if there is one.
        let is_generic = |each: &Found| {
            is_function(each) && self.item_of(each.symbol).map(|item| item.type_parameters()) == call.types
        };
        let is_typed = call.types.is_some() && self.functions_on_way(id, name, hits).iter().any(is_generic);
        let can_run = |(_, each): &&(usize, Found)| {
            let is_callable = if is_typed { is_generic(each) } else { self.can_be_called(each) != Fit::No };
            is_callable && self.access(id, each, before) != Fit::No
        };
        let mut functions: Vec<_> = hits.each.iter().filter(can_run).collect();
        // `Fill(1)` beside a property `Fill` runs the method of a type above that the property hides. That is only likely, like
        // all that a call comes upon behind something of its name.
        let is_behind = functions.is_empty();
        if is_behind {
            functions.extend(hits.hidden.iter().filter(can_run));
        }
        let told = |run| Said::Here(if is_behind { self.unless_hidden(run) } else { run });
        if let Some((_, first)) = functions.first().filter(|(_, first)| !is_function(first)) {
            return Some(told(self.value_run(id, name, first, hits)));
        }
        functions.retain(|(_, each)| is_function(each));
        let choices = functions.iter().filter_map(|(level, each)| {
            let choice = self.csharp_choice(&call, *level, *each, false)?;
            Some(Choice { access: self.access(id, each, before), ..choice })
        });
        let choices: Vec<_> = choices.collect();
        // If the method does not take the arguments, a function for such values can.
        let added = value.map_or(Vec::new(), |value| self.csharp_extensions(id, name, &call, value));
        let given = |item: &Item<'g>| Csharp(self).given(id, item, &call, &[], false);
        let against = |choice: &Choice<'g>| self.against(&call, choice).sum::<usize>();
        let is_guess = self.reader.is_trusting && !added.is_empty();
        let own = choices.iter().filter(|_| is_guess).map(against).min();
        let other = added.iter().flatten().filter(|_| is_guess).map(against).min();
        // Nobody who guesses can say more.
        const STUCK: Said = Said::Here(LOST);
        match Csharp(self).choose(choices, &call, given, hits, added.is_empty()) {
            Some(Resolution::OneOf(_)) if !added.is_empty() && own >= other => {
                if own == other {
                    return Some(STUCK);
                }
            }
            // A type above that nobody knows can have any other one, if the project has the type.
            Some(Resolution::OneOf(_)) if hits.can_be_own && !self.reader.is_trusting => {
                return Some(Said::Unread(Reason::Unsupported));
            }
            Some(run) => return Some(told(run)),
            None => {}
        }
        let mut added =
            value.into_iter().zip([added]).flat_map(|(value, added)| added.into_iter().map(move |each| (value, each)));
        if let Some(run) =
            added.find_map(|(value, choices)| self.csharp_extension_call(id, name, &call, value, choices))
        {
            return Some(Said::Here(run));
        }
        let ((_, first), others) = functions.split_first()?;
        Some(match () {
            // `Equals(one, other)` in a type that has another one.
            _ if OF_OBJECT.contains(&name) => Said::Given,
            _ if self.reader.is_trusting => STUCK,
            // One that nobody sees fits: of a type above that nobody knows, or of one from a package.
            _ if hits.is_lost => Said::Unread(Reason::Unsupported),
            _ if hits.is_open => Said::Given,
            // Nothing else can be meant: the method changed, and this call did not follow yet.
            _ if others.is_empty() && (value.is_none() || !self.can_be_extended(id)) => {
                self.unfit.borrow_mut().push(id);
                told(self.found(first))
            }
            _ => told(self.at_most(functions.iter().map(|(_, found)| found.symbol), Reason::SeveralMembers)),
        })
    }

    /// Whether a package can have a function for any value here, because some `using` around opens a namespace of it.
    fn can_be_extended(&self, id: UseId) -> bool {
        let spaces = self.csharp_blocks(id).into_iter().filter(|(_, is_type)| !is_type);
        let mut sources = spaces.map(|(key, _)| self.sources(key));
        sources.any(|sources| sources.is_open || sources.is_lost)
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

    /// Whether a call can run something: a method, or a value of a type for functions.
    fn can_be_called(&self, found: &Found) -> Fit {
        if is_function(found) {
            return Fit::Yes;
        }
        let Some(item) = self.item_of(found.symbol) else { return Fit::Unknown };
        match item.typing {
            _ if is_type(item.kind) => Fit::No,
            // `dynamic`
            Typing::Written(ty) if item.written(ty).term() == Term::Unknown => Fit::Yes,
            _ => self.csharp_can_run(&self.type_of_item(item)),
        }
    }

    /// The value that a call runs. If nobody knows whether its type is one for functions, the call can also pass over it.
    fn value_run(&self, id: UseId, name: Name, first: &Found, hits: &Hits) -> Resolution {
        if self.reader.is_trusting || self.can_be_called(first) == Fit::Yes {
            return self.found(first);
        }
        let others = self.functions_on_way(id, name, hits);
        if others.is_empty() {
            return self.found(first);
        }
        self.at_most([*first].iter().chain(&others).map(|each| each.symbol), Reason::SeveralMembers)
    }

    /// The functions of a name that a call can come upon: those of what stands before the dot, or of the types around and
    /// those that a `using static` brings.
    fn functions_on_way(&self, id: UseId, name: Name, hits: &Hits) -> Vec<Found> {
        let of = |hits: &Hits| {
            let each = hits.each.iter().chain(&hits.hidden).map(|(_, each)| *each);
            each.filter(is_function).collect::<Vec<_>>()
        };
        if self.facts.uses[id].place != Place::Bare {
            return of(hits);
        }
        let around = self.csharp_blocks(id).into_iter().flat_map(|(key, is_type)| {
            if is_type {
                of(&self.csharp_hits(key, name, Meaning::VALUE))
            } else {
                of(&self.csharp_statics(key, name))
            }
        });
        around.collect()
    }

    /// A method that a call can run by the number of its arguments. Without type arguments, the arguments have to say what
    /// stands for each type parameter.
    fn csharp_choice(&self, call: &Call<'g>, level: usize, found: Found, is_added: bool) -> Option<Choice<'g>> {
        let choice = Csharp(self).choice(call, level, found, is_added)?;
        let (first, count) = (choice.item.first_type_parameter(), choice.item.type_parameters());
        let params = || Csharp(self).params_of(&choice.item);
        let is_said = |number| params().iter().any(|(_, ty)| mentions(&self.eval_value(*ty), number));
        (call.types.is_some() || (first..first + count).all(is_said)).then_some(choice)
    }

    /// What stands against each argument of a call for the parameter that takes it. See [`Self::unlikeliness`].
    fn against<'a>(&'a self, call: &'a Call<'g>, choice: &'a Choice<'g>) -> impl Iterator<Item = usize> + use<'a, 'g> {
        let each = call.args.iter().zip(&choice.taken);
        each.map(|((_, arg), at)| match at.map(|at| &choice.params[at]) {
            Some((tag, param)) if !tag.marks.has(Marks::MANY) => self.unlikeliness(arg, param),
            _ => 0,
        })
    }

    /// The functions of the project that can take the value before the dot as their first argument, in groups of which the
    /// nearest counts: those of the namespace itself, then what a `using` in it brings, then any if nobody knows what one brings.
    fn csharp_extensions(&self, id: UseId, name: Name, call: &Call<'g>, value: &Ty<'g>) -> Vec<Vec<Choice<'g>>> {
        let known = self.reader.extensions(self.unit, name).found;
        let mut groups = Vec::new();
        if known.is_empty() || OF_OBJECT.contains(&name) && call.args.is_empty() {
            return groups;
        }
        let mut add = |is_certain: bool, is_seen: &dyn Fn(ThingKey) -> bool| {
            let mut seen: Vec<_> = known.iter().filter(|each| is_seen(each.ty)).collect();
            // `using Kit;` and `using static Kit.More;` can bring the same one.
            seen.dedup_by_key(|each| each.symbol);
            let each =
                seen.into_iter().filter_map(|each| self.csharp_extension(id, name, call, value, *each, is_certain));
            groups.push(each.collect::<Vec<_>>());
        };
        for (block, _) in self.csharp_blocks(id).into_iter().filter(|(_, is_type)| !is_type) {
            let sources = self.sources(block);
            let own = sources.own.unwrap_or(block);
            add(true, &|holder| holder == own);
            add(true, &|holder| sources.imports_extension(holder));
            if sources.is_lost {
                add(false, &|_| true);
            }
        }
        groups.retain(|group| !group.is_empty());
        groups
    }

    /// Such a function, if it can take the value.
    fn csharp_extension(
        &self,
        id: UseId,
        name: Name,
        call: &Call<'g>,
        value: &Ty<'g>,
        found: Found,
        is_certain: bool,
    ) -> Option<Choice<'g>> {
        let access = self.access(id, &found, None);
        let choice = self.csharp_choice(call, 0, found, true).filter(|_| access != Fit::No)?;
        let first = choice.item.place.list(choice.item.place.signature(choice.item.signature?).params).next()?;
        let given = Csharp(self).given(id, &choice.item, call, std::slice::from_ref(value), false);
        let fit = self.csharp_takes(value, &self.eval_value(first).with_each(&given), true);
        // A type of a package can have a method of the name itself, which comes first. Nobody writes a function that such a
        // method hides, but a new name can be the one of a method.
        let is_exact = fit == Fit::Same && self.reader.renamed.is_none_or(|renamed| renamed.new != name);
        let is_known = value.clone().unapplied().thing().is_some() || is_free(value, name, is_exact);
        // One that stands in for a method of newer versions calls that method and not itself.
        let around =
            || self.facts.enclosing_function(self.facts.uses[id].scope, false).map(|own| self.facts.decls[own].stable);
        let is_own = || found.symbol.file == self.file && around() == Some(found.symbol.stable);
        if self.reader.is_trusting && !is_known && (has_itself(value, name) == Some(true) || is_own()) {
            return None;
        }
        let fit = if is_certain && is_known { fit } else { fit.min(Fit::Unknown) };
        (fit != Fit::No).then_some(Choice { fit, access, ..choice })
    }

    /// The one of some functions for a value that a call runs. Nothing if none of them takes the arguments.
    fn csharp_extension_call(
        &self,
        id: UseId,
        name: Name,
        call: &Call<'g>,
        value: &Ty<'g>,
        mut choices: Vec<Choice<'g>>,
    ) -> Option<Resolution> {
        let given = |item: &Item<'g>| Csharp(self).given(id, item, call, std::slice::from_ref(value), false);
        let mut is_open = choices.iter().all(|choice| choice.fit < Fit::Yes);
        // Also the only one has to take the arguments, because a package can have another one.
        for choice in &mut choices {
            choice.fit = choice.fit.min(Csharp(self).fit(call, choice, &given(&choice.item)));
        }
        choices.retain(|choice| choice.fit != Fit::No);
        // A type of a package has a method of the name itself, if an argument would have to become something else for this one.
        if self.reader.is_trusting && value.clone().unapplied().thing().is_none() {
            choices.retain(|choice| self.against(call, choice).all(|each| each < UNLIKELY));
        }
        // So has a type that extends one of its collections.
        let above = || Csharp(self).further_above(value).into_iter().any(|above| above.thing().is_none());
        if self.reader.is_trusting && is_of_every_sequence(name) && above() {
            return None;
        }
        // LINQ has a function of the name as well, which an argument that nobody knows can be for.
        let is_unknown = |arg: &Written<'g>| match (arg.term(), self.eval_value(*arg)) {
            (Term::Function(_), _) | (_, Ty::Outside(Origin::Named(_))) => false,
            (_, ty) => matches!(ty, Ty::Unknown | Ty::Outside(_)),
        };
        is_open |= is_of_every_sequence(name)
            && call.args.iter().any(|(_, arg)| is_unknown(arg))
            && choices.iter().all(|choice| choice.fit < Fit::Yes);
        let hits = Hits { is_open, above: vec![Vec::new()], ..Hits::default() };
        Csharp(self).choose(choices, call, given, &hits, true)
    }
}

/// A static import brings only names usable bare; extension calls look up imported owners separately.
pub(super) fn is_usable_bare(found: &Found) -> bool {
    let is_free = found.flags.has(Flags::STATIC) || is_type(found.kind) || found.kind == DeclKind::Namespace;
    is_free && is_shown(found.flags.shared) && !found.flags.has(Flags::EXTENSION)
}
