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

use std::rc::Rc;
use std::sync::LazyLock;

use super::python_modules::PythonTarget;
use super::python_names::{CLASS_NAMES, FUNCTION_NAMES, OBJECT_NAMES};
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{DeclKind, List, Part, Typing};
use crate::engine::name::HashedSet;
use crate::engine::tables::Found;

/// How many classes one can stand behind.
const MAX_CLASSES: usize = 64;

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

/// The class that a value or a name of this type has.
fn class_of(ty: &Ty) -> Option<ThingKey> {
    match ty {
        Ty::Applied(ty, _) => class_of(ty),
        ty => ty.thing().map(|(key, _)| key),
    }
}

/// Generic types from outside that hold what stands between their brackets.
const SEQUENCES: [&str; 26] = [
    "AsyncGenerator",
    "AsyncIterable",
    "AsyncIterator",
    "Collection",
    "Deque",
    "FrozenSet",
    "Generator",
    "Iterable",
    "Iterator",
    "KeysView",
    "List",
    "MutableSequence",
    "MutableSet",
    "Reversible",
    "Sequence",
    "Set",
    "Tuple",
    "ValuesView",
    "WeakSet",
    "array",
    "deque",
    "frozenset",
    "list",
    "set",
    "tuple",
    "AbstractSet",
];

const MAPS: [&str; 10] = [
    "ChainMap",
    "DefaultDict",
    "Dict",
    "Mapping",
    "MutableMapping",
    "OrderedDict",
    "WeakKeyDictionary",
    "WeakValueDictionary",
    "defaultdict",
    "dict",
];

/// They say something about a type that decides nothing about its members.
const AROUND: [&str; 8] =
    ["Annotated", "ClassVar", "Final", "InitVar", "NotRequired", "Optional", "ReadOnly", "Required"];

/// Functions of the language that give a list, or something like it, of what they are given.
const LISTING: [&str; 7] = ["frozenset", "iter", "list", "reversed", "set", "sorted", "tuple"];

/// Others of which the arguments say what they give.
const OF_FIRST: [&str; 8] = ["cast", "copy", "deepcopy", "enumerate", "next", "super", "type", "zip"];

/// Methods of lists and maps that give a part of them.
const OF_PARTS: [&str; 7] = ["copy", "get", "items", "pop", "popleft", "setdefault", "values"];

static CALLED: LazyLock<HashedSet<Name>> =
    LazyLock::new(|| [&LISTING[..], &OF_FIRST, &OF_PARTS, &MAKING].concat().into_iter().map(Name::new).collect());

/// Functions and classes that make a type. What code writes with it can have members of the project.
const MAKING: [&str; 6] = ["NamedTuple", "NewType", "ParamSpec", "TypeVar", "TypeVarTuple", "namedtuple"];

/// Functions and classes of the language that never give a value of the project.
const CLOSED: [&str; 24] = [
    "abs",
    "bool",
    "bytearray",
    "bytes",
    "callable",
    "chr",
    "complex",
    "float",
    "format",
    "hasattr",
    "hash",
    "hex",
    "id",
    "input",
    "int",
    "isinstance",
    "issubclass",
    "len",
    "open",
    "ord",
    "range",
    "repr",
    "round",
    "str",
];

