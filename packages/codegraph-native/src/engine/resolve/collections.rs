//! How a written type supplies elements, lambda arguments and results. The names and methods are the language's.

use super::*;
use crate::engine::facts::Part;
use crate::engine::tables::Item;

/// How many types above one are looked at. `class Box<T> : Lid<Box<Box<T>>>` has no end of them.
const MOST_ABOVE: usize = 256;

/// What is known about a type by its name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    /// Anything can stand for it.
    Any,
    /// Another number can stand for it in some places.
    Number,
    /// No value of another type of the platform can.
    Value,
    Text,
    /// Holds many values of the type that it was given.
    List,
    /// What every list is.
    Lists,
    Map,
    Pair,
    /// Holds many values of the second type.
    Group,
    /// Holds one value.
    Holder,
    /// A function that takes all types but the last, which it gives back.
    Function,
    /// A function that takes all types that it was given.
    Action,
    /// The same with a truth value to give back.
    Test,
    /// A function that takes two values of the type.
    Comparison,
    /// A function that takes whoever calls it and a value of the type.
    Handler,
    /// Stands for the function type that it was given.
    Quoted,
}

/// What a method of every sequence gives back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Gives {
    /// A sequence of the same values.
    All,
    /// One of them.
    One,
    Truth,
    Count,
    /// A sequence of what the function that it takes gives.
    Results,
    /// A sequence of what is in the sequences that the function gives.
    Inner,
    /// Sequences of the values, each with what the function gives for it.
    Groups,
    /// The values, or what the second function gives for each, by what the first one gives.
    Map,
    Array,
    /// Something else. The function that it takes gets the values all the same.
    Other,
}

/// A type of the platform with a name, for these types.
pub(super) fn platform<'g>(name: &str, given: impl IntoIterator<Item = Ty<'g>>) -> Ty<'g> {
    let of = Ty::Outside(Origin::Named(Name::new(name)));
    let given: Rc<[_]> = given.into_iter().collect();
    if given.is_empty() {
        of
    } else {
        Ty::Applied(Rc::new(of), given)
    }
}

/// What nobody knows about something from a package, unless nothing of the project can be behind it.
pub(super) fn lost_in<'g>(ty: &Ty<'g>) -> Ty<'g> {
    if ty.touches_project() {
        Ty::Unknown
    } else {
        Ty::Outside(Origin::Closed)
    }
}

