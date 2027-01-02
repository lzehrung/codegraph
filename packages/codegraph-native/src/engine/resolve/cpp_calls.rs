//! Which of several functions of one name a call runs, by what is known about the types of its arguments.
//!
//! C++ asks for the function that takes every argument at least as well as each other one. That is certain if nothing about
//! the arguments is open. Otherwise the one that fits best is likely, and among equals nobody can tell.

use std::collections::HashMap;
use std::sync::LazyLock;

use super::cpp::is_of_block;
use super::ty::{Origin, Ty};
use super::*;
use crate::engine::facts::cpp::TURNS;
use crate::engine::facts::flags::cpp as marks;
use crate::engine::facts::{name_in, of_values, List};
use crate::engine::name::{names, HashedSet};
use crate::engine::tables::Item;

/// How a parameter takes an argument, the worst first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Fit {
    No,
    /// `...` takes everything, after all others.
    Dots,
    Unknown,
    /// Through a constructor of its class.
    Made,
    /// As another number, or as an object of the class above.
    Changed,
    /// As the number that the language counts with: `float` as `double`, `char` as `int`.
    Widened,
    /// The last parameter takes all that is left.
    Rest,
    /// Its type follows from the argument.
    Any,
    Same,
}

/// What the arguments say about several functions.
pub(super) enum Choice {
    Certain(usize),
    Likely(usize),
    /// Only the use of a template says which one it is, so all of them are meant.
    Dependent,
    Open,
}

const NUMBERS: &str = "bool char char16_t char32_t char8_t double float int long longlong short unsigned longunsigned \
    longlongunsigned shortunsigned charunsigned doublelong wchar_t";
const SIZED: &str = "int16_t int32_t int64_t int8_t intptr_t ptrdiff_t size_t ssize_t uint16_t uint32_t uint64_t uint8_t uintptr_t";
const TEXTS: &str = "string string_view wstring wstring_view";

static NUMBER_NAMES: LazyLock<HashedSet<Name>> = LazyLock::new(|| names(NUMBERS));
static SIZED_NAMES: LazyLock<HashedSet<Name>> = LazyLock::new(|| names(SIZED));
static TEXT_NAMES: LazyLock<HashedSet<Name>> = LazyLock::new(|| names(TEXTS));

fn named(ty: &Ty, all: &HashedSet<Name>) -> bool {
    matches!(ty, Ty::Outside(Origin::Named(name)) if all.contains(name))
}

fn is_number(ty: &Ty) -> bool {
    matches!(ty, Ty::Plain) || named(ty, &NUMBER_NAMES) || named(ty, &SIZED_NAMES)
}

fn is_widened(from: &Ty, to: &Ty) -> bool {
    let [from, to] = [from, to].map(|ty| if let Ty::Outside(Origin::Named(name)) = ty { Some(*name) } else { None });
    let is_one = |names: &str, of: Option<Name>| names.split(' ').any(|name| of == Some(Name::new(name)));
    is_one("float", from) && is_one("double", to) || is_one("bool char charunsigned short shortunsigned", from) && is_one("int", to)
}