/// Whether a class can get names from others that nobody here has read.
pub(crate) fn has_other_names(file: FileId, facts: &FileFacts, reader: Reader, class: TypePath) -> bool {
    let resolver = Resolver::new(file, facts, reader);
    let order = resolver.type_key(file, class).map(|class| resolver.python_order(class));
    order.is_none_or(|order| order.iter().any(|each| !matches!(each, Above::Own(_))))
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
                (_, Ty::Outside(Origin::Closed | Origin::Open)) => Resolution::External,
                _ => unknown,
            },
            Ty::Function(..) if FUNCTION_NAMES.contains(&name) => Resolution::External,
            Ty::Outside(Origin::Closed | Origin::Open) | Ty::Plain | Ty::Sequence(_) | Ty::Map(..) => {
                Resolution::External
            }
            _ => unknown,
        }
    }

    /// The classes that one takes its names from, itself first.
    fn python_order(&self, class: ThingKey) -> Rc<[Above]> {
        if let Some(known) = self.memory.python.orders.borrow().get(&class) {
            return known.clone();
        }
        // A class that comes back to itself has no order.
        self.memory.python.orders.borrow_mut().insert(class, [Above::Own(class), Above::Unknown].into());
        let mut all = vec![Above::Own(class)];
        for base in self.bases(class).into_iter().filter(|base| base.kind == BaseKind::Extends) {
            let written = self.eval_value(base.written);
            let each = if let Ty::PerBuild(types) = &written { &types[..] } else { std::slice::from_ref(&written) };
            let is_outside = |ty: &&Ty| matches!(ty, Ty::Outside(_) | Ty::Sequence(_) | Ty::Map(..));
            let own: Vec<_> = each.iter().filter(|ty| !is_outside(ty)).map(class_of).collect();
            match own[..] {
                [] => all.push(Above::Outside),
                [Some(class)] => {
                    all.extend((each.len() > 1).then_some(Above::Either));
                    all.extend(self.python_order(class).iter());
                }
                // Of several bases, each is there on some way only.
                _ => {
                    all.push(Above::Unknown);
                    own.iter().flatten().for_each(|class| all.extend(self.python_order(*class).iter()));
                }
            }
        }
        if all.len() > MAX_CLASSES {
            all = vec![Above::Own(class), Above::Unknown];
        }
        // One that several classes extend stands behind the last of them.
        let is_last = |(at, each): &(usize, &Above)| !matches!(each, Above::Own(_)) || !all[at + 1..].contains(each);
        let order: Rc<[Above]> = all.iter().enumerate().filter(is_last).map(|(_, each)| *each).collect();
        self.memory.python.orders.borrow_mut().insert(class, order.clone());
        order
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
            return Ty::Outside(if receiver.touches_project() { Origin::Carrier } else { Origin::Open });
        }
        let arg = |at: usize| args.get(at).cloned().unwrap_or(Ty::Unknown);
        match () {
            _ if args.is_empty() && is(&CLOSED) => Ty::Outside(Origin::Closed),
            _ if args.is_empty() && is(&MAKING) => Ty::Outside(Origin::Carrier),
            _ if args.is_empty() => Ty::Outside(Origin::Open),
            _ if is(&AROUND) => arg(0).as_written(),
            _ if is(&["Union"]) => self.one_of(args.iter().cloned()).as_written(),
            _ if is(&["Type", "type"]) => arg(0).type_name().as_written(),
            _ if args.len() > 1 && is(&["Tuple", "tuple"]) => self.python_tuple(args.to_vec()),
            _ if is(&SEQUENCES) => Ty::Sequence(Rc::new(arg(0))),
            _ if is(&MAPS) => Ty::Map(Rc::new(arg(0)), Rc::new(arg(1))),
            _ if is(&["Awaitable", "Coroutine"]) => arg(args.len() - 1).as_written(),
            _ => Ty::Outside(Origin::Carrier),
        }
    }

    /// A list that has one of these types at each place.
    fn python_tuple(&self, each: Vec<Ty<'g>>) -> Ty<'g> {
        let any = self.one_of(each.iter().cloned());
        Ty::Applied(Rc::new(Ty::Sequence(Rc::new(any))), each.into())
    }

    /// What a call of a function of the language gives, where that says something about members.
    pub(crate) fn python_built_in_call(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let callee = at.at(callee);
        let Term::Name(id) = callee.term() else { return None };
        let name = callee.name(id);
        if !CALLED.contains(&name.name) {
            return None;
        }
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name.name);
        if let Some(of) = name.of {
            match self.eval_value(callee.at(of)).unapplied() {
                Ty::Map(key, value) if is(&["items"]) => {
                    let pair = self.python_tuple(vec![key.as_ref().clone(), value.as_ref().clone()]);
                    return Some(Ty::Sequence(Rc::new(pair)));
                }
                Ty::Map(_, value) if is(&["values"]) => return Some(Ty::Sequence(value)),
                Ty::Map(_, value) if is(&["get", "pop", "setdefault"]) => return Some(value.as_ref().clone()),
                Ty::Sequence(each) if is(&["pop", "popleft"]) => return Some(each.as_ref().clone()),
                list @ (Ty::Map(..) | Ty::Sequence(_)) if is(&["copy"]) => return Some(list),
                _ => {}
            }
        }
        if !is(&LISTING) && !is(&OF_FIRST) && !is(&MAKING) || self.meaning(callee, id) != Resolution::External {
            return None;
        }
        let given = |at_: usize| at.list(args).nth(at_).map_or(Ty::Unknown, |given| self.eval(given));
        let each = |of| self.element(of, Part::Each);
        Some(match () {
            // The rules for syntax have an answer for every call in a method.
            _ if is(&["super"]) || is(&MAKING) => Ty::Unknown,
            _ if is(&["cast"]) => given(0).value(),
            _ if is(&["copy", "deepcopy"]) => given(0),
            _ if is(&["type"]) => given(0).type_name(),
            _ if is(&["next"]) => each(given(0)),
            _ if is(&["enumerate"]) => Ty::Sequence(Rc::new(self.python_tuple(vec![Ty::Plain, each(given(0))]))),
            _ if is(&["zip"]) => {
                let all = at.list(args).map(|list| each(self.eval(list)));
                Ty::Sequence(Rc::new(self.python_tuple(all.collect())))
            }
            _ if args.range().is_empty() => Ty::Sequence(Rc::new(Ty::Unknown)),
            _ => Ty::Sequence(Rc::new(each(given(0)))),
        })
    }
}
