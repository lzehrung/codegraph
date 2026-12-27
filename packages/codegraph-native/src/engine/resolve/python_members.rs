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

use super::python_modules::PythonTarget;
use super::python_names::{CLASS_NAMES, FUNCTION_NAMES, OBJECT_NAMES};
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{DeclKind, List, Part, Typing};
use crate::engine::tables::Found;

/// How many classes one can stand behind.
const MAX_CLASSES: usize = 64;

/// A class in the order in which Python looks for a name.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Above {
    Own(ThingKey),
    /// It comes from outside the project.
    Outside,
    Unknown,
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
            Ty::TypeName(ty) => match ty.as_ref() {
                Ty::Named { key, .. } | Ty::Inline(key, _) => self.python_of_class(*key, name, false),
                Ty::Outside(Origin::Closed | Origin::Open) => Resolution::External,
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
            // Of several bases, each is there on some way only.
            all.extend((each.len() > 1).then_some(Above::Unknown));
            for ty in each {
                match ty {
                    Ty::Named { key, .. } | Ty::Inline(key, _) => all.extend(self.python_order(*key).iter()),
                    Ty::Outside(_) | Ty::Sequence(_) | Ty::Map(..) => all.push(Above::Outside),
                    _ => all.push(Above::Unknown),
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
        for each in order.iter() {
            let key = match each {
                Above::Own(key) => *key,
                Above::Outside => {
                    before = before.or(Some(Resolution::External));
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
            if is_value {
                found.extend(given.iter().map(|each| self.found(each)));
            }
            if own.is_open && !is_bound {
                // Something that no rule has read can bind it.
                before = Some(Resolution::Unresolved(Reason::Unsupported));
                is_unread = true;
            }
            let Some(level) = self.thing(&bound, Reason::SeveralMembers).filter(|_| !is_bound) else { continue };
            is_bound = true;
            let level = if before.is_some() { self.perhaps(level) } else { level };
            if !is_unread && bound.iter().any(|each| self.is_property(each)) {
                // It decides itself what a value of its name means.
                return level;
            }
            found.push(level);
        }
        // The class that nobody knows can be any other one of the project, which has the name as well.
        let found = self.whichever(found.into_iter()).filter(|_| !is_unread);
        if let Some(found) = found.or(before) {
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
            _ if is(&["Tuple", "tuple"]) => Ty::Sequence(Rc::new(self.one_of(args.iter().cloned()))),
            _ if is(&SEQUENCES) => Ty::Sequence(Rc::new(arg(0))),
            _ if is(&MAPS) => Ty::Map(Rc::new(arg(0)), Rc::new(arg(1))),
            _ if is(&["Awaitable", "Coroutine"]) => arg(args.len() - 1).as_written(),
            _ => Ty::Outside(Origin::Carrier),
        }
    }

    /// What a call of a function of the language gives, where that says something about members.
    pub(crate) fn python_built_in_call(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let callee = at.at(callee);
        let Term::Name(id) = callee.term() else { return None };
        let name = callee.name(id);
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name.name);
        if !is(&LISTING) && !is(&["cast", "next", "super", "type"]) || self.meaning(callee, id) != Resolution::External
        {
            return None;
        }
        let first = at.list(args).next();
        let first = || first.map_or(Ty::Unknown, |first| self.eval(first));
        Some(match () {
            // The rules for syntax have an answer for every call in a method.
            _ if is(&["super"]) => Ty::Unknown,
            _ if is(&["cast"]) => first().value(),
            _ if is(&["type"]) => first().type_name(),
            _ if is(&["next"]) => self.element(first(), Part::Each),
            _ if args.range().is_empty() => Ty::Sequence(Rc::new(Ty::Unknown)),
            _ => Ty::Sequence(Rc::new(self.element(first(), Part::Each))),
        })
    }
}
