//! What the values of the standard library of C++ hold and give back, for the code that names the types.
//!
//! A type of the library is known by its name behind `std::`, or alone if the project has nothing of the name. Everything
//! else from outside stays as it is: nobody has read it.

use std::rc::Rc;
use std::sync::LazyLock;

use super::collections::platform;
use super::ty::{Origin, Ty};
use super::*;
use crate::engine::facts::cpp::{ARROW, POINTEE};
use crate::engine::facts::{of_name, path_of, List, Part};
use crate::engine::tables::Item;

/// What a type of the library is for the values that it was given.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    List,
    /// A list in which each value stands once, so that adding one says whether it was new.
    Set,
    Map,
    /// It stands in front of one value: `*it`, `it->size`.
    Pointer,
    /// It holds one value that only its methods give.
    Box,
    /// It has a value of another type at each place.
    Tuple,
    Function,
    /// Nothing of the project is in it.
    Closed,
}

/// What a method or a function of the library gives.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Gives {
    /// One of the values, or what stands under a key.
    One,
    Held,
    /// A place in the list, which also counts as a pointer.
    Place,
    /// Such a place, and whether the value is new. In a list only the place.
    Added,
    Pointer,
    Shared,
    /// The first argument, as it is.
    First,
    /// A pointer or a box with a new value of the type that the call names.
    Made(&'static str),
    Tuple,
    Text,
    Number,
}

type Table<T> = LazyLock<HashedMap<Name, T>>;

fn table<T: Copy>(rows: &[(T, &str)]) -> HashedMap<Name, T> {
    rows.iter().flat_map(|(what, all)| all.split_whitespace().map(|name| (Name::new(name), *what))).collect()
}

static TYPES: Table<Kind> = LazyLock::new(|| {
    table(&[
        (Kind::List, "array deque forward_list initializer_list list priority_queue queue span stack vector"),
        (Kind::Set, "multiset set unordered_multiset unordered_set"),
        (Kind::Map, "map multimap unordered_map unordered_multimap"),
        (Kind::Pointer, "optional shared_ptr unique_ptr"),
        (Kind::Box, "atomic future reference_wrapper shared_future weak_ptr"),
        (Kind::Tuple, "pair tuple"),
        (Kind::Function, "function"),
        (Kind::Closed, "string string_view wstring wstring_view"),
    ])
});

/// The types that a type of the library has inside: `std::vector<Item>::iterator`.
static INSIDE: Table<Gives> = LazyLock::new(|| {
    table(&[
        (Gives::Place, "const_iterator const_reverse_iterator iterator reverse_iterator"),
        (Gives::One, "const_reference element_type reference value_type"),
        (Gives::Held, "mapped_type"),
    ])
});

static METHODS: Table<Gives> = LazyLock::new(|| {
    table(&[
        (Gives::One, "back emplace_back front load top"),
        (Gives::Held, "at value value_or"),
        (
            Gives::Place,
            "before_begin begin cbegin cend crbegin crend emplace_hint end erase find lower_bound rbegin rend upper_bound",
        ),
        (Gives::Added, "emplace insert insert_or_assign try_emplace"),
        (Gives::Pointer, "data get release"),
        (Gives::Shared, "lock"),
        (Gives::Text, "str substr"),
        (Gives::Number, "count empty length size"),
    ])
});

static FUNCTIONS: Table<Gives> = LazyLock::new(|| {
    table(&[
        (Gives::Made("unique_ptr"), "make_unique"),
        (Gives::Made("shared_ptr"), "const_pointer_cast dynamic_pointer_cast make_shared static_pointer_cast"),
        (Gives::Made("optional"), "make_optional"),
        (Gives::Tuple, "make_pair make_tuple"),
        (Gives::Made("reference_wrapper"), "cref ref"),
        (Gives::One, "get"),
        (Gives::Place, "begin cbegin cend end rbegin rend"),
        (
            Gives::First,
            "adjacent_find as_const clamp exchange find find_end find_first_of find_if find_if_not forward lower_bound max \
            max_element min min_element move next partition prev remove remove_if search unique upper_bound",
        ),
    ])
});

/// A name of the library, if the type is one, and what it was given.
fn library<'t, 'g>(ty: &'t Ty<'g>) -> Option<(Name, &'t [Ty<'g>])> {
    let (of, given) = if let Ty::Applied(of, given) = ty { (of.as_ref(), &given[..]) } else { (ty, &[][..]) };
    if let Ty::Outside(Origin::Named(name)) = of { Some((*name, given)) } else { None }
}

/// The types of pointers and places have no name that code writes.
fn place_of<'g>(of: Ty<'g>) -> Ty<'g> {
    platform("shared_ptr", [of])
}

