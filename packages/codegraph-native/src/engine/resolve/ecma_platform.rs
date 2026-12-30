//! Read the usual TypeScript library signatures only when looking for a likely definition. A new overload, a
//! replaced method or a type guard in a callback can change the answer. None of this is proof of a reference.

use super::collections::{platform, Collections, Gives, Kind};
use super::*;
use crate::engine::facts::{numbered_path, List, Part};

impl<'g> Collections<'g> for &Resolver<'g> {
    const SEQUENCE: &'static str = "Iterable";
    const GROUP: &'static str = "Record";
    const MAP: &'static str = "Map";
    const COUNT: &'static str = "number";
    const TRUTH: &'static str = "boolean";
    const PAIR: &'static str = "[tuple]";
    const ACTION: &'static str = "[callback]";
    const OBJECT: &'static str = "Object";

    fn kind<'t>(&self, ty: &'t Ty<'g>) -> Option<(Kind, &'t [Ty<'g>])> {
        let Ty::Applied(of, args) = ty else { return None };
        let Ty::Outside(Origin::Named(name)) = **of else { return None };
        let kind = match args.as_ref() {
            _ if name == Name::new(Self::PAIR) => Kind::Pair,
            _ if name == Name::new(Self::ACTION) => Kind::Action,
            [_, _] if name == Name::new(Self::MAP) => Kind::Map,
            [_, _] if name == Name::new("WeakMap") => Kind::Holder,
            [_] if name == Name::new("Set") => Kind::List,
            _ => return None,
        };
        Some((kind, args))
    }

    fn part(&self, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        if let (Ty::Function(place, id, _), Part::Nth(i)) = (ty, part) {
            let param = place.list(place.signature(*id).params).nth(i as usize);
            return param.map_or(Ty::Unknown, |term| self.eval_value(term));
        }
        if let Some((kind, given)) = self.kind(ty) {
            // An array pattern iterates a set. Every position has the same type.
            let part = if matches!((kind, part), (Kind::List, Part::Nth(_))) { Part::Each } else { part };
            return self.held(kind, given, part).unwrap_or(Ty::Unknown);
        }
        self.element(ty.clone(), part)
    }
}