pub(super) trait Collections<'g>: std::ops::Deref<Target = Resolver<'g>> {
    const SEQUENCE: &'static str;
    const GROUP: &'static str;
    const MAP: &'static str;
    const COUNT: &'static str;
    const TRUTH: &'static str;
    const PAIR: &'static str;
    const ACTION: &'static str;
    const OBJECT: &'static str;
    fn kind<'t>(&self, ty: &'t Ty<'g>) -> Option<(Kind, &'t [Ty<'g>])>;
    fn part(&self, of: &Ty<'g>, part: Part) -> Ty<'g>;

    /// The types directly above one, for the types that it was given itself.
    fn above(&self, ty: &Ty<'g>) -> Vec<Ty<'g>> {
        let (of, given) = if let Ty::Applied(of, given) = ty { (of.as_ref(), Some(given)) } else { (ty, None) };
        let Some((key, symbol)) = of.thing() else { return Vec::new() };
        let first = || symbol.and_then(|symbol| self.item_of(symbol)).map(|item| item.first_type_parameter());
        let given: Vec<_> = given.and_then(|given| Some((first()?, given.clone()))).into_iter().collect();
        let bases = self.bases(key).into_iter().filter(|base| base.kind != BaseKind::Embeds);
        bases.map(|base| self.eval_value(base.written).with_each(&given)).collect()
    }

    /// All types above one, each once, the nearest first.
    fn further_above(&self, ty: &Ty<'g>) -> Vec<Ty<'g>> {
        let (mut all, mut at) = (self.above(ty), 0);
        while let Some(next) = all.get(at).filter(|_| all.len() < MOST_ABOVE).cloned() {
            for base in self.above(&next) {
                if !all.iter().any(|known| known.is_same(&base)) {
                    all.push(base);
                }
            }
            at += 1;
        }
        all
    }

    fn is_list(&self, ty: &Ty<'g>) -> bool {
        matches!(self.kind(ty), Some((Kind::List | Kind::Lists, [_])))
    }

    /// What a loop over a value gives.
    fn each(&self, ty: &Ty<'g>) -> Ty<'g> {
        self.part(ty, Part::Each)
    }

    fn held(&self, kind: Kind, given: &[Ty<'g>], part: Part) -> Option<Ty<'g>> {
        let at = |index: usize| given.get(index).cloned().unwrap_or(Ty::Unknown);
        Some(match (kind, part) {
            (Kind::List | Kind::Lists | Kind::Holder, Part::Each | Part::Value) => at(0),
            (Kind::Map, Part::Each) => platform(Self::PAIR, given.iter().cloned()),
            (Kind::Map, Part::Value) | (Kind::Group, Part::Each) => at(1),
            (Kind::Pair, Part::Nth(index)) => at(index as usize),
            (Kind::Function, Part::Nth(index)) if index as usize + 1 < given.len() => at(index as usize),
            (Kind::Action | Kind::Test, Part::Nth(index)) => at(index as usize),
            // The handler's event argument takes the written type before the general sender rule.
            (Kind::Comparison, Part::Nth(_)) | (Kind::Handler, Part::Nth(1)) => at(0),
            (Kind::Handler, Part::Nth(_)) => platform(Self::OBJECT, []),
            _ => return None,
        })
    }

    /// A type of the project holds what the collection holds that it extends.
    fn part_above(&self, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let above = self.above(ty);
        let known =
            above.iter().find(|base| matches!(self.kind(base), Some((Kind::List | Kind::Lists | Kind::Map, _))));
        known
            .or(above.iter().find(|base| base.touches_project()))
            .map_or(Ty::Unknown, |base| self.bounded(Ty::Unknown, || self.part(base, part)))
    }

    /// The type of a member of a type, for what that one was given.
    fn of_member(&self, ty: &Ty<'g>, symbol: Symbol) -> Ty<'g> {
        let Some(item) = self.item_of(symbol) else { return Ty::Unknown };
        let given: Vec<_> = self.arguments(ty, &item).into_iter().collect();
        self.type_of_item(item).with_each(&given)
    }

    /// A type that the declaration of another one writes, for what that one was given.
    fn for_owner(&self, owner: &Ty<'g>, item: &Item<'g>, ty: Ty<'g>) -> Ty<'g> {
        match owner {
            Ty::Applied(_, given) => ty.with_each(&[(item.first_type_parameter(), given.clone())]),
            _ => ty,
        }
    }

    fn produced(&self, each: Ty<'g>, gives: Gives, args: &[Written<'g>]) -> Ty<'g> {
        let many = |ty: Ty<'g>| platform(Self::SEQUENCE, [ty]);
        // What a function that it takes makes of each value.
        let made_by = |at: usize| match args.get(at).map(|arg| self.eval_value(*arg)) {
            Some(Ty::Function(place, id, _)) => self.results(place, id),
            _ => Ty::Unknown,
        };
        let made = || made_by(0);
        match gives {
            Gives::All => many(each),
            Gives::One => each,
            Gives::Truth => platform(Self::TRUTH, []),
            Gives::Count => platform(Self::COUNT, []),
            Gives::Results if args.len() == 1 => many(made()),
            Gives::Inner if args.len() == 1 => many(self.each(&made())),
            Gives::Groups if args.len() == 1 => many(platform(Self::GROUP, [made(), each])),
            Gives::Map if args.len() == 1 => platform(Self::MAP, [made(), each]),
            Gives::Map => platform(Self::MAP, [made(), made_by(1)]),
            _ => Ty::Unknown,
        }
    }

    fn folded(&self, each: Ty<'g>, start: Option<Ty<'g>>) -> Ty<'g> {
        platform(Self::ACTION, [start.unwrap_or_else(|| each.clone()), each])
    }

    fn paired(&self, each: Ty<'g>, other: &Ty<'g>) -> Ty<'g> {
        platform(Self::ACTION, [each, self.each(other)])
    }

    fn mapped(&self, each: Ty<'g>, is_one: bool) -> Ty<'g> {
        if is_one {
            each
        } else {
            platform(Self::ACTION, [each, platform(Self::COUNT, [])])
        }
    }
}
