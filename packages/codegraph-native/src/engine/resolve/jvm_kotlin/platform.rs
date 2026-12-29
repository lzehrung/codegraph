//! Written collection elements, function parameters and the results of calls.
use super::*;
use crate::engine::facts::{List, Part};
use crate::engine::resolve::collections::{platform, Collections, Gives, Kind};
use crate::engine::resolve::overloads::Overloads;

fn one(name: Name, words: &[&str]) -> bool {
    words.iter().any(|word| name == Name::new(word))
}
fn kind(name: Name) -> Option<Kind> {
    Some(if one(name, &["List", "Array", "MutableList", "Set", "MutableSet", "ArrayList", "Sequence"]) {
        Kind::List
    } else if one(name, &["Iterable", "Collection", "MutableCollection"]) {
        Kind::Lists
    } else if one(name, &["Map", "MutableMap", "HashMap", "LinkedHashMap"]) {
        Kind::Map
    } else if one(name, &["Pair", "Triple"]) {
        Kind::Pair
    } else if one(name, &["String", "CharSequence"]) {
        Kind::Text
    } else if one(name, &["Int", "Long", "Byte", "Double", "Short", "Float", "UInt", "ULong"]) {
        Kind::Number
    } else if primitive_element(name).is_some()
        || one(name, &["Boolean", "Char", "Unit", "Throwable", "Exception", "Comparable", "Cloneable"])
    {
        Kind::Value
    } else if name == Name::new("Any") {
        Kind::Any
    } else {
        return None;
    })
}
pub(super) fn known(name: Name) -> bool {
    kind(name).is_some()
}
pub(super) fn imported(path: &str, name: Name) -> bool {
    path.rsplit_once('.').is_some_and(|(prefix, _)| {
        super::super::jvm_platform::platform_type(prefix, name)
            || prefix == "java.nio.channels"
                && one(name, &["ByteChannel", "ReadableByteChannel", "WritableByteChannel", "Channel"])
    })
}
fn primitive_element(name: Name) -> Option<&'static str> {
    [
        ("ByteArray", "Byte"),
        ("IntArray", "Int"),
        ("LongArray", "Long"),
        ("ShortArray", "Short"),
        ("BooleanArray", "Boolean"),
        ("CharArray", "Char"),
        ("DoubleArray", "Double"),
        ("FloatArray", "Float"),
    ]
    .into_iter()
    .find_map(|(array, element)| (name == Name::new(array)).then_some(element))
}

/// These members are not extension points. In a receiver scope they also
/// hide same-named values from an enclosing class or the package.
pub(super) fn owns(of: &Ty, name: Name) -> bool {
    let Ty::Outside(Origin::Named(owner)) = of.clone().unapplied() else {
        return false;
    };
    name == Name::new("size")
        && (matches!(kind(owner), Some(Kind::List | Kind::Lists | Kind::Map)) || primitive_element(owner).is_some())
        || name == Name::new("length") && matches!(kind(owner), Some(Kind::Text))
}