impl<'g> Resolver<'g> {
    /// What is known about a name from outside. `before` is the type of what stands in front of it.
    pub(crate) fn cpp_outside(&self, at: Written<'g>, id: UseId, before: Option<&Ty<'g>>, given: &[Ty<'g>]) -> Ty<'g> {
        let NameShape { name, of, usage, .. } = at.name(id);
        let std = Name::new("std");
        let before = before.cloned().or_else(|| of.map(|of| self.eval_value(at.at(of))));
        let is_std = matches!(&before, Some(Ty::Outside(Origin::Named(of))) if *of == std);
        if name == std && !is_std {
            return Ty::Outside(Origin::Named(std));
        }
        if let (true, Some(kind)) = (before.is_none() || is_std, TYPES.get(&name)) {
            let is_whole = *kind == Kind::Closed || !given.is_empty() || matches!(usage, Usage::Type | Usage::Qualifier);
            if is_whole || matches!(usage, Usage::Call(_) | Usage::Construct(_)) {
                let of = Ty::Outside(Origin::Named(name));
                return if given.is_empty() { of } else { Ty::Applied(Rc::new(of), given.into()) }.type_name();
            }
        }
        let known = before.as_ref().and_then(|before| self.cpp_known(before));
        if let Some((kind, types)) = known {
            let field = ["first", "second"].iter().position(|field| Name::new(field) == name);
            if let (Kind::Tuple, Some(at)) = (kind, field) {
                return types.get(at).cloned().unwrap_or(Ty::Unknown);
            }
            if let Some(gives) = INSIDE.get(&name) {
                return self.cpp_gives(kind, &types, *gives).as_written();
            }
            if !types.iter().any(Ty::touches_project) {
                return Ty::Outside(Origin::Closed);
            }
        }
        Ty::Outside(if before.is_none() && given.is_empty() || is_std { Origin::Unread } else { Origin::Handed })
    }

    /// What a type of the library is, or the one that a class of the project extends, and what it was given.
    fn cpp_known(&self, ty: &Ty<'g>) -> Option<(Kind, Rc<[Ty<'g>]>)> {
        if let Some((name, given)) = library(ty) {
            return TYPES.get(&name).map(|kind| (*kind, given.into()));
        }
        let (key, _) = ty.clone().unapplied().thing()?;
        let mut bases = self.bases(key).into_iter().filter(|base| base.kind == BaseKind::Extends);
        bases.find_map(|base| self.bounded(None, || self.cpp_known(&self.eval_value(base.written))))
    }

    fn cpp_gives(&self, kind: Kind, types: &[Ty<'g>], gives: Gives) -> Ty<'g> {
        let at = |index: usize| types.get(index).cloned().unwrap_or(Ty::Unknown);
        let each = || if kind == Kind::Map { platform("pair", types.iter().take(2).cloned()) } else { at(0) };
        match gives {
            Gives::One => each(),
            Gives::Held => at(usize::from(kind == Kind::Map)),
            Gives::Added if kind != Kind::List => platform("pair", [place_of(each()), Ty::Plain]),
            Gives::Place | Gives::Added => place_of(each()),
            Gives::Pointer if kind == Kind::Box => at(0),
            Gives::Pointer => Ty::Pointer(Rc::new(at(0))),
            Gives::Shared => platform("shared_ptr", [at(0)]),
            Gives::Text => platform("string", []),
            Gives::Number => Ty::Plain,
            Gives::First | Gives::Made(_) | Gives::Tuple => Ty::Unknown,
        }
    }

    /// What the call of something from the library gives, or of a method with several forms that all give the same.
    pub(crate) fn cpp_called(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let of = at.at(callee);
        let (named, types) = if let Term::Applied { base, args } = of.term() { (of.at(base), Some(args)) } else { (of, None) };
        if let Term::Name(id) = named.term() {
            let NameShape { name, of: before, .. } = named.name(id);
            let before = before.map(|of| self.eval_value(at.at(of)));
            match self.meaning(named, id) {
                Resolution::External => {
                    let is_std = before.as_ref().is_none_or(|ty| library(ty).is_some_and(|(of, _)| of == Name::new("std")));
                    if let (true, Some(gives)) = (is_std, FUNCTIONS.get(&name)) {
                        return Some(self.cpp_made(at, *gives, types, args));
                    }
                    let known = before.as_ref().and_then(|before| self.cpp_known(before)).zip(METHODS.get(&name));
                    if let Some(((kind, types), gives)) = known {
                        return Some(self.cpp_gives(kind, &types, *gives));
                    }
                }
                found @ (Resolution::OneOf(_) | Resolution::Several(_)) => return Some(self.cpp_result(found, before.as_ref())),
                found if matches!(before, Some(Ty::Applied(..) | Ty::Pointer(_))) => {
                    return Some(self.cpp_result(found, before.as_ref())).filter(|ty| !matches!(ty, Ty::Unknown));
                }
                _ => {}
            }
        }
        let ty = self.eval_value(of);
        let (kind, given) = library(&ty).and_then(|(name, given)| Some((TYPES.get(&name)?, given)))?;
        match given {
            [Ty::Function(place, id, _)] if *kind == Kind::Function => Some(self.results(*place, *id)),
            _ => None,
        }
    }

    fn cpp_made(&self, at: Written<'g>, gives: Gives, types: Option<List>, args: List) -> Ty<'g> {
        let mut types = types.into_iter().flat_map(|types| at.list(types)).map(|ty| self.eval_value(ty));
        let mut args = at.list(args).map(|arg| self.eval_value(arg));
        match gives {
            Gives::Made(name) => types.next().or_else(|| args.next()).map_or(Ty::Unknown, |of| platform(name, [of])),
            Gives::Tuple => platform("tuple", args),
            Gives::One => types.next().unwrap_or(Ty::Unknown),
            Gives::Place => args.next().map_or(Ty::Unknown, |of| place_of(self.cpp_element(&of, Part::Each))),
            _ => args.next().unwrap_or(Ty::Unknown),
        }
    }

    /// All that a result can lead to.
    pub(super) fn sets_of(&self, found: Resolution) -> Vec<Target> {
        match found {
            Resolution::OneOf(set) | Resolution::Several(set) => {
                let Set { targets, is_one, .. } = &self.sets.borrow()[set as usize];
                // Whoever has one part of a thing has all of it.
                targets[..if *is_one { 1 } else { targets.len() }].to_vec()
            }
            found => self.parted([found].into_iter()).0,
        }
    }

    /// What a call of one of several functions gives, if all of them give the same.
    fn cpp_result(&self, found: Resolution, of: Option<&Ty<'g>>) -> Ty<'g> {
        let types = self.sets_of(found).into_iter().map(|target| {
            let Some(item) = self.item_behind(target.into()) else { return Ty::Unknown };
            // The parameters are a part of the path of a function, and its class knows it without them.
            let item = Item { path: of_name(path_of(item.container, item.name)), ..item };
            let given: Vec<_> = of.and_then(|of| self.arguments(of, &item)).into_iter().collect();
            match self.type_of_item(item) {
                Ty::Function(place, id, _) => self.results(place, id).with_each(&given),
                _ => Ty::Unknown,
            }
        });
        self.common(types).unwrap_or(Ty::Unknown)
    }

    fn of_field(&self, of: &Ty<'g>, field: Item<'g>) -> Ty<'g> {
        let given: Vec<_> = self.arguments(of, &field).into_iter().collect();
        self.type_of_item(field).with_each(&given)
    }

    /// What stands at a place in a value, behind a pointer, or in each turn of a loop.
    pub(crate) fn cpp_element(&self, of: &Ty<'g>, part: Part) -> Ty<'g> {
        let of = of.clone().value();
        match (&of, part) {
            (Ty::Pointer(of) | Ty::Sequence(of), Part::Value | Part::Each | POINTEE | ARROW) => return of.as_ref().clone(),
            // `(*run)(3)`
            (Ty::Function(..), POINTEE) => return of,
            (Ty::PerBuild(types), _) => {
                return self.per_build(types.iter().map(|ty| self.cpp_element(ty, part)).collect());
            }
            _ => {}
        }
        if library(&of).is_none() && of.clone().unapplied().thing().is_some() {
            let operator = match part {
                Part::Value => "operator[]",
                POINTEE => "operator*",
                ARROW => "operator->",
                _ => "begin",
            };
            if let (Part::Nth(at), Some(item)) = (part, of.clone().unapplied().thing().and_then(|(_, symbol)| self.item_of(symbol?))) {
                return item.nth_field(at as usize).map_or(Ty::Unknown, |field| self.of_field(&of, field));
            }
            let ask = Ask { file: self.file, id: None, name: Name::new(operator), usage: Usage::Call(None), scope: None };
            if let Said::Here(found) | Said::Perhaps(found) = self.cpp_has(&ask, &of) {
                let ty = self.cpp_result(found, Some(&of));
                return if matches!(part, ARROW | Part::Each) { self.bounded(Ty::Unknown, || self.cpp_element(&ty, POINTEE)) } else { ty };
            }
        }
        let Some((kind, types)) = self.cpp_known(&of) else { return if matches!(of, Ty::Outside(_)) { of } else { Ty::Unknown } };
        match (kind, part) {
            (Kind::Tuple, Part::Nth(at)) => types.get(at as usize).cloned().unwrap_or(Ty::Unknown),
            (Kind::Map, Part::Value) => self.cpp_gives(kind, &types, Gives::Held),
            // `std::unique_ptr<Item[]>`
            (Kind::Pointer, Part::Value) if let Some(Ty::Sequence(of)) = types.first() => of.as_ref().clone(),
            (Kind::List | Kind::Set | Kind::Map, Part::Value | Part::Each) => self.cpp_gives(kind, &types, Gives::One),
            (Kind::Pointer, Part::Value | POINTEE | ARROW) => self.cpp_gives(kind, &types, Gives::One),
            _ => Ty::Unknown,
        }
    }
}