impl<'g> Resolver<'g> {
    /// Chooses among the functions that take as many arguments as a call has. Each stands for a thing with all of its
    /// declarations.
    pub(super) fn cpp_chosen(&self, id: UseId, all: &[Item<'g>]) -> Choice {
        let args: Vec<_> = self.cpp_calls().get(&id).map_or(Vec::new(), |args| self.own(TermId::new(0)).list(*args).collect());
        let args: Vec<_> = args.into_iter().map(|arg| self.eval_value(arg)).collect();
        let is_fixed = if all.iter().any(|item| marks::reads(item.flags) != marks::reads(all[0].flags)) {
            Some(self.cpp_object(id))
        } else {
            None
        };
        let is_given = self.given_to(id).is_some() && all.iter().any(|item| marks::template(item.flags));
        let fits: Vec<Vec<Fit>> = all.iter().map(|item| {
            let object = is_fixed.map(|is_fixed| match (is_fixed, marks::reads(item.flags) || item.flags.has(Flags::STATIC)) {
                (Some(true), false) => Fit::No,
                (Some(false), true) => Fit::Any,
                (Some(_), _) => Fit::Same,
                (None, _) => Fit::Unknown,
            });
            // `first<int>(row)` asks for a template.
            let named = (is_given && !marks::template(item.flags)).then_some(Fit::No);
            object.into_iter().chain(named).chain(self.cpp_fits(item, &args, true)).collect()
        }).collect();
        let left: Vec<_> = (0..all.len()).filter(|at| !fits[*at].contains(&Fit::No)).collect();
        if let [only] = left[..] {
            return Choice::Certain(only);
        }
        // Nobody works out which types a concept lets pass.
        if left.iter().any(|at| marks::called(all[*at].flags)) {
            return Choice::Open;
        }
        // `int (&rows)[3]` takes an array before `const int *rows` does, and after `int *rows`.
        let is_array = |at: usize| left.iter().any(|own| matches!(self.cpp_params(&all[*own]).get(at), Some(Ty::Sequence(_))));
        let has_array = args.iter().enumerate().any(|(at, arg)| matches!(arg, Ty::Sequence(_)) && is_array(at));
        let is_known = !has_array && !left.iter().any(|at| fits[*at].contains(&Fit::Unknown));
        let beats = |one: usize, other: usize| {
            let pairs = || fits[one].iter().zip(&fits[other]);
            pairs().all(|(one, other)| one >= other) && (pairs().any(|(one, other)| one > other) || self.is_plainer(&all[one], &all[other]))
        };
        // A template that only takes some types hardly calls itself with the others.
        let is_own = |at: &usize| marks::picky(all[*at].flags) && self.stands_in(id, all[*at].symbol);
        let best = left.iter().copied().find(|at| left.iter().all(|other| at == other || beats(*at, *other)));
        match best {
            Some(best) if is_known && !marks::picky(all[best].flags) => Choice::Certain(best),
            Some(best) => Choice::Likely(best),
            None if left.iter().any(is_own) && left.len() == 2 => Choice::Likely(left[usize::from(is_own(&left[0]))]),
            None if args.iter().any(Ty::is_generic) || args.iter().any(|arg| matches!(arg, Ty::Unknown)) && self.is_in_template(id) => Choice::Dependent,
            None => Choice::Open,
        }
    }

    /// Whether a use stands in the body of a function.
    fn stands_in(&self, id: UseId, function: Symbol) -> bool {
        let mut around = self.facts.scopes_from(self.facts.uses[id].scope).filter_map(|(_, scope)| scope.decl);
        function.file == self.file && around.any(|own| self.facts.decls[own].stable == function.stable)
    }

    fn is_in_template(&self, id: UseId) -> bool {
        let is_open = |class| self.facts.type_parameters(class) > 0;
        let mut scopes = self.facts.scopes_from(self.facts.uses[id].scope);
        scopes.any(|(_, scope)| scope.kind == ScopeKind::Head && scope.decl.is_none_or(is_open))
    }

    /// Whether only the other one of two functions is a template, or a template that asks something of its types. Of two with
    /// the same parameters the class below hides the one that it takes with `using Base::size;`.
    fn is_plainer(&self, one: &Item<'g>, other: &Item<'g>) -> bool {
        let rank = |item: &Item<'g>| (marks::picky(item.flags), marks::template(item.flags));
        let class = |item: &Item<'g>| self.type_key(item.symbol.file, item.container).filter(|_| item.flags.has(Flags::MEMBER)).map(of_key);
        let is_below = || class(one).zip(class(other)).is_some_and(|(one, other)| one != other && self.is_key_above(one, other) == Some(true));
        rank(one) < rank(other) || rank(one) == rank(other) && is_below() && self.cpp_takes_same(one, other)
    }

    /// Whether two functions have the same parameters.
    pub(super) fn cpp_takes_same(&self, one: &Item<'g>, other: &Item<'g>) -> bool {
        let (left, right) = (self.cpp_params(one), self.cpp_params(other));
        marks::reads(one.flags) == marks::reads(other.flags) && left.len() == right.len() && left.iter().zip(&right).all(|(one, other)| one.is_same(other))
    }

    fn cpp_params(&self, item: &Item<'g>) -> Vec<Ty<'g>> {
        let own = item.signature.map(|id| item.place.signature(id).params);
        own.into_iter().flat_map(|own| item.place.list(own)).map(|param| self.eval_value(param)).collect()
    }

    /// Which of the templates for certain arguments a call runs, by its type: `template <> int size<double>(double);` takes a
    /// `double` and nothing that only turns into one. Nothing if the code does not say so.
    pub(super) fn cpp_special(&self, id: UseId, special: &[Found]) -> Option<Option<ThingKey>> {
        let args = self.cpp_calls().get(&id).filter(|_| self.given_to(id).is_none())?;
        let args: Vec<_> = self.own(TermId::new(0)).list(*args).map(|arg| self.eval_value(arg)).collect();
        let mut asked = None;
        for each in special {
            let item = self.item_of(each.symbol)?;
            let fits = self.cpp_fits(&item, &args, true);
            // Whether what a pointer leads to can change is not known here.
            if fits.contains(&Fit::Unknown) || args.is_empty() || args.iter().any(|arg| matches!(arg, Ty::Plain | Ty::Pointer(_) | Ty::Sequence(_))) {
                return None;
            }
            if fits.iter().all(|fit| *fit == Fit::Same) {
                asked = Some(each.ty);
            }
        }
        Some(asked)
    }

    /// The one of several functions, each found in another place, that a call runs.
    pub(super) fn cpp_best(&self, id: UseId, all: &[Resolution]) -> Option<Resolution> {
        let items: Vec<_> = all.iter().filter_map(|each| self.item_behind(self.sets_of(*each).first().copied()?.into())).collect();
        let is_whole = items.len() == all.len() && items.iter().all(|item| item.kind == DeclKind::Function);
        match self.cpp_chosen(id, Some(&items[..]).filter(|_| is_whole && matches!(self.facts.uses[id].usage, Usage::Call(Some(_))))?) {
            Choice::Certain(at) => Some(all[at]),
            Choice::Likely(at) if self.reader.is_trusting => Some(all[at]),
            _ => None,
        }
    }

    /// The arguments of each call, by the name of what it calls.
    pub(super) fn cpp_calls(&self) -> &HashMap<UseId, List> {
        self.memory.cpp.calls.get_or_init(|| {
            let calls = self.facts.terms.iter().filter_map(|(_, term)| if let Term::Call { callee, args } = term { Some((*callee, *args)) } else { None });
            calls.filter_map(|(callee, args)| Some((name_in(self.facts, callee)?, args))).collect()
        })
    }

    /// What a call means with the functions that stand beside the types of its arguments: `size(row)` for a `kit::Row` finds
    /// `kit::size` as well.
    pub(super) fn cpp_beside(&self, ask: &Ask, found: Resolution) -> Resolution {
        let (Some(id), Usage::Call(Some(1..))) = (ask.id, ask.usage) else { return found };
        let Some(args) = self.cpp_calls().get(&id).filter(|_| !self.given_to(id).is_some()) else { return found };
        let own: Vec<_> = match found {
            Resolution::External => Vec::new(),
            Resolution::Target(_) | Resolution::Several(_) | Resolution::OneOf(_) => self.sets_of(found),
            _ => return found,
        };
        // Only a function beside others lets the arguments say more, and not one that the block around the call announces.
        let mut own: Vec<_> = own.into_iter().filter_map(|target| self.item_behind(target.into())).collect();
        if own.iter().any(|item| is_of_block(item.flags)) {
            return found;
        }
        if matches!(found, Resolution::OneOf(_)) {
            // Only an object of its class finds a friend.
            let count = own.len();
            own.retain(|item| !marks::friend(item.flags));
            if own.len() == count {
                return found;
            }
        }
        if own.iter().any(|item| item.kind != DeclKind::Function || [Flags::MEMBER, Flags::LOCAL].iter().any(|flag| item.flags.has(*flag))) {
            return found;
        }
        let mut spaces = Vec::new();
        for arg in self.own(TermId::new(0)).list(*args) {
            self.cpp_around(&self.eval_value(arg), &mut spaces, 0);
        }
        let known: Vec<_> = own.iter().filter_map(|item| self.type_key(item.symbol.file, item.container)).map(of_key).collect();
        spaces.retain(|space| !known.contains(space));
        let others = spaces.into_iter().map(|space| {
            let friends = self.reader.members(space, Meaning::VALUE, ask.name).found.into_iter();
            let friends = friends.chain(self.reader.names(self.unit, Meaning::VALUE, ask.name).found.into_iter().filter(|_| space == self.cpp_top()));
            let friends: Vec<_> = friends.filter(|each| marks::friend(each.flags) && !is_of_block(each.flags)).collect();
            self.cpp_own(ask, space, None, &friends)
        });
        let mut all: Vec<_> = Some(found).filter(|_| !own.is_empty()).into_iter().collect();
        for said in others {
            match said {
                Said::Here(other) if !all.contains(&other) => all.push(other),
                Said::No | Said::Outside(None) | Said::Here(_) => {}
                _ => return Resolution::Unresolved(Reason::SeveralMembers),
            }
        }
        if let [only] = all[..] {
            return only;
        }
        if all.is_empty() {
            return found;
        }
        self.cpp_best(id, &all).unwrap_or(Resolution::Unresolved(Reason::SeveralMembers))
    }

    /// The namespaces around a type, those of what it is given and those of the classes above it.
    fn cpp_around(&self, ty: &Ty<'g>, found: &mut Vec<ThingKey>, depth: u32) {
        if depth > 8 || found.len() > 32 {
            return;
        }
        match ty {
            Ty::Pointer(of) | Ty::Sequence(of) => self.cpp_around(of, found, depth + 1),
            Ty::Applied(of, args) => {
                self.cpp_around(of, found, depth + 1);
                args.iter().for_each(|arg| self.cpp_around(arg, found, depth + 1));
            }
            Ty::Named { symbol, kind, key, .. } if is_type(*kind) => {
                let mut around = self.item_of(*symbol).map(|item| item.container);
                while let Some(path) = around {
                    let class = self.item_of(Symbol { file: symbol.file, stable: FileFacts::first_stable(of_values(path)) });
                    around = class.filter(|class| is_type(class.kind) && class.container != path).map(|class| class.container);
                    if around.is_none() {
                        found.extend(self.type_key(symbol.file, path).map(of_key).filter(|key| !found.contains(key)));
                    }
                }
                for (key, class) in self.cpp_sources_of(of_key(*key)).above.iter() {
                    let base = self.item_of(*class).map(|item| item.kind).unwrap_or(DeclKind::Class);
                    self.cpp_around(&Ty::Named { key: *key, symbol: *class, kind: base }, found, depth + 1);
                }
            }
            _ => {}
        }
    }

    /// How the parameters of a function take each argument. `can_make` says whether a constructor may stand between.
    fn cpp_fits(&self, item: &Item<'g>, args: &[Ty<'g>], can_make: bool) -> Vec<Fit> {
        let Some(signature) = item.signature.map(|id| item.place.signature(id)) else { return vec![Fit::Unknown; args.len()] };
        let params = self.cpp_params(item);
        let fit = |(at, arg): (usize, &Ty<'g>)| match params.get(at) {
            None => Fit::Dots,
            Some(Ty::Parameter { .. }) if signature.max_args.is_none() && at + 1 == params.len() => Fit::Rest,
            Some(param) => self.cpp_fit(arg, param, can_make),
        };
        args.iter().enumerate().map(fit).collect()
    }

    fn cpp_fit(&self, arg: &Ty<'g>, param: &Ty<'g>, can_make: bool) -> Fit {
        match (arg, param) {
            (_, Ty::Parameter { .. }) => Fit::Any,
            (Ty::Unknown | Ty::Parameter { .. } | Ty::PerBuild(_), _) | (_, Ty::Unknown | Ty::PerBuild(_)) => Fit::Unknown,
            (Ty::Outside(Origin::Handed | Origin::Unread), _) | (_, Ty::Outside(Origin::Handed | Origin::Unread)) => Fit::Unknown,
            // A number that is written as `0` is a pointer to nothing as well.
            (Ty::Plain, Ty::Pointer(_)) => Fit::Changed,
            (Ty::Plain, _) if is_number(param) => Fit::Changed,
            (Ty::Pointer(one) | Ty::Sequence(one), Ty::Pointer(other) | Ty::Sequence(other)) => self.cpp_fit_behind(one, other),
            (Ty::Applied(one, _), Ty::Applied(other, args)) if one.is_same(other) => {
                if args.iter().any(Ty::is_generic) { Fit::Any } else if arg.is_same(param) { Fit::Same } else { Fit::Unknown }
            }
            _ if arg.is_same(param) || arg.thing().zip(param.thing()).is_some_and(|((one, _), (other, _))| of_key(one) == of_key(other)) => Fit::Same,
            // `int32_t` is another name for one of the others.
            _ if is_number(arg) && is_number(param) && (named(arg, &SIZED_NAMES) || named(param, &SIZED_NAMES)) => Fit::Unknown,
            _ if is_number(arg) && is_number(param) => if is_widened(arg, param) { Fit::Widened } else { Fit::Changed },
            (Ty::Pointer(_) | Ty::Sequence(_), _) if matches!(param, Ty::Outside(Origin::Named(name)) if *name == Name::new("bool")) => Fit::Changed,
            (Ty::Pointer(_) | Ty::Sequence(_), _) if is_number(param) => Fit::No,
            (_, Ty::Pointer(_)) if is_number(arg) || named(arg, &TEXT_NAMES) => Fit::No,
            (Ty::Pointer(of) | Ty::Sequence(of), _) if named(param, &TEXT_NAMES) => if is_number(of) { Fit::Made } else { Fit::No },
            _ if named(param, &TEXT_NAMES) && named(arg, &TEXT_NAMES) => Fit::Made,
            _ if named(param, &TEXT_NAMES) && is_number(arg) || named(arg, &TEXT_NAMES) && is_number(param) => Fit::No,
            _ if is_number(param) && self.is_enum(arg) => Fit::Changed,
            (_, Ty::Pointer(_)) if self.is_enum(arg) => Fit::No,
            (_, Ty::Named { kind: DeclKind::Enum, .. }) => Fit::No,
            (_, Ty::Named { .. } | Ty::Inline(_, Some(_))) => self.cpp_fit_class(arg, param, can_make),
            (Ty::Named { .. }, _) if (is_number(param) || matches!(param, Ty::Pointer(_)) || named(param, &TEXT_NAMES)) && self.cpp_stays(arg) => Fit::No,
            _ => Fit::Unknown,
        }
    }

    fn is_enum(&self, ty: &Ty<'g>) -> bool {
        let class = ty.thing().and_then(|(_, symbol)| self.item_of(symbol?));
        class.is_some_and(|class| class.kind == DeclKind::Enum)
    }

    /// Whether an object is never turned into something else, as with `operator bool()`.
    fn cpp_stays(&self, of: &Ty<'g>) -> bool {
        let ask = Ask { file: self.file, id: None, name: Name::new(TURNS), usage: Usage::Read, scope: None };
        self.cpp_has(&ask, of) == Said::No
    }

    fn cpp_fit_behind(&self, one: &Ty<'g>, other: &Ty<'g>) -> Fit {
        match (one, other) {
            (_, Ty::Parameter { .. }) => Fit::Any,
            (Ty::Unknown | Ty::Parameter { .. } | Ty::PerBuild(_), _) | (_, Ty::Unknown | Ty::PerBuild(_)) => Fit::Unknown,
            _ if one.is_same(other) => Fit::Same,
            (_, Ty::Outside(Origin::Named(name))) if *name == Name::new("void") => Fit::Changed,
            _ if is_number(one) || is_number(other) => Fit::No,
            _ => self.cpp_is_above(one, other).map_or(Fit::Unknown, |is| if is { Fit::Changed } else { Fit::No }),
        }
    }

    /// Whether a class takes a value as one of a class below it, or has a constructor for it.
    fn cpp_fit_class(&self, arg: &Ty<'g>, param: &Ty<'g>, can_make: bool) -> Fit {
        let is_above = self.cpp_is_above(arg, param);
        if is_above == Some(true) {
            return Fit::Changed;
        }
        // Only one constructor can stand between.
        if !can_make {
            let is_other = is_above == Some(false) || arg.clone().unapplied().thing().is_none();
            return if is_other { Fit::No } else { Fit::Unknown };
        }
        let Some(class) = param.thing().and_then(|(_, symbol)| self.item_of(symbol?)) else { return Fit::Unknown };
        let key = ThingKey::new(self.unit, class.symbol.file, of_values(class.path));
        let own = self.reader.members(key, Meaning::VALUE, class.name).found.into_iter().filter(|each| marks::constructor(each.flags));
        let own = own.filter_map(|each| self.item_of(each.symbol)).filter(|own| own.signature.is_some_and(|id| own.place.signature(id).takes(1)));
        let best = own.filter_map(|own| self.cpp_fits(&own, std::slice::from_ref(arg), false).pop()).max();
        // A class can say itself what it is turned into, and `Row{}` can stand without a constructor for it.
        let is_closed = !marks::bodiless(class.flags) && (arg.clone().unapplied().thing().is_none() || is_above.is_some() && self.cpp_stays(arg));
        match best {
            None if is_closed && is_above == Some(false) => Fit::No,
            Some(Fit::No) | None if is_closed && (is_number(arg) || matches!(arg, Ty::Pointer(_)) || is_above == Some(false)) => Fit::No,
            Some(Fit::No | Fit::Unknown) | None => Fit::Unknown,
            Some(_) => Fit::Made,
        }
    }

    /// Whether the second class is one of those above the first one. Nothing if not all of them are known.
    fn cpp_is_above(&self, one: &Ty<'g>, other: &Ty<'g>) -> Option<bool> {
        let (key, _) = one.clone().unapplied().thing()?;
        let (wanted, _) = other.clone().unapplied().thing()?;
        self.is_key_above(of_key(key), of_key(wanted))
    }

    fn is_key_above(&self, key: ThingKey, wanted: ThingKey) -> Option<bool> {
        let (mut open, mut seen) = (vec![key], HashedSet::default());
        while let Some(next) = open.pop() {
            if next == wanted {
                return Some(true);
            }
            if !seen.insert(next) {
                continue;
            }
            let sources = self.cpp_sources_of(next);
            if sources.is_unknown || sources.is_outside {
                return None;
            }
            open.extend(sources.above.iter().map(|(key, _)| *key));
        }
        Some(false)
    }

    /// Whether the object that a call asks is one that nobody may change. Nothing if the code does not say so.
    fn cpp_object(&self, id: UseId) -> Option<bool> {
        match self.facts.uses[id].place {
            Place::Member(of) => self.cpp_is_fixed(of),
            _ => self.cpp_this(id),
        }
    }

    /// The same for the object of the function around a use.
    fn cpp_this(&self, id: UseId) -> Option<bool> {
        let mut around = self.facts.scopes_from(self.facts.uses[id].scope).filter_map(|(_, scope)| scope.decl);
        let own = around.find(|own| self.facts.decls[*own].kind == DeclKind::Function)?;
        Some(marks::reads(self.facts.decls[own].flags))
    }

    fn cpp_is_fixed(&self, of: TermId) -> Option<bool> {
        match self.facts.terms[of] {
            Term::Name(id) => {
                let item = self.item_behind(self.resolve(id))?;
                match item.typing {
                    _ if marks::fixed(item.flags) => Some(true),
                    Typing::Written(_) if item.flags.has(Flags::MEMBER) && !item.flags.has(Flags::STATIC) => {
                        // What a pointer leads to is no part of the object.
                        let is_apart = matches!(self.type_of_item(item), Ty::Pointer(_));
                        if is_apart { Some(false) } else { self.cpp_object(id) }
                    }
                    Typing::Written(_) => Some(false),
                    _ => None,
                }
            }
            Term::Call { callee, .. } => {
                let named = name_in(self.facts, callee)?;
                let found = self.resolve(named);
                // What a library gives of an object is as fixed as that: `rows.back()`.
                if let (Resolution::External, Place::Member(of)) = (found, self.facts.uses[named].place) {
                    return self.cpp_is_fixed(of);
                }
                let all: Vec<_> = self.sets_of(found).into_iter().filter_map(|each| self.item_behind(each.into())).collect();
                let is_fixed = marks::fixed(all.first()?.flags);
                all.iter().all(|item| item.kind == DeclKind::Function && marks::fixed(item.flags) == is_fixed).then_some(is_fixed)
            }
            Term::Element { of, .. } => self.cpp_is_fixed(of),
            Term::Pointer(of) | Term::Address(of) => self.cpp_is_fixed(of),
            Term::This { .. } => None,
            _ => None,
        }
    }
}

fn of_key(key: ThingKey) -> ThingKey {
    ThingKey(of_values(key.0))
}
