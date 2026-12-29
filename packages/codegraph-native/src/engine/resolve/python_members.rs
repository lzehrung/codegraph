//! What a name behind a dot means in Python.
//!
//! | Before the dot | Where the name is looked up |
//! |---|---|
//! | a module | what the module has when it has run |
//! | a value of a class | what methods give the value in any class of the order, and what the first class with the name binds |
//! | a class | what the first class with the name binds |
//!
//! The order is that of Python: a class, then its bases from left to right, each behind the classes that extend it. A base
//! from outside, or one that nobody knows, can have every name, so whatever stands behind it is only a possible answer.

use std::collections::VecDeque;
use std::rc::Rc;

use super::python_modules::PythonTarget;
use super::python_names::*;
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::python::COPY_HOOKS;
use crate::engine::facts::{Bound, DeclId, DeclKind, List, Marks, NameShape, Part, Typing};
use crate::engine::tables::{Found, Item};

/// How many classes one can stand behind.
const MAX_CLASSES: usize = 64;
const MAX_BORROWS: usize = 2048;

/// A class in the order in which Python looks for a name.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Above {
    Own(ThingKey),
    /// It comes from outside the project.
    Outside,
    /// The next one stands there on some way only, and one from outside on another: `try: from _fast import Base`.
    Either,
    Unknown,
}

/// Puts the orders of several bases together as Python does (C3): a class comes before those that it extends, and the bases
/// keep their order. Nothing if they have none, or too many classes for one.
fn merged(mut orders: Vec<VecDeque<Above>>) -> Option<Vec<Above>> {
    let is_own = |each: &&Above| matches!(each, Above::Own(_));
    let bases: VecDeque<_> = orders.iter().filter_map(|order| order.iter().find(is_own).copied()).collect();
    // A class that nobody knows can extend whatever stands above another base, and comes before it.
    let is_unknown = orders.len() > 1 && orders.iter().flatten().any(|each| *each == Above::Unknown);
    orders.push(bases);
    let mut all = Vec::new();
    while all.len() < MAX_CLASSES {
        orders.retain(|order| !order.is_empty());
        if orders.is_empty() {
            let at = usize::from(all.first().is_some_and(|first| is_own(&first)));
            all.splice(at..at, is_unknown.then_some(Above::Unknown));
            return Some(all);
        }
        let is_last = |each: &Above| orders.iter().all(|order| !order.iter().skip(1).any(|other| other == each));
        let next = orders.iter().position(|order| !is_own(&&order[0]) || is_last(&order[0]))?;
        let each = orders[next].pop_front()?;
        if is_own(&&each) {
            orders.iter_mut().filter(|order| order.front() == Some(&each)).for_each(|order| {
                order.pop_front();
            });
        }
        all.push(each);
    }
    None
}

/// Whether every class in an order is one of the project.
fn is_whole(order: &[Above]) -> bool {
    !order.contains(&Above::Outside) && !order.contains(&Above::Either)
}

/// The class that a value or a name of this type has.
fn class_of(ty: &Ty) -> Option<ThingKey> {
    match ty {
        Ty::Applied(ty, _) => class_of(ty),
        ty => ty.thing().map(|(key, _)| key),
    }
}

/// A value of which nobody knows what it holds, because code can add to it from here on.
fn grown(ty: Ty) -> Ty {
    match ty {
        Ty::Sequence(_) => Ty::Sequence(Rc::new(Ty::Unknown)),
        Ty::Map(..) => Ty::Map(Rc::new(Ty::Unknown), Rc::new(Ty::Unknown)),
        Ty::Applied(..) => Ty::Unknown,
        value => value,
    }
}

/// Whether code can set an attribute of a class without the syntax for it.
pub(crate) fn can_be_set(file: FileId, facts: &FileFacts, reader: Reader, class: TypePath, name: Name) -> bool {
    let resolver = Resolver::new(file, facts, reader);
    let of = resolver.type_at(file, class).and_then(|ty| ty.thing());
    of.is_some_and(|(class, _)| resolver.python_is_set(class, name))
}