impl<'g> Collections<'g> for Dispatch<'_, 'g> {
    const SEQUENCE: &'static str = "List";
    const COUNT: &'static str = "Int";
    const GROUP: &'static str = "Entry";
    const MAP: &'static str = "Map";
    const TRUTH: &'static str = "Boolean";
    const PAIR: &'static str = "Pair";
    const ACTION: &'static str = "Function";
    const OBJECT: &'static str = "Any";
    fn kind<'t>(&self, ty: &'t Ty<'g>) -> Option<(Kind, &'t [Ty<'g>])> {
        let (base, args) =
            if let Ty::Applied(base, args) = ty { (base.as_ref(), args.as_ref()) } else { (ty, &[][..]) };
        let Ty::Outside(Origin::Named(name)) = base else { return None };
        Some((kind(*name)?, args))
    }
    fn part(&self, of: &Ty<'g>, part: Part) -> Ty<'g> {
        if let Ty::Outside(Origin::Named(name)) = of {
            if let Some(element) = primitive_element(*name) {
                return platform(element, []);
            }
        }
        match self.kind(of) {
            Some((Kind::Text, _)) => platform("Char", []),
            Some((kind, given)) => self.held(kind, given, part).unwrap_or(Ty::Unknown),
            _ => self.part_above(of, part),
        }
    }
}

impl<'g> Resolver<'g> {
    pub(crate) fn kotlin_free(&self, name: Name, usage: Usage) -> Resolution {
        if usage == Usage::Type && known(name) {
            Resolution::External
        } else {
            MISSING
        }
    }
    pub(crate) fn kotlin_element(&self, at: Written<'g>, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let dispatch = Dispatch(self, Usage::Read, at.file());
        // A callback carries the name of the callee and its position in the call.
        // Its receiver and its positional parameters are separate questions.
        let Term::Element { of, part: Part::Nth(slot) } = at.term() else {
            if matches!(part, Part::Nth(_)) && !matches!(dispatch.kind(ty), Some((Kind::Pair, _))) {
                return Ty::Unknown;
            }
            if let Ty::Sequence(inner) = ty {
                return inner.as_ref().clone();
            }
            return dispatch.part(ty, part);
        };
        let Term::Name(id) = at.at(of).term() else {
            return Ty::Unknown;
        };
        let name = at.name(id);
        let found = self.meaning(at, id);
        if let Some(item) = self.item_behind(found) {
            if !at.is_own() {
                return Ty::Unknown;
            }
            let wanted = dispatch.asked(id, &item, slot as usize);
            if let Part::Nth(index) = part {
                if let Some(inputs) = crate::engine::resolve::jvm_members::Java(self, Usage::Read).inputs(&wanted) {
                    return inputs.into_iter().nth(index as usize).unwrap_or(Ty::Unknown);
                }
            }
            let Ty::Function(place, sig, _) = wanted.clone().unapplied() else { return Ty::Unknown };
            let sig = place.signature(sig);
            let value = match part {
                Part::Key => sig.receiver.map_or(Ty::Plain, |ty| self.eval_value(place.at(ty))),
                Part::Nth(i) => place.list(sig.params).nth(i as usize).map_or(Ty::Unknown, |ty| self.eval_value(ty)),
                _ => Ty::Unknown,
            };
            return if let Ty::Applied(_, given) = wanted { value.with(&given) } else { value };
        }
        let key = part == Part::Key;
        let receiver = || name.of.map_or(Ty::Unknown, |of| self.eval_value(at.at(of)));
        let is = |words: &[&str]| one(name.name, words);
        if key && is(&["apply", "run"]) {
            return receiver();
        }
        if key && is(&["with"]) && slot == 1 && at.is_own() {
            return dispatch.argument(id, 0).unwrap_or(Ty::Unknown);
        }
        if is(&["use", "let", "also", "takeUnless", "takeIf"]) {
            return if key {
                Ty::Plain
            } else if part == Part::Nth(0) {
                receiver()
            } else {
                Ty::Unknown
            };
        }
        if is(&[
            "forEach",
            "map",
            "mapNotNull",
            "flatMap",
            "filter",
            "filterNot",
            "find",
            "first",
            "any",
            "all",
            "none",
            "onEach",
            "sortedBy",
            "groupBy",
            "associateBy",
            "firstOrNull",
            "forEachIndexed",
            "mapIndexed",
        ]) {
            if key {
                return Ty::Plain;
            }
            if part == Part::Nth(0) && is(&["forEachIndexed", "mapIndexed"]) {
                return platform("Int", []);
            }
            return dispatch.each(&receiver());
        }
        if key
            && is(&[
                "require",
                "check",
                "requireNotNull",
                "checkNotNull",
                "synchronized",
                "lazy",
                "runCatching",
                "withLock",
                "repeat",
            ])
        {
            return Ty::Plain;
        }
        Ty::Unknown
    }
    pub(super) fn data_class(&self, ty: &Ty<'g>) -> Option<ThingKey> {
        let (key, symbol) = ty.clone().unapplied().thing()?;
        self.item_of(symbol?)?.flags.has(Flags::GENERATED).then_some(key)
    }
    pub(crate) fn kotlin_called(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let head = at.at(callee);
        let base = if let Term::Applied { base, .. } = head.term() { at.at(base) } else { head };
        let Term::Name(id) = base.term() else {
            return None;
        };
        let name = base.name(id);
        let found = self.meaning(base, id);
        let dispatch = Dispatch(self, Usage::Call(Some(args.range().len() as u16)), at.file());
        if let Some(item) = self.item_behind(found) {
            if item.kind == DeclKind::Function && at.is_own() {
                return Some(dispatch.result(id, &item));
            }
            if item.kind == DeclKind::Variable {
                let ty = self.type_of(found).value();
                if ty.thing().is_some() {
                    let invoke = dispatch.members(&ty, Name::new("invoke"));
                    let called = self.item_behind(invoke)?;
                    return Some(self.results(called.place, called.signature?));
                }
            }
            return None;
        }
        if matches!(found, Resolution::Several(_) | Resolution::OneOf(_) | Resolution::Ambiguous(_)) {
            return Some(Ty::Unknown);
        }
        let is = |words: &[&str]| one(name.name, words);
        let receiver = || name.of.map(|of| self.eval_value(at.at(of)));
        if is(&["copy"]) && found.is_missing() {
            return receiver().filter(|ty| self.data_class(ty).is_some());
        }
        if is(&["let", "run", "with", "use", "synchronized", "withLock"]) {
            let block = at.list(args).last()?;
            if let Ty::Function(place, sig, _) = self.eval_value(block) {
                return Some(self.results(place, sig));
            }
        }
        if is(&["apply", "also", "takeIf", "takeUnless"]) {
            return receiver();
        }
        if is(&["requireNotNull", "checkNotNull"]) {
            return Some(self.eval_value(at.list(args).next()?).dereferenced());
        }
        if is(&["toLong", "toInt", "toShort", "toByte", "toChar", "toDouble", "toFloat", "toString"]) {
            return ["Long", "Int", "Short", "Byte", "Char", "Double", "Float", "String"]
                .into_iter()
                .find(|ty| name.name == Name::new(&format!("to{ty}")))
                .map(|ty| platform(ty, []));
        }
        let ty = receiver()?;
        if dispatch.kind(&ty).is_none() {
            return None;
        }
        let gives = if is(&[
            "first",
            "last",
            "get",
            "elementAt",
            "firstOrNull",
            "lastOrNull",
            "single",
            "singleOrNull",
            "find",
        ]) {
            Gives::One
        } else if is(&["toList", "asSequence", "filter", "filterNot", "sorted", "sortedBy", "take", "drop", "reversed"])
        {
            Gives::All
        } else if is(&["map", "mapNotNull"]) {
            Gives::Results
        } else if is(&["flatMap"]) {
            Gives::Inner
        } else if is(&["associateBy"]) {
            Gives::Map
        } else {
            return None;
        };
        let args: Vec<_> = at.list(args).collect();
        Some(dispatch.produced(dispatch.each(&ty), gives, &args))
    }
}

/// A single declaration in the project can still lose to a standard overload.
pub(super) fn competes(name: Name) -> bool {
    one(name, &["minOf", "maxOf", "and", "or", "xor", "plus", "minus", "times", "div", "rem", "compareTo"])
}