impl<'g> Resolver<'g> {
    /// Only a global name can have one of these meanings. The other array and promise types already carry a value.
    pub(super) fn library_type(&self, at: Written<'g>, args: &[Ty<'g>]) -> Option<Ty<'g>> {
        let applied = |base| platform(base, args.iter().cloned());
        Some(match (at.type_text()?, args) {
            ("Record", [key, value]) => Ty::Map(Rc::new(key.clone()), Rc::new(value.clone())),
            ("Map" | "ReadonlyMap", [_, _]) => applied("Map"),
            ("WeakMap", [_, _]) => applied("WeakMap"),
            ("Set" | "ReadonlySet", [_]) => applied("Set"),
            ("ArrayIterator" | "MapIterator" | "SetIterator", [value]) => Ty::Sequence(Rc::new(value.clone())),
            _ => return None,
        })
    }

    pub(crate) fn ecma_element(&self, at: Written<'g>, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        if part == Part::Rest {
            // A tuple's remaining positions need not have the types of its first positions.
            let tuple = self.reader.is_trusting && matches!(self.kind(ty), Some((Kind::Pair, _)));
            return if tuple { Ty::Unknown } else { ty.clone() };
        }
        // A loop, a pattern and an index all take a value. Only a suggestion distinguishes positions.
        if !self.reader.is_trusting || self.facts.is_untyped {
            return self.element(ty.clone(), Part::Value);
        }
        if let (Term::Unknown, Part::Nth(_)) = (at.term(), part) {
            if let Some(input) = self.overloaded_input(at, part) {
                return input;
            }
        }
        if let (Term::Name(id), Part::Nth(0)) = (at.term(), part) {
            let name = at.name(id);
            if let (Some(of), Usage::Call(_)) = (name.of, name.usage) {
                if let Some(action) = self.library_method(at.at(of), at.type_text().unwrap_or_default(), true) {
                    return action;
                }
            }
        }
        let ty = ty.clone().value();
        if let (Ty::Map(_, value), Part::Nth(_)) = (&ty, part) {
            return value.as_ref().clone();
        }
        self.part(&ty, part)
    }

    /// Compare the callback parameter itself, not the results of the callbacks or the implementation signature.
    fn overloaded_input(&self, at: Written<'g>, part: Part) -> Option<Ty<'g>> {
        let Term::Element { of, part: slot } = at.hinted() else { return None };
        let callee = at.at(of);
        let Term::Name(id) = callee.term() else { return None };
        let Ty::Function(place, _, Some(path)) = self.eval(callee) else { return None };
        let Usage::Call(count) = callee.name(id).usage else { return None };
        let numbered = |n| self.item_of(Symbol { file: place.file(), stable: numbered_path(path, n) });
        numbered(2)?;
        if numbered(MAX_PARTS as u32 + 1).is_some() {
            return Some(Ty::Unknown);
        }
        let overloads = (1..).map_while(numbered).filter(|item| item.flags.has(Flags::SIGNATURE));
        let inputs = overloads.filter_map(|item| {
            let Some(id) = item.signature else { return Some(Ty::Unknown) };
            if count.is_some_and(|n| !item.place.signature(id).takes(n)) {
                return None;
            }
            let callback = self.part(&Ty::Function(item.place, id, None), slot);
            Some(self.part(&callback, part))
        });
        Some(self.common(inputs).unwrap_or(Ty::Unknown))
    }

    fn library_method(&self, before: Written<'g>, method: &str, callback: bool) -> Option<Ty<'g>> {
        let ty = self.eval(before);
        let (key, value) = match (&ty, self.kind(&ty)) {
            (Ty::Sequence(v), _) => (&Ty::Plain, &**v),
            (Ty::Promised(v), _) if callback && method == "then" => (&Ty::Plain, &**v),
            (_, Some((Kind::Map, [k, v]))) => (k, v),
            (_, Some((Kind::Holder, [k, v]))) if method == "get" => (k, v),
            (_, Some((Kind::List, [v]))) if method != "get" => (v, v),
            _ => return None,
        };
        let each = |ty| Ty::Sequence(Rc::new(ty));
        let action = |other: Option<&Ty<'g>>| platform(<&Self>::ACTION, std::iter::once(value).chain(other).cloned());
        let gives = |how| self.produced(value.clone(), how, &[]);
        Some(match (callback, method) {
            (false, "entries") => each(platform(<&Self>::PAIR, [key.clone(), value.clone()])),
            (false, "keys") => each(key.clone()),
            (false, "values") => each(value.clone()),
            (false, "get") if matches!(ty, Ty::Applied(..)) => value.clone(),
            (true, "then") if matches!(ty, Ty::Promised(_)) => action(None),
            (true, "forEach") => action(Some(key)),
            _ if !matches!(ty, Ty::Sequence(_)) => return None,
            (true, "sort" | "toSorted") => action(Some(value)),
            (true, "map" | "flatMap" | "filter" | "find" | "findLast" | "findIndex" | "findLastIndex" | "some"
                | "every") => action(None),
            (false, "at" | "pop" | "shift" | "find" | "findLast") => gives(Gives::One),
            (false, "slice" | "reverse" | "toReversed" | "filter" | "sort" | "toSorted") => gives(Gives::Array),
            _ => return None,
        })
    }

    pub(crate) fn ecma_call(&self, at: Written<'g>, args: List) -> Option<Ty<'g>> {
        if !self.reader.is_trusting || self.facts.is_untyped {
            return None;
        }
        let Term::Name(id) = at.term() else { return None };
        let name = at.name(id);
        if let Some(of) = name.of {
            let before = at.at(of);
            let method = at.type_text()?;
            if matches!(method, "values" | "entries") && before.type_text() == Some("Object")
                && matches!(before.term(), Term::Name(id) if self.meaning(before, id) == Resolution::External)
            {
                let Ty::Map(_, value) = self.eval(at.list(args).next()?) else { return None };
                let pair = || Rc::new(platform(<&Self>::PAIR, [Ty::Plain, value.as_ref().clone()]));
                return Some(Ty::Sequence(if method == "entries" { pair() } else { value }));
            }
            return self.library_method(before, method, false);
        }
        // A single argument supplies the type directly or through its elements, without solving constraints.
        if name.usage != Usage::Call(Some(1)) {
            return None;
        }
        let item = self.item_behind(self.meaning(at, id))?;
        if item.type_parameters() != 1 {
            return None;
        }
        let signature = item.place.signature(item.signature?);
        let arg = at.list(args).next()?;
        let simple = match arg.term() {
            Term::Name(id) => arg.name(id).of.is_none(),
            Term::Construct(..) | Term::Sequence(_) => true,
            _ => false,
        };
        if !simple || signature.max_args != Some(1) {
            return None;
        }
        let result = item.place.list(signature.results).next()?;
        let input = item.place.list(signature.params).next()?;
        // In an imported signature the type parameter is local to the other file. Compare its bindings there.
        let element = if !item.place.is_own() {
            let Term::Name(id) = result.term() else { return None };
            let parameter = result.declared(id).filter(|d| d.flags.has(Flags::TYPE_PARAMETER))?;
            let sequence = if let Term::Sequence(of) = input.term() { Some(input.at(of)) } else { None };
            let given = sequence.unwrap_or(input);
            let Term::Name(id) = given.term() else { return None };
            std::ptr::eq(parameter, given.declared(id)?).then_some(sequence.is_some())?
        } else {
            let result = self.eval_value(result);
            if !matches!(result, Ty::Parameter { .. }) { return None }
            match self.eval_value(input) {
                Ty::Sequence(of) => of.is_same(&result).then_some(true)?,
                given => given.is_same(&result).then_some(false)?,
            }
        };
        if !element { return Some(self.eval(arg)) }
        let Ty::Sequence(value) = self.eval(arg) else { return None };
        Some(value.as_ref().clone())
    }
}