impl<'g> Resolver<'g> {
    pub(crate) fn python_member(&self, of: &Ty<'g>, name: Name) -> Resolution {
        let within = |module| self.python_name(module, name, &mut Vec::new());
        let unknown = Resolution::Unresolved(Reason::UnknownReceiver);
        match of {
            Ty::Module(Module::File(file)) => within(self.python_file(*file)),
            Ty::Module(Module::Directory(inside)) => within(PythonTarget::Directory(*inside)),
            Ty::PerBuild(types) => {
                self.whichever(types.iter().map(|ty| self.python_member(ty, name))).unwrap_or(unknown)
            }
            Ty::Named { key, .. } | Ty::Inline(key, _) => self.python_of_class(*key, name, true),
            Ty::Applied(of, _) => self.python_member(of, name),
            Ty::TypeName(ty) => match (class_of(ty), ty.as_ref()) {
                (Some(class), _) => self.python_of_class(class, name, false),
                (_, Ty::Outside(origin)) if *origin != Origin::Carrier => Resolution::External,
                _ => unknown,
            },
            Ty::Function(..) if FUNCTION_NAMES.contains(&name) => Resolution::External,
            Ty::Outside(origin) if *origin != Origin::Carrier => Resolution::External,
            Ty::Plain | Ty::Sequence(_) | Ty::Map(..) => Resolution::External,
            _ => unknown,
        }
    }

    pub(super) fn receiver_is_borrowed(&self, at: Written<'g>, method: DeclId) -> bool {
        let method = at.decl(method);
        let (owner, name) = (method.container, at.spelling(method.name));
        let symbol = Symbol { file: at.file(), stable: method.stable };
        if let Some(known) = self.memory.python.borrowed.borrow().get(&symbol) {
            return *known;
        }
        let Some(owner) = self.type_key(at.file(), owner) else { return true };
        self.memory.python.borrowed.borrow_mut().insert(symbol, true);
        let mut sites = self.reader.receiver_uses(name);
        let borrowed = sites.by_ref().take(MAX_BORROWS).any(|site| self.can_borrow(site, name, symbol, owner))
            || sites.next().is_some();
        self.memory.python.borrowed.borrow_mut().insert(symbol, borrowed);
        borrowed
    }

