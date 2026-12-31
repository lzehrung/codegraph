//! Written collection elements, function parameters and the results of calls.
use crate::engine::facts::flags::jvm as marks;
use super::super::jvm_platform::among;
use super::*;
use crate::engine::facts::{List, Part};
use crate::engine::resolve::collections::{platform, Collections, Gives, Kind};
use crate::engine::resolve::overloads::Overloads;

fn kind(name: Name) -> Option<Kind> {
    super::super::jvm_platform::kotlin_kind(name).or_else(|| primitive_element(name).map(|_| Kind::Value))
}
pub(super) fn known(name: Name) -> bool {
    kind(name).is_some()
}
pub(super) fn imported(path: &str, name: Name) -> bool {
    path.rsplit_once('.').is_some_and(|(prefix, _)| {
        prefix == "kotlin" && known(name) || super::super::jvm_platform::platform_type(prefix, name)
    })
}
fn primitive_element(name: Name) -> Option<&'static str> {
    [("ByteArray", "Byte"), ("IntArray", "Int")]
        .into_iter()
        .find_map(|(array, element)| (name == Name::new(array)).then_some(element))
}

/// These members are not extension points. In a receiver scope they also
/// hide same-named values from an enclosing class or the package.
pub(super) fn owns(of: &Ty, name: Name, usage: Usage) -> bool {
    if matches!(of, Ty::Function(..)) {
        return matches!(usage, Usage::Call(_)) && name == Name::new("invoke");
    }
    let Ty::Outside(Origin::Named(owner)) = of.clone().unapplied() else {
        return false;
    };
    if owner == Name::new("io.ktor.server.routing.RoutingContext") {
        return usage == Usage::Read && among(name, "call application environment log");
    }
    if owner == Name::new("io.kotest.core.spec.style.scopes") {
        return matches!(usage, Usage::Call(_)) && among(name, "it test describe context");
    }
    if matches!(usage, Usage::Call(_)) {
        if owner == Name::new("StringBuilder") {
            return among(name, "append appendLine clear delete deleteCharAt insert replace reverse setLength");
        }
        let is_mutable = among(owner, "ArrayList HashMap LinkedHashMap MutableList MutableMap MutableSet");
        return match kind(owner) {
            Some(Kind::List | Kind::Lists) => {
                among(name, "contains containsAll get indexOf isEmpty iterator lastIndexOf")
                    || is_mutable && among(name, "add addAll clear remove removeAll removeAt retainAll set")
            }
            Some(Kind::Map) => {
                among(name, "containsKey containsValue get isEmpty")
                    || is_mutable && among(name, "clear put putAll remove")
            }
            _ => false,
        };
    }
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
        if usage == Usage::Type && (known(name) || super::super::jvm_platform::platform_type("java.lang", name)) {
            Resolution::External
        } else {
            MISSING
        }
    }
    pub(crate) fn kotlin_element(&self, at: Written<'g>, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let found = self.kt_element(at, ty, part);
        let (Ty::Unknown, Part::Key, Term::Element { of, part: Part::Nth(_) }) = (&found, part, at.term()) else {
            return found;
        };
        // The receiver in a lambda for a function of ours is in doubt, and the one for a library is just not known.
        let of = if let Term::Applied { base, .. } = at.at(of).term() { base } else { of };
        let is_ours = if let Term::Name(id) = at.at(of).term() { self.meaning(at, id).is_found() } else { false };
        if is_ours { found } else { Ty::Outside(Origin::Unread) }
    }
    fn kt_element(&self, at: Written<'g>, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let dispatch = Dispatch(self, Usage::Read, at.file());
        let input = |wanted: &Ty<'g>| {
            let Ty::Function(place, sig, _) = wanted.clone().unapplied() else { return Ty::Unknown };
            let sig = place.signature(sig);
            let value = match part {
                Part::Key => sig.receiver.map_or(Ty::Plain, |ty| self.eval_value(place.at(ty))),
                Part::Nth(i) => place.list(sig.params).nth(i as usize).map_or(Ty::Unknown, |ty| self.eval_value(ty)),
                _ => Ty::Unknown,
            };
            if let Ty::Applied(_, given) = wanted { value.with(given) } else { value }
        };
        // A callback has either a written type or a callee and its argument position.
        let Term::Element { of, part: Part::Nth(slot) } = at.term() else {
            if matches!(at.term(), Term::Function(_)) {
                return input(ty);
            }
            if part == Part::Key {
                return match dispatch.kind(ty) {
                    Some((Kind::Holder, [value])) => value.clone(),
                    _ => Ty::Unknown,
                };
            }
            if let Part::Nth(n) = part {
                if let Some((Kind::Pair, _)) = dispatch.kind(ty) {
                    return dispatch.part(ty, part);
                }
                let Some((_, Some(symbol))) = ty.clone().unapplied().thing() else { return Ty::Unknown };
                let data = |it: &crate::engine::tables::Item| it.kind == DeclKind::Class && marks::generated(it.flags);
                let Some(item) = self.item_of(symbol).filter(data) else { return Ty::Unknown };
                let Some(sig) = item.signature else { return Ty::Unknown };
                let slot = item.place.list(item.place.signature(sig).params).nth(n as usize);
                return slot.map_or(Ty::Unknown, |p| dispatch.for_owner(ty, &item, self.eval_value(p)));
            }
            if let Ty::Sequence(inner) = ty {
                return inner.as_ref().clone();
            }
            return dispatch.part(ty, part);
        };
        let of = if let Term::Applied { base, .. } = at.at(of).term() { base } else { of };
        let Term::Name(id) = at.at(of).term() else {
            return Ty::Unknown;
        };
        let name = at.name(id);
        let found = self.meaning(at, id);
        // One of the overloads runs. If all that take a function here give it one receiver, that is known.
        let (targets, _) = self.parted(std::iter::once(found));
        if part == Part::Key && at.is_own() && targets.len() > 1 {
            let wanted = targets.iter().filter_map(|target| self.item_behind((*target).into()));
            let wanted = wanted.map(|item| dispatch.asked(id, &item, slot as usize).unapplied());
            let receiver = |ty| if let Ty::Function(place, sig, _) = ty { Some((place, sig)) } else { None };
            let receivers = wanted.filter_map(receiver).map(|(place, sig)| {
                let receiver = place.signature(sig).receiver;
                receiver.map_or(Ty::Plain, |ty| self.eval_value(place.at(ty)))
            });
            return self.common(receivers).unwrap_or(Ty::Unknown);
        }
        if let Some(item) = self.item_behind(found) {
            if !at.is_own() {
                return Ty::Unknown;
            }
            // The keyword of a secondary constructor carries its own parameter list. Never take
            // a receiver from the primary constructor when the call has a different arity.
            let mut actual = item;
            if item.kind == DeclKind::Class {
                let Some(call) = dispatch.call(id) else { return Ty::Unknown };
                let arity = call.args.len() as u16;
                let takes = |item: &crate::engine::tables::Item| item.signature.is_some_and(|s| item.place.signature(s).takes(arity));
                let Some(key) = self.class_key(item.symbol.file, item.path) else { return Ty::Unknown };
                let name = Name::new(crate::engine::facts::jvm::CONSTRUCTOR);
                let others = self.reader.members(key, Meaning::VALUE, name);
                let mut constructors = others.found.iter().filter_map(|other| self.item_of(other.symbol)).filter(takes);
                if let Some(other) = constructors.next() {
                    if takes(&item) || constructors.next().is_some() {
                        return Ty::Unknown;
                    }
                    actual = other;
                }
            }
            let wanted = dispatch.asked(id, &actual, slot as usize);
            if let Part::Nth(index) = part {
                if let Some(inputs) = crate::engine::resolve::jvm_members::Java(self, Usage::Read).inputs(&wanted) {
                    return inputs.into_iter().nth(index as usize).unwrap_or(Ty::Unknown);
                }
            }
            return input(&wanted);
        }
        let key = part == Part::Key;
        let receiver = || name.of.map_or(Ty::Unknown, |of| self.eval_value(at.at(of)));
        let is = |words| among(name.name, words);
        if key && name.of.is_none() && is("run") {
            return Ty::Plain;
        }
        let built = [
            ("StringBuilder", "buildString"),
            ("MutableList", "buildList"),
            ("MutableSet", "buildSet"),
            ("MutableMap", "buildMap"),
        ];
        if let Some((builder, _)) = built.iter().find(|(_, words)| key && name.of.is_none() && is(words)) {
            return platform(builder, []);
        }
        if key && is("sequence iterator") {
            return Ty::Unknown;
        }
        if key && is("apply run") {
            if at.is_own() && name.of.is_none() && !matches!(name.bound, crate::engine::facts::Bound::Import(_)) {
                for (_, opening) in self.facts.openings(id).take_while(|(kind, _)| *kind != ScopeKind::Namespace) {
                    if let Opening::MembersOf(term) = opening {
                        let ty = self.eval_value(at.at(term));
                        if !matches!(ty, Ty::Plain) { return ty; }
                    }
                }
            }
            return receiver();
        }
        if key && is("with") && slot == 1 && at.is_own() {
            return dispatch.argument(id, 0).unwrap_or(Ty::Unknown);
        }
        if is("use let also takeUnless takeIf") {
            return if key {
                Ty::Plain
            } else if part == Part::Nth(0) {
                receiver()
            } else {
                Ty::Unknown
            };
        }
        if is("forEach map mapNotNull flatMap filter filterNot find first any all none onEach sortedBy groupBy associateBy firstOrNull forEachIndexed mapIndexed") {
            if key {
                return Ty::Plain;
            }
            if part == Part::Nth(0) && is("forEachIndexed mapIndexed") {
                return platform("Int", []);
            }
            // Only a literal factory in the receiver position still has known contents.
            if let Some(Term::Call { callee, args }) = name.of.map(|of| at.at(of).term()) {
                if let Term::Name(fun) = at.at(callee).term() {
                    let factory = at.name(fun);
                    let literal = factory.of.is_none() && factory.name == Name::new("listOf");
                    if literal && self.meaning(at, fun).is_missing() {
                        return self.common(at.list(args).map(|arg| self.eval_value(arg))).unwrap_or(Ty::Unknown);
                    }
                }
            }
            return dispatch.each(&receiver());
        }
        // `Runnable { ... }` and `Thread { ... }` are Java, where a function has no receiver.
        if key && name.of.is_none() && super::super::jvm_platform::platform_type("java.lang", name.name) {
            return Ty::Plain;
        }
        if key && is("require check requireNotNull checkNotNull synchronized lazy runCatching withLock repeat") {
            return Ty::Plain;
        }
        if key && !matches!(found, Resolution::Ambiguous(_) | Resolution::Several(_) | Resolution::OneOf(_)) {
            // A handler belongs to a library only with evidence from its imports.
            if is("get post put delete patch options head handle route describe context it test") {
                for import in self.reader.imports(at.file()) {
                    let package = match import.kind {
                        ImportKind::Star => import.from.as_ref(),
                        ImportKind::Named(_) if import.local == Some(name.name) => {
                            import.from.rsplit_once('.').map_or("", |(prefix, _)| prefix)
                        }
                        _ => continue,
                    };
                    if matches!(package, "io.ktor.server.routing" | "io.ktor.routing") {
                        return platform("io.ktor.server.routing.RoutingContext", []);
                    }
                    if package.starts_with("io.kotest.") {
                        return platform("io.kotest.core.spec.style.scopes", []);
                    }
                }
            }
            return Ty::Outside(Origin::Unread);
        }
        Ty::Unknown
    }
    pub(super) fn data_class(&self, ty: &Ty<'g>) -> Option<ThingKey> {
        let (key, symbol) = ty.clone().unapplied().thing()?;
        marks::generated(self.item_of(symbol?)?.flags).then_some(key)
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
        let is = |words| among(name.name, words);
        let receiver = || name.of.map(|of| self.eval_value(at.at(of)));
        if is("copy") && found.is_missing() {
            return receiver().filter(|ty| self.data_class(ty).is_some());
        }
        if is("values valueOf") && found == Resolution::External {
            let ty = receiver()?;
            if matches!(ty, Ty::Named { kind: DeclKind::Enum, .. }) {
                return Some(if is("values") { platform("Array", [ty]) } else { ty });
            }
        }
        if is("lazy") && name.of.is_none() {
            if let crate::engine::facts::Bound::Import(import) = name.bound {
                if at.import(import).0 != "kotlin.lazy" {
                    return None;
                }
            }
            let Ty::Function(place, sig, _) = self.eval_value(at.list(args).last()?) else { return None };
            return Some(platform("Lazy", [self.results(place, sig)]));
        }
        if is("let run with use synchronized withLock") {
            let block = at.list(args).last()?;
            if let Ty::Function(place, sig, _) = self.eval_value(block) {
                return Some(self.results(place, sig));
            }
        }
        if is("apply also takeIf takeUnless") {
            return receiver();
        }
        if is("requireNotNull checkNotNull") {
            return Some(self.eval_value(at.list(args).next()?).dereferenced());
        }
        let conversions = "toLong toInt toShort toByte toChar toDouble toFloat toString";
        if let Some(method) = conversions.split_ascii_whitespace().find(|word| name.name == Name::new(word)) {
            return Some(platform(&method[2..], []));
        }
        let factories = [
            ("List", "emptyList listOf listOfNotNull"),
            ("MutableList", "arrayListOf mutableListOf"),
            ("Set", "emptySet setOf"),
            ("MutableSet", "hashSetOf linkedSetOf mutableSetOf"),
            ("Map", "emptyMap mapOf"),
            ("MutableMap", "hashMapOf linkedMapOf mutableMapOf"),
        ];
        if let Some((made, _)) = factories.iter().find(|(_, words)| name.of.is_none() && is(words)) {
            // Only a written type says what such a collection holds.
            let given = if let Term::Applied { args, .. } = head.term() { args } else { List::default() };
            return Some(platform(made, at.list(given).map(|ty| self.eval_value(ty))));
        }
        let ty = receiver()?;
        if dispatch.kind(&ty).is_none() {
            return None;
        }
        let gives = if is("first last get elementAt firstOrNull lastOrNull single singleOrNull find") {
            Gives::One
        } else if is("toList asSequence filter filterNot sorted sortedBy take drop reversed") {
            Gives::All
        } else if is("map mapNotNull") {
            Gives::Results
        } else if is("flatMap") {
            Gives::Inner
        } else if is("associateBy") {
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
    among(name, "minOf maxOf and or xor plus minus times div rem compareTo")
}