    fn can_borrow(&self, site: Written<'g>, name: Name, symbol: Symbol, owner: ThingKey) -> bool {
        let (callee, arg) = match site.term() {
            Term::Call { callee, args } => (site.at(callee), site.list(args).next()),
            Term::Name(_) => (site, None),
            _ => return true,
        };
        let Term::Name(id) = callee.term() else { return true };
        let Some(of) = callee.name(id).of else { return false };
        let Ty::TypeName(class) = self.eval(callee.at(of)) else { return false };
        let Some(class) = class_of(&class) else { return false };
        let found = self.python_of_class(class, name, false);
        let (targets, _) = self.parted([found].into_iter());
        let is_method = targets.into_iter().filter_map(|target| self.item_behind(target.into()))
            .any(|item| item.symbol == symbol);
        if !is_method {
            return false;
        }
        let value = |arg: Written<'g>| {
            let arg = arg.receiver_argument();
            if let Term::Receiver { method, value } = arg.term() {
                if arg.file() == symbol.file && arg.decl(method).stable == symbol.stable {
                    // This call passes along the same receiver; it does not introduce another one.
                    return self.eval(arg.at(value));
                }
            }
            self.eval(arg)
        };
        let is_own = arg.map(value).is_some_and(|value| {
            !matches!(value, Ty::TypeName(_))
                && class_of(&value).is_some_and(|class| self.python_order(class).contains(&Above::Own(owner)))
        });
        !is_own
    }

    /// The classes that one takes its names from, itself first.
    fn python_order(&self, class: ThingKey) -> Rc<[Above]> {
        if let Some(known) = self.memory.python.orders.borrow().get(&class) {
            return known.clone();
        }
        // A class that comes back to itself has no order.
        self.memory.python.orders.borrow_mut().insert(class, [Above::Own(class), Above::Unknown].into());
        let bases = self.bases(class);
        let order: Rc<[Above]> = if bases.iter().any(|base| base.kind == BaseKind::Joins) {
            // Two classes have the name, and nobody tells them apart.
            [Above::Unknown, Above::Own(class)].into()
        } else {
            let bases = bases.into_iter().filter(|base| base.kind == BaseKind::Extends);
            let above = merged(bases.map(|base| self.python_base(base.written)).collect());
            let above = above.unwrap_or_else(|| [Above::Unknown].into());
            [Above::Own(class)].into_iter().chain(above).collect()
        };
        self.memory.python.orders.borrow_mut().insert(class, order.clone());
        order
    }

    /// Whether code of the second class runs on values of the first: one is below the other, or some class below both. A
    /// base that nobody knows can be any class. Nothing if only something outside decides it.
    pub(crate) fn python_reaches(&self, one: ThingKey, other: ThingKey) -> Option<bool> {
        let order = self.python_order(other);
        let is_own = |order: &[Above], class| order.contains(&Above::Own(class));
        let has = |order: &[Above], class| is_own(order, class) || order.contains(&Above::Unknown);
        let known = self.memory.python.meeting.borrow().get(&one).cloned();
        let meeting = known.unwrap_or_else(|| {
            let all = self.reader.meeting().map(|class| self.python_order(class));
            all.filter(|order| is_own(order, one)).collect()
        });
        self.memory.python.meeting.borrow_mut().insert(one, meeting.clone());
        let is_met = || meeting.iter().any(|order| has(order, other));
        if has(&order, one) || is_own(&self.python_order(one), other) || is_met() {
            return Some(true);
        }
        is_whole(&order).then_some(false)
    }

    /// Whether what the classes give an attribute says all that it can hold. Nothing if a class from outside can add to it.
    pub(crate) fn python_settles(&self, class: ThingKey, name: Name, items: &[Item<'g>]) -> Option<bool> {
        let order = self.python_order(class);
        // A value on the class can decide itself what its name gives.
        let on_class = items.iter().filter(|item| item.kind == DeclKind::Variable && !item.flags.has(Flags::OPTIONAL));
        let has = |ty: &Ty<'g>, hook: &str| self.python_member(ty, Name::new(hook)).is_found();
        let decides = |ty: Ty<'g>| ["__get__", "__set__", "__set_name__"].iter().any(|hook| has(&ty, hook));
        if self.python_is_set(class, name) || on_class.map(|item| self.type_of_item(*item)).any(decides) {
            return Some(false);
        }
        is_whole(&order).then_some(true)
    }

    /// Whether code can set an attribute without the syntax for it.
    fn python_is_set(&self, class: ThingKey, name: Name) -> bool {
        let known = self.memory.python.opened.borrow().get(&class).copied();
        let (is_open, is_any) = known.unwrap_or_else(|| self.python_opened(class));
        self.memory.python.opened.borrow_mut().insert(class, (is_open, is_any));
        // Whoever sets one of something unknown needs its name, as a string or as a label.
        is_open || is_any && self.reader.is_quoted(name)
    }

    /// Whether some code can give the values of a class any attribute, and whether some does so with values of which nobody
    /// knows the class.
    fn python_opened(&self, class: ThingKey) -> (bool, bool) {
        let (mut is_open, mut is_any) = (false, false);
        for base in self.reader.opened() {
            let written = self.eval_value(base.written);
            for ty in if let Ty::PerBuild(types) = &written { &types[..] } else { std::slice::from_ref(&written) } {
                is_any |= matches!(ty, Ty::Unknown);
                let by = ty.clone().value().thing();
                is_open |= by.is_some_and(|(by, _)| self.python_reaches(class, by) == Some(true));
            }
        }
        (is_open, is_any)
    }

    /// The order of what one base brings along.
    fn python_base(&self, written: Written<'g>) -> VecDeque<Above> {
        let written = self.eval_value(written);
        let each = if let Ty::PerBuild(types) = &written { &types[..] } else { std::slice::from_ref(&written) };
        let is_outside = |ty: &&Ty| matches!(ty, Ty::Outside(_) | Ty::Sequence(_) | Ty::Map(..));
        let own: Vec<_> = each.iter().filter(|ty| !is_outside(ty)).map(class_of).collect();
        let before = match own[..] {
            [] => Some(Above::Outside),
            [Some(_)] => (each.len() > 1).then_some(Above::Either),
            // Of several bases, each is there on some way only.
            _ => Some(Above::Unknown),
        };
        let own = own.into_iter().flatten().flat_map(|class| self.python_order(class).to_vec());
        before.into_iter().chain(own).collect()
    }

    /// What a class, or a value of it, has under a name.
    fn python_of_class(&self, class: ThingKey, name: Name, is_value: bool) -> Resolution {
        let asked = (class, name, is_value);
        if let Some(known) = self.memory.python.members.borrow().get(&asked) {
            return *known;
        }
        let found = self.bounded(Resolution::Unresolved(Reason::TooFar), || self.python_look(class, name, is_value));
        self.memory.python.members.borrow_mut().insert(asked, found);
        found
    }

    fn python_look(&self, class: ThingKey, name: Name, is_value: bool) -> Resolution {
        let order = self.python_order(class);
        let mut found = Vec::new();
        // What a class before the one with the name can have, whether some class binds it, and whether one before that is
        // not known, which can also say itself what a value of the name means.
        let (mut before, mut is_bound, mut is_unread) = (None, false, false);
        // A class from outside has the name where the project's class with it is not the base.
        let (mut is_either, mut rest) = (false, None);
        for each in order.iter() {
            let key = match each {
                Above::Own(key) => *key,
                Above::Outside => {
                    before = before.or(Some(Resolution::External));
                    continue;
                }
                Above::Either => {
                    is_either |= !is_bound;
                    continue;
                }
                Above::Unknown => {
                    before = Some(Resolution::Unresolved(Reason::UnknownReceiver));
                    is_unread |= !is_bound;
                    continue;
                }
            };
            let own = self.reader.members(key, Meaning::VALUE, name);
            let (given, bound): (Vec<_>, Vec<_>) =
                own.found.iter().copied().partition(|each| each.flags.has(Flags::OPTIONAL));
            if is_either && !(given.is_empty() && bound.is_empty()) {
                rest = Some(Resolution::External);
            }
            if is_value {
                found.extend(given.iter().map(|each| self.found(each)));
            }
            if own.is_open && !is_bound {
                // Something that no rule has read can bind it.
                before = Some(Resolution::Unresolved(Reason::Unsupported));
                is_unread = true;
            }
            // The body of the class can bind it, and a method that gets the class: `cls.name = value`.
            let level = self.whichever(bound.iter().map(|each| self.found(each)));
            let Some(level) = level.filter(|_| !is_bound) else { continue };
            is_bound = true;
            let level = if before.is_some() { self.perhaps(level) } else { level };
            if !is_unread && bound.iter().any(|each| self.is_property(each)) {
                // It decides itself what a value of its name means.
                return self.whichever([level].into_iter().chain(rest)).unwrap_or(level);
            }
            found.push(level);
        }
        // The class that nobody knows can be any other one of the project, which has the name as well.
        let rest = rest.filter(|_| !found.is_empty());
        let found = self.whichever(found.into_iter().chain(rest)).filter(|_| !is_unread);
        if let Some(found) = found.or(before).or(is_either.then_some(Resolution::External)) {
            return found;
        }
        let of_all = if is_value { &OBJECT_NAMES } else { &CLASS_NAMES };
        if of_all.contains(&name) || OBJECT_NAMES.contains(&name) {
            return Resolution::External;
        }
        // Another class can have it, of which a value or a class stands here as well.
        Resolution::Unresolved(Reason::NoSuchMember)
    }

    fn is_property(&self, found: &Found) -> bool {
        found.kind == DeclKind::Function
            && self.item_of(found.symbol).is_some_and(|item| matches!(item.typing, Typing::Written(_)))
    }

    /// What is known about something from outside: a name, a member of a value that the project knows, or a type with
    /// types of the project between its brackets.
    pub(crate) fn python_outside(
        &self,
        at: Written<'g>,
        id: UseId,
        receiver: Option<&Ty<'g>>,
        args: &[Ty<'g>],
    ) -> Ty<'g> {
        let name = at.name(id).name;
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name);
        // What a module has from outside is known by its name alone.
        if let Some(receiver) = receiver.filter(|receiver| !matches!(receiver, Ty::Module(_))) {
            return Ty::Outside(match receiver {
                Ty::Outside(_) if at.is_class_name(id) => Origin::Unread,
                Ty::Outside(_) => Origin::Carrier,
                _ if receiver.touches_project() => Origin::Carrier,
                _ => Origin::Open,
            });
        }
        let arg = |at: usize| args.get(at).cloned().unwrap_or(Ty::Unknown);
        match () {
            // These say nothing about what a value has.
            _ if args.is_empty() && is(&["Any", "object"]) => Ty::Unknown,
            _ if args.is_empty() && CLOSED.contains(&name) => Ty::Outside(Origin::Closed),
            _ if args.is_empty() => Ty::Outside(self.python_origin(at, id, receiver)),
            _ if AROUND.contains(&name) => arg(0).as_written(),
            _ if is(&["Union"]) => self.one_of(args.iter().cloned()).as_written(),
            _ if is(&["Type", "type"]) => arg(0).type_name().as_written(),
            _ if args.len() > 1 && is(&["Tuple", "tuple"]) => self.python_tuple(args.to_vec()),
            _ if SEQUENCES.contains(&name) => Ty::Sequence(Rc::new(arg(0))),
            _ if MAPS.contains(&name) => Ty::Map(Rc::new(arg(0)), Rc::new(arg(1))),
            _ if HOLDING.contains(&name) => Ty::Map(Rc::new(Ty::Unknown), Rc::new(Ty::Unknown)),
            _ if is(&["Awaitable", "Coroutine"]) => arg(args.len() - 1).as_written(),
            _ => Ty::Outside(Origin::Carrier),
        }
    }

    /// What is known about a name from outside. Nobody here has read what another package does with what it gets, and a few
    /// modules of Python give whatever code has made.
    fn python_origin(&self, at: Written<'g>, id: UseId, receiver: Option<&Ty>) -> Origin {
        let NameShape { name, bound, .. } = at.name(id);
        let file = if let Some(Ty::Module(Module::File(file))) = receiver { *file } else { at.file() };
        let own = match (at.is_own().then(|| self.facts.uses[id].lexical), bound) {
            (Some(Lexical::Import(import)), _) | (_, Bound::Import(import)) => Some(at.import(import)),
            _ => None,
        };
        let import = match own {
            Some((from, kind, _)) => self.python_beyond(file, from, kind),
            None => self.python_brought_in(file, name),
        };
        let root = import.map_or(name, |(from, _)| Name::new(from.split('.').next().unwrap_or(from)));
        let has_star = || self.reader.imports(file).any(|import| import.kind == ImportKind::Star);
        match import {
            _ if GIVING.contains(&root) => Origin::Carrier,
            Some(_) if STANDARD_MODULES.contains(&root) => Origin::Open,
            None if BUILTINS.contains(&root) || !has_star() => Origin::Open,
            Some((_, ImportKind::Namespace)) => Origin::Unread,
            _ if at.is_class_name(id) => Origin::Unread,
            _ => Origin::Carrier,
        }
    }

    /// The import that brings a name of a file into the project, through whatever files hand it on.
    fn python_brought_in(&self, file: FileId, name: Name) -> Option<(&'g str, ImportKind<Name>)> {
        let import = self.reader.bindings(self.unit_of(file)?, name).next()?;
        self.python_beyond(file, &import.from, import.kind)
    }

    fn python_beyond(
        &self,
        file: FileId,
        from: &'g str,
        kind: ImportKind<Name>,
    ) -> Option<(&'g str, ImportKind<Name>)> {
        match (self.python_lead(file, from), kind) {
            (PythonTarget::File(module, _), ImportKind::Named(name)) => {
                self.bounded(None, || self.python_brought_in(module, name))
            }
            _ => Some((from, kind)),
        }
    }

    /// A list that has one of these types at each place.
    fn python_tuple(&self, each: Vec<Ty<'g>>) -> Ty<'g> {
        let any = self.one_of(each.iter().cloned());
        Ty::Applied(Rc::new(Ty::Sequence(Rc::new(any))), each.into())
    }

    /// What `with` gives for a value, which is what this method of it gives.
    fn python_entered(&self, value: &Ty<'g>, method: Name) -> Ty<'g> {
        match value {
            Ty::Outside(origin) if *origin != Origin::Carrier => value.clone(),
            // `@contextmanager def opened() -> Iterator[Row]`
            Ty::Sequence(each) => each.as_ref().clone(),
            _ => {
                let method = self.type_of(self.python_member(value, method));
                let Ty::Function(place, id, _) = method else { return Ty::Unknown };
                let result = place.list(place.signature(id).results).next();
                result.map_or(Ty::Unknown, |of| self.as_receiver(of, value).unwrap_or_else(|| self.eval_value(of)))
            }
        }
    }

    /// What a call of a function of the language gives, where that says something about members.
    pub(crate) fn python_built_in_call(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let callee = at.at(callee);
        let label = at.tags(args).into_iter().find_map(|(_, tag)| tag.label);
        let entered = [("with", "__enter__"), ("async with", "__aenter__")];
        if let Some((_, method)) = label.and_then(|label| entered.iter().find(|(words, _)| Name::new(words) == label)) {
            return Some(self.python_entered(&self.eval_value(callee), Name::new(method)));
        }
        let Term::Name(id) = callee.term() else { return None };
        let NameShape { name, of, .. } = callee.name(id);
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name);
        let given = |at_: usize| at.list(args).nth(at_).map_or(Ty::Unknown, |given| self.eval(given));
        // The second argument stands in where there is no value.
        let or_default = |value: Ty<'g>| {
            let is_spread = at.tags(args).into_iter().any(|(_, tag)| tag.marks.has(Marks::MANY));
            match args.range().len() {
                _ if is_spread => Ty::Unknown,
                0 | 1 => value,
                _ => self.one_of([value, grown(given(1))].into_iter()),
            }
        };
        if let Some(of) = of.filter(|_| OF_PARTS.contains(&name)) {
            match self.eval_value(callee.at(of)).unapplied() {
                Ty::Map(key, value) if is(&["items"]) => {
                    let pair = self.python_tuple(vec![key.as_ref().clone(), value.as_ref().clone()]);
                    return Some(Ty::Sequence(Rc::new(pair)));
                }
                Ty::Map(_, value) if is(&["values"]) => return Some(Ty::Sequence(value)),
                Ty::Map(_, value) if is(&["get", "pop", "setdefault"]) => {
                    return Some(or_default(value.as_ref().clone()))
                }
                Ty::Sequence(each) if is(&["pop", "popleft"]) => return Some(each.as_ref().clone()),
                _ => {}
            }
        }
        if self.meaning(callee, id) != Resolution::External {
            // `__new__` can make something else.
            let Ty::TypeName(made) = self.eval(callee) else { return None };
            let is_own = self.python_member(&made, Name::new("__new__")).is_found();
            return is_own.then(|| self.per_build([made.as_ref().clone(), Ty::Unknown].into()));
        }
        let each = |of| self.element(of, Part::Each);
        Some(match () {
            // The rules for syntax have an answer for every call in a method.
            _ if is(&["super", "getattr"]) || MAKING.contains(&name) => Ty::Unknown,
            _ if is(&["cast"]) => given(0).value(),
            _ if is(&["copy", "deepcopy"]) => {
                let value = given(0);
                let is_made = |hook| self.python_member(&value, Name::new(hook)).is_found();
                if COPY_HOOKS.split(' ').any(is_made) {
                    Ty::Unknown
                } else {
                    grown(value)
                }
            }
            // With more arguments, it makes a class.
            _ if is(&["type"]) && args.range().len() == 1 => grown(given(0)).type_name(),
            _ if is(&["type"]) => Ty::Unknown,
            _ if is(&["next"]) => or_default(each(given(0))),
            _ if is(&["enumerate"]) => Ty::Sequence(Rc::new(self.python_tuple(vec![Ty::Plain, each(given(0))]))),
            _ if is(&["zip"]) => {
                let all = at.list(args).map(|list| each(self.eval(list)));
                Ty::Sequence(Rc::new(self.python_tuple(all.collect())))
            }
            _ if MAPS.contains(&name) || HOLDING.contains(&name) => Ty::Map(Rc::new(Ty::Unknown), Rc::new(Ty::Unknown)),
            // They go through what they are given, and what they give can get nothing else.
            _ if !args.range().is_empty() && is(&["frozenset", "iter", "reversed", "tuple"]) => {
                Ty::Sequence(Rc::new(each(given(0))))
            }
            _ if SEQUENCES.contains(&name) || is(&["iter", "reversed", "sorted"]) => Ty::Sequence(Rc::new(Ty::Unknown)),
            // Whoever creates a value of a class gets one of it.
            _ if callee.is_class_name(id) => {
                return Some(self.eval_value(callee)).filter(|of| matches!(of, Ty::Outside(Origin::Unread)))
            }
            _ => return None,
        })
    }
}
