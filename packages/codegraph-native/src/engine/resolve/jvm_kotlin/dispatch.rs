//! A call first asks the members of the receiver. Only if none can run does
//! it ask for an extension, from the innermost available scope outwards.
use crate::engine::facts::flags::jvm as marks;
use super::super::jvm_platform::{among, known_base, required};
use super::*;
use crate::engine::facts::{Import, Marks, SignatureId};
use crate::engine::resolve::collections::{Collections, Kind};
use crate::engine::resolve::inheritance::{Hits, Inheritance};
use crate::engine::resolve::overloads::{Call, Choice, Fit, Overloads};
use crate::engine::tables::{Candidates, FoundBase, Item};

pub(super) struct Dispatch<'a, 'g>(pub &'a Resolver<'g>, pub Usage, pub FileId);
impl<'g> std::ops::Deref for Dispatch<'_, 'g> {
    type Target = Resolver<'g>;
    fn deref(&self) -> &Self::Target {
        self.0
    }
}

impl<'g> Inheritance<'g> for Dispatch<'_, 'g> {
    fn declared(&self, key: ThingKey, name: Name, meaning: Meaning) -> Candidates {
        let mut hits = self.reader.members(key, meaning, name);
        let call = matches!(self.1, Usage::Call(_));
        hits.found.retain(|hit| !hit.flags.has(Flags::EXTENSION) && (call || hit.kind != DeclKind::Function));
        self.kt_visible(&mut hits, self.1, self.2);
        if hits.found.is_empty() && !hits.is_open && matches!(self.1, Usage::Read | Usage::Write) {
            let mut bean = self.reader.projected(key, name, Usage::Read);
            self.kt_visible(&mut bean, self.1, self.2);
            return bean;
        }
        hits
    }
    fn inherit(&self, key: ThingKey, hits: &mut Hits, types: &mut Vec<ThingKey>) {
        let mut next = Vec::new();
        let mut bases = self.bases(key);
        // A platform and its contract share a key, not a list of bases.
        let rank = |base: &crate::engine::tables::FoundBase| {
            let file = base.written.file();
            let holder = Symbol { file, stable: FileFacts::first_stable(base.of) };
            let Some(item) = self.item_of(holder).filter(|item| item.flags.has(Flags::CONDITIONAL)) else { return Some(0) };
            distance(self.reader.path_of(self.2), self.reader.path_of(file), item.flags.has(Flags::SIGNATURE))
        };
        if bases.len() == 1 {
            bases.retain(|base| rank(base).is_some());
        } else if !bases.is_empty() {
            let nearest = bases.iter().filter_map(rank).min();
            bases.retain(|base| nearest.is_some() && rank(base) == nearest);
        }
        for base in bases {
            let value = self.eval_value(base.written).unapplied();
            hits.is_lost |= matches!(value, Ty::Unknown) && self.is_lost(base.written);
            if let Some((key, _)) = value.thing() {
                next.push(key)
            } else {
                hits.is_open |= !self.reader.is_trusting;
            }
        }
        hits.include(types, &next);
    }
    fn takes(&self, value: &Ty<'g>, wanted: &Ty<'g>, receiver: bool) -> Fit {
        if matches!(wanted, Ty::Parameter { constraint, .. } if matches!(**constraint, Ty::Unknown)) {
            return Fit::Yes;
        }
        if matches!(value, Ty::Unknown | Ty::Plain) || matches!(wanted, Ty::Unknown) {
            return Fit::Unknown;
        }
        // Two separately written callback types have different signature IDs.
        // Compare the receiver, inputs and result that define the override slot.
        let (v, w) = (value.clone().unapplied(), wanted.clone().unapplied());
        if let (Ty::Function(a, left, _), Ty::Function(b, right, _)) = (&v, &w) {
            let (one, two) = (a.signature(*left), b.signature(*right));
            if one.receiver.is_some() != two.receiver.is_some() || one.params.range().len() != two.params.range().len()
                || one.results.range().len() != two.results.range().len()
            {
                return Fit::No;
            }
            let first = one.receiver.map(|ty| a.at(ty)).into_iter().chain(a.list(one.params)).chain(a.list(one.results));
            let second = two.receiver.map(|ty| b.at(ty)).into_iter().chain(b.list(two.params)).chain(b.list(two.results));
            let component = |part, ty: &Ty<'g>| {
                let inner = self.eval_value(part);
                if let Ty::Applied(_, given) = ty { inner.with(given) } else { inner }
            };
            let same = first.zip(second).all(|(x, y)| component(x, value).is_same(&component(y, wanted)));
            return if same { Fit::Same } else { Fit::Unknown };
        }
        if value.is_same(wanted) {
            return Fit::Same;
        }
        if let (Ty::Outside(Origin::Named(a)), Ty::Outside(Origin::Named(b))) = (value, wanted) {
            use super::super::jvm_platform::kotlin_primitive;
            if kotlin_primitive(*a) == Some(*b) || kotlin_primitive(*b) == Some(*a) {
                return Fit::Same;
            }
        }
        if let (Ty::Applied(base, args), Ty::Applied(other, params)) = (value, wanted) {
            if base.is_same(other) {
                if args.len() != params.len() {
                    return Fit::Unknown;
                }
                // An invariant type argument cannot be erased when deciding
                // whether an imported extension hides one from this package.
                return args
                    .iter()
                    .zip(params.iter())
                    .map(|(a, p)| self.takes(a, p, true))
                    .min()
                    .unwrap_or(Fit::Unknown);
            }
        }
        if let Ty::Pointer(inner) = wanted {
            return self.takes(&value.clone().dereferenced(), inner, receiver).min(Fit::Yes);
        }
        if let Ty::Pointer(inner) = value {
            return self.takes(inner, wanted, receiver).min(Fit::Yes);
        }
        if let Ty::Parameter { constraint, .. } = wanted {
            return self.takes(value, constraint, true).min(Fit::Yes);
        }
        if matches!(w,Ty::Outside(Origin::Named(n)) if n==Name::new("Any")) {
            return Fit::Yes;
        }
        if let (Ty::Outside(Origin::Named(a)), Ty::Outside(Origin::Named(b))) = (&v, &w) {
            if a == b {
                return Fit::Yes;
            }
            if self.is_list(value) && self.is_list(wanted) {
                return Fit::Yes;
            }
            return if platform::known(*a) && platform::known(*b) { Fit::No } else { Fit::Unknown };
        }
        if let Some((key, _)) = v.thing() {
            if w.thing().is_some_and(|(other, _)| key == other) {
                return Fit::Same;
            }
            let above = self.above(value);
            return self.bounded(Fit::Unknown, || {
                above.iter().map(|ty| self.takes(ty, wanted, receiver)).max().unwrap_or(Fit::No).min(Fit::Yes)
            });
        }
        if matches!(v,Ty::Outside(Origin::Named(name)) if platform::known(name)) && w.thing().is_some() {
            return Fit::No;
        }
        Fit::Unknown
    }
}
impl<'g> Overloads<'g> for Dispatch<'_, 'g> {
    fn call(&self, id: UseId) -> Option<Call<'g>> {
        super::super::jvm_members::Java(self.0, self.1).call(id)
    }
    /// A whole number in the text also is a `Long`, and a `Short` or a `Byte` if it is small enough. A variable that holds
    /// one is not.
    fn takes_argument(&self, arg: &Written<'g>, value: &Ty<'g>, wanted: &Ty<'g>) -> Fit {
        let (mut of, mut casts) = (*arg, 0);
        while let Term::Cast(inner) = of.term() {
            of = of.at(inner);
            casts += 1;
        }
        let is_number = matches!(of.term(), Term::BuiltIn(_))
            && matches!(value, Ty::Outside(Origin::Named(name)) if *name == Name::new("Int"));
        // The facts say with the number of casts how small it is.
        let can_be = match casts {
            _ if !is_number => "",
            0 | 1 => "Long",
            2 => "Long Short",
            _ => "Long Short Byte",
        };
        match wanted.clone().dereferenced() {
            Ty::Outside(Origin::Named(name)) if among(name, can_be) => Fit::Yes,
            _ => self.takes(value, wanted, false),
        }
    }
    fn takes_function(&self, literal: SignatureId, wanted: &Ty<'g>) -> Fit {
        let Ty::Function(place, sig, _) = wanted else {
            // Only an interface with one function takes a lambda as well.
            let wanted = wanted.clone().dereferenced().unapplied();
            let is_value = match &wanted {
                Ty::Outside(Origin::Named(name)) => platform::known(*name) && *name != Name::new("Any"),
                Ty::Named { kind, .. } => matches!(kind, DeclKind::Class | DeclKind::Enum),
                _ => false,
            };
            return if is_value { Fit::No } else { Fit::Unknown };
        };
        let count = self.facts.signatures[literal].params.range().len();
        let required = place.signature(*sig).params.range().len();
        if count == required || count == 0 && required == 1 {
            Fit::Yes
        } else {
            Fit::No
        }
    }
    fn function_type<'t>(&self, _: &'t Ty<'g>) -> Option<(&'t Ty<'g>, &'t [Ty<'g>])> {
        None
    }
    fn prefer(&self, call: &Call<'g>, left: &mut Vec<&Choice<'g>>) {
        if left.iter().any(|one| one.fit == Fit::Same) {
            left.retain(|one| one.fit == Fit::Same);
        }
        let cost = |one: &&Choice| {
            (
                one.params.iter().any(|(tag, _)| tag.marks.has(Marks::MANY)),
                one.params.len().saturating_sub(call.args.len()),
            )
        };
        if let Some(best) = left.iter().filter(|one| one.fit >= Fit::Yes).map(cost).min() {
            left.retain(|one| one.fit < Fit::Yes || cost(one) == best);
        }
    }
}

impl<'g> Dispatch<'_, 'g> {
    /// A missing member of an implicit receiver lets the search continue outwards.
    /// A library base could supply it, so keep that alternative on the outer answer.
    pub(super) fn in_scope(&self, of: &Ty<'g>, id: UseId) -> Resolution {
        let name = self.name_of(id);
        match of {
            Ty::Inline(_, Some(_)) | Ty::Named { .. } | Ty::Applied(..) => self.lookup(of, name, Some(id)),
            _ => self.kotlin_member(of, name, self.1, self.2),
        }
    }
    pub(super) fn members(&self, of: &Ty<'g>, name: Name) -> Resolution {
        self.lookup(of, name, None)
    }
    /// The body of a class also sees the companions of the classes above it.
    pub(super) fn above_companions(&self, of: &Ty<'g>, name: Name) -> Said {
        let has_companion = |ty: &Ty<'g>| {
            let item = ty.clone().unapplied().thing().and_then(|(_, symbol)| self.item_of(symbol?));
            item.is_some_and(|item| item.flags.has(Flags::STATIC))
        };
        let above = self.further_above(of).into_iter().filter(has_companion);
        let mut found = above.map(|ty| self.members(&ty.type_name(), name));
        found.find(|found| !matches!(*found, MISSING | OPEN | HIDDEN)).map_or(Said::No, Said::Here)
    }
    /// Avoid treating the instance members of a class as static members.
    fn lookup(&self, of: &Ty<'g>, name: Name, implicit: Option<UseId>) -> Resolution {
        let mut missing = MISSING;
        let value = of.clone().value().unapplied();
        let Some((key, Some(symbol))) = value.thing() else {
            return MISSING;
        };
        let class = self.item_of(symbol).or_else(|| {
            // A type declared in a block has a file-local path, not the
            // stable ID of a package declaration. Match the enclosing scope.
            let id = implicit?;
            self.facts.scopes_from(self.facts.uses[id].scope).find_map(|(_, scope)| {
                let decl = scope.decl?;
                let item = Item::own(self.file, self.facts, decl);
                (scope.kind == ScopeKind::Type && self.kt_key(item.path) == key).then_some(item)
            })
        });
        let by_class = matches!(of, Ty::TypeName(_)) && !class.is_some_and(|it| marks::value_type(it.flags));
        if !by_class {
            // A declared no-argument method wins over inherited defaults and varargs.
            // A missing platform contract higher up cannot add a competing signature.
            if self.1 == Usage::Call(Some(0)) {
                let here = self.declared(key, name, Meaning::VALUE);
                let exact = |hit: &Found| {
                    hit.kind == DeclKind::Function && self.item_of(hit.symbol).is_some_and(|item| {
                        item.signature.is_some_and(|sig| item.place.signature(sig).max_args == Some(0))
                    })
                };
                if !here.is_open && here.found.iter().any(exact) {
                    return self.select(here.found.into_iter().filter(exact));
                }
            }

            let hits = self.hits(key, name, Meaning::VALUE);
            // An unread declaration can override a known inherited member.
            if hits.is_unclear || hits.is_lost && hits.each.is_empty() {
                return OPEN;
            }
            if let Some(id) = implicit.filter(|_| hits.is_open) {
                // Known library contracts exclude names they do not declare.
                let possible = self.bases(key).iter().any(|base| {
                    let Ty::Outside(origin) = self.eval_value(base.written).unapplied() else { return true };
                    !known_base(origin) || required(origin, name, self.facts.text(self.facts.uses[id].name))
                });
                if possible {
                    missing = HIDDEN;
                }
            }
            let is_own = hits.each.iter().any(|(level, _)| *level == 0);
            let mut each: Vec<_> = hits.each.into_iter().map(|(_, item)| item).collect();
            // `super.close()` runs the method of the class, not the one that an interface asks for.
            let is_super = class.is_none();
            let has_class = is_super && each.iter().any(|hit| self.is_of_class(hit));
            if has_class && each.len() > 1 {
                each.retain(|hit| self.is_of_class(hit));
            }
            let found = self.select(each.into_iter());
            if found != MISSING {
                // The class can be one that nobody has read. One of a library certainly is none of ours.
                let is_unread = |base: &FoundBase<'g>| matches!(self.eval_value(base.written).unapplied(), Ty::Unknown);
                let is_known = is_own || !is_super || has_class || !hits.is_open;
                let is_hidden = !is_known && self.bases(key).iter().any(is_unread);
                return if is_hidden { self.unless_hidden(found) } else { found };
            }
            if let Some(id) = implicit.filter(|_| self.1 == Usage::Read) {
                // An interface is a classifier, not a value. Its nested object proves the qualifier.
                if self.behind(id).is_some() && self.reader.has_nested_type(self.unit, name) {
                    let nested = self.kt_named(key, name, Usage::Type, self.2);
                    if nested.is_found() && self.is_confirmed(id, nested) { return nested; }
                }
                // A Java boolean getter can be read as a Kotlin property. The
                // override alone does not prove a Java origin for its contract.
                let text = self.facts.text(self.facts.uses[id].name);
                if self.reader.is_trusting && text.strip_prefix("is").is_some_and(|s| s.starts_with(char::is_uppercase)) {
                    let read = Dispatch(self.0, Usage::Call(Some(0)), self.2);
                    let own = read.declared(key, name, Meaning::VALUE);
                    let getter = read.select(own.found.into_iter().filter(|hit| marks::overrides(hit.flags)));
                    if getter.is_found() { return getter; }
                }
            }
        } else {
            let own = self.declared(key, name, Meaning::VALUE);
            let found = self.select(own.found.into_iter().filter(|it| is_type(it.kind) || it.flags.has(Flags::STATIC)));
            if found != MISSING {
                return found;
            }
            // A declared entry of the same name precedes the generated property.
            if class.is_some_and(|it| it.kind == DeclKind::Enum) {
                let generated = match self.1 {
                    Usage::Read => name == Name::new("entries"),
                    Usage::Call(Some(0)) => name == Name::new("values"),
                    Usage::Call(Some(1)) => name == Name::new("valueOf"),
                    _ => false,
                };
                if generated {
                    return Resolution::External;
                }
            }
            // A nested Java classifier has only a type binding, even where
            // Kotlin calls its constructor without a new-expression. So has a
            // `fun interface`, which `Adapter.Factory { ... }` makes a value of.
            let is_java = self.reader.language(symbol.file) == Some(crate::engine::facts::Language::Java);
            if is_java || matches!(self.1, Usage::Call(_)) && self.reader.has_nested_type(self.unit, name) {
                return self.kt_named(key, name, Usage::Type, self.2);
            }
        }
        if let Some(class) = class.filter(|it| it.flags.has(Flags::STATIC)) {
            if let Typing::Value(term) = class.typing {
                let receiver = self.eval_value(class.written(term));
                if let Some((key, _)) = receiver.thing() {
                    return self.kt_named(key, name, self.1, self.2);
                }
            }
        }
        // Every value has these, so nothing further out is meant.
        if !by_class && matches!(self.1, Usage::Call(_)) && among(name, "toString hashCode equals") {
            return Resolution::External;
        }
        missing
    }
    fn is_of_class(&self, hit: &Found) -> bool {
        let holder = self.item_of(hit.symbol).and_then(|item| self.type_at(hit.symbol.file, item.container));
        let holder = holder.and_then(|ty| self.item_of(ty.thing()?.1?));
        holder.is_some_and(|holder| holder.kind == DeclKind::Class)
    }
    // An override cannot repeat default values. It inherits them from the same
    // slot, while a written argument still names the overriding parameter.
    fn defaults_from(&self, hit: &Found, item: Item<'g>, n: u16) -> Option<Item<'g>> {
        if !marks::overrides(hit.flags) || n >= item.place.signature(item.signature?).min_args {
            return None;
        }
        let class = self.type_at(item.symbol.file, item.container)?;
        for base in self.further_above(&class) {
            let Some((key, _)) = base.unapplied().thing() else { continue };
            for parent in self.declared(key, item.name, Meaning::VALUE).found {
                let Some(other) = self.item_of(parent.symbol) else { continue };
                if other.signature.is_some_and(|sig| other.place.signature(sig).takes(n))
                    && self.is_override(hit, &parent) == Some(true)
                {
                    return Some(other);
                }
            }
        }
        None
    }
    pub(super) fn label(&self, id: UseId, found: Resolution, name: Name) -> Option<Resolution> {
        let mut item = self.item_behind(found)?;
        if item.kind == DeclKind::Variable || marks::value_type(item.flags) {
            let ty = self.type_of(found).value();
            let invoke = self.members(&ty, Name::new("invoke"));
            item = self.item_behind(self.pick_call(id, invoke))?;
            if !item.flags.has(Flags::OPEN_USES) && !marks::overrides(item.flags) {
                return None;
            }
        } else if !marks::overrides(item.flags) {
            return None;
        }
        let (_, args, _) = self.jvm_call(id)?;
        let args = tagged(self.own(TermId::new(0)), args);
        let sig = item.place.signature(item.signature?);
        let mut params = tagged(item.place, sig.params);
        if args.len() < sig.min_args as usize {
            let hit = Found { symbol: item.symbol, kind: item.kind, flags: item.flags, ty: self.kt_key(item.path) };
            let base = self.defaults_from(&hit, item, args.len() as u16)?;
            let inherited = tagged(base.place, base.place.signature(base.signature?).params);
            for (param, parent) in params.iter_mut().zip(inherited) {
                if parent.marks.has(Marks::OPTIONAL) {
                    param.marks = param.marks | Marks::OPTIONAL;
                }
            }
        }
        super::super::calls::fit(&args, &params)?;
        let stable = params.iter().find(|p| p.label == Some(name))?.parameter?;
        Some(Resolution::Target(Symbol { file: item.symbol.file, stable }))
    }

    pub(super) fn select(&self, all: impl Iterator<Item = Found>) -> Resolution {
        let mut found = Vec::new();
        for hit in all {
            if let Usage::Call(Some(n)) = self.1 {
                if hit.kind == DeclKind::Function {
                    let Some(item) = self.item_of(hit.symbol) else { return OPEN };
                    if !item.signature.is_some_and(|id| item.place.signature(id).takes(n))
                        && self.defaults_from(&hit, item, n).is_none()
                    {
                        continue;
                    }
                }
            }
            found.push(hit);
        }
        if matches!(self.1, Usage::Call(_)) && found.iter().any(|it| it.kind == DeclKind::Function) {
            found.retain(|it| it.kind == DeclKind::Function);
        }
        match found.as_slice() {
            [] => MISSING,
            [one] => self.found(one),
            _ if matches!(self.1, Usage::Call(_)) => {
                self.several(found.iter().map(|f| Target::Declaration(f.symbol)), None).unwrap_or(OPEN)
            }
            _ => MANY,
        }
    }
    pub(super) fn rejects(&self, id: UseId, found: Resolution) -> bool {
        self.accepts(id, found) == Fit::No
    }
    /// A declaration behind an unread import is a possibility, not a certain
    /// hit. Opening it as likely takes positive evidence from the arguments.
    /// `imported` is what the import says, and is all that is left if the declaration does not fit.
    pub(super) fn behind_import(&self, id: UseId, found: Resolution, imported: Resolution) -> Resolution {
        match self.accepts(id, found) {
            Fit::No => imported,
            Fit::Unknown if self.reader.is_trusting => OPEN,
            _ if self.reader.is_trusting => {
                // A library can take the same primitive arguments. A type
                // declared in this project is evidence in favour of our call.
                let local = self.call(id).is_some_and(|call| {
                    call.args.iter().any(|(_, arg)| self.eval_value(*arg).unapplied().thing().is_some())
                });
                if local { found } else { OPEN }
            }
            _ => self.unless_hidden(found),
        }
    }
    fn accepts(&self, id: UseId, found: Resolution) -> Fit {
        let Resolution::Target(symbol) = found else {
            return Fit::Unknown;
        };
        let is_value = |item: Item| item.kind == DeclKind::Variable;
        if matches!(self.1, Usage::Call(_)) && self.item_of(symbol).is_some_and(is_value) {
            return if self.is_never_called(symbol, &self.type_of(found).value()) { Fit::No } else { Fit::Unknown };
        }
        if matches!(self.1, Usage::Call(Some(0))) {
            return Fit::Yes;
        }
        if !matches!(self.1, Usage::Call(Some(_))) {
            return Fit::Unknown;
        }
        let Some(item) = self.item_of(symbol).filter(|it| it.kind == DeclKind::Function) else {
            return Fit::Unknown;
        };
        let Some(call) = self.call(id) else {
            return Fit::Unknown;
        };
        let f = Found { symbol, kind: item.kind, flags: item.flags, ty: self.kt_key(item.path) };
        if self.defaults_from(&f, item, call.args.len() as u16).is_some() {
            return Fit::Unknown;
        }
        self.choice(&call, 0, f, false).map_or(Fit::No, |choice| self.fit(&call, &choice, &[]))
    }
    /// Whether no call can mean a property of this type: `size("x")` beside `val size: Int` runs a function further out.
    fn is_never_called(&self, property: Symbol, ty: &Ty<'g>) -> bool {
        let is_known = match self.kind(ty) {
            Some((kind, _)) => !matches!(kind, Kind::Any | Kind::Function | Kind::Action | Kind::Test),
            None => ty.clone().unapplied().thing().is_some(),
        };
        let invoke = Name::new("invoke");
        // The class of the property can also say what a call of it runs: `operator fun Int.invoke(tag: String)`.
        let holder = self.item_of(property).and_then(|item| self.class_key(property.file, item.container));
        let own = holder.map(|holder| self.reader.members(holder, Meaning::VALUE, invoke));
        let has_own = own.is_some_and(|own| own.is_open || own.found.iter().any(|it| it.flags.has(Flags::EXTENSION)));
        is_known && !has_own && self.members(ty, invoke) == MISSING
    }
    /// Whether an extension around the code makes a call of a value: `operator fun Int.invoke()`. It counts less than a
    /// member of a class further out, and nobody works out here what else it hides.
    pub(super) fn may_be_called(&self, id: UseId, value: Resolution) -> bool {
        let is_value = self.item_behind(value).is_some_and(|item| item.kind == DeclKind::Variable);
        let is_called = is_value && matches!(self.1, Usage::Call(_));
        is_called && self.extension(id, &self.type_of(value).value(), Name::new("invoke"), Fit::Yes) != MISSING
    }
    pub(super) fn pick_call(&self, id: UseId, found: Resolution) -> Resolution {
        if !matches!(self.1, Usage::Call(_)) {
            return found;
        }
        // Even a unique function can lose to an outside overload when the
        // caller supplies type arguments the declaration cannot accept.
        if let Some((_, _, Some(count))) = self.jvm_call(id) {
            if self
                .item_behind(found)
                .is_some_and(|item| item.kind == DeclKind::Function && item.type_parameters() != count)
            {
                return OPEN;
            }
        }
        // A spread argument needs a variadic parameter even when the only
        // declaration left in the project has the right name.
        if self.1 == Usage::Call(None) {
            let variadic = self
                .item_behind(found)
                .is_some_and(|item| item.signature.is_some_and(|sig| item.place.signature(sig).max_args.is_none()));
            if !variadic {
                return OPEN;
            }
        }
        // Losing a method must not redirect its calls to a plain property.
        if self.item_behind(found).is_some_and(|item| item.kind == DeclKind::Variable && item.flags.has(Flags::MEMBER))
        {
            let ty = self.type_of(found);
            if !matches!(ty, Ty::Function(..)) && !self.members(&ty, Name::new("invoke")).is_found() {
                return OPEN;
            }
        }
        let overload = matches!(found, Resolution::Several(_));
        // A written star is below a package declaration, but above the defaults.
        // The package is complete. Another star can provide a rival overload,
        // so require a positive argument match even for one project function.
        let star = matches!(self.facts.uses[id].lexical, Lexical::Free)
            && self.facts.uses[id].place == Place::Bare
            && self.memory.jvm.stars.get().is_some_and(|paths| {
                self.item_behind(found).is_some_and(|it| paths.iter().any(|star| star.path == it.container))
            });
        // The standard arithmetic overloads are not methods of a project class.
        // A member extension has already matched its receiver and arguments.
        let member = || self.item_behind(found).is_some_and(|item| item.flags.has(Flags::MEMBER));
        let competing = star || platform::competes(self.name_of(id)) && !member();
        if !overload && (!competing || self.item_behind(found).is_none_or(|item| item.kind != DeclKind::Function)) {
            return found;
        }
        let Some(call) = self.call(id) else {
            return MANY;
        };
        let targets = self.parted(std::iter::once(found)).0;
        let choices = targets
            .iter()
            .filter_map(|target| {
                let Target::Declaration(symbol) = *target else { return None };
                let item = self.item_of(symbol)?;
                if item.kind != DeclKind::Function {
                    return None;
                }
                let f = Found { symbol, kind: item.kind, flags: item.flags, ty: self.kt_key(item.path) };
                self.choice(&call, 0, f, false)
            })
            .collect();
        let given = |item: &Item<'g>| self.given(id, item, &call, &[], false);
        match self.choose(choices, &call, given, &Hits::default(), !competing) {
            Some(Resolution::OneOf(_)) => MANY,
            Some(found) => found,
            None => OPEN,
        }
    }
}

impl<'g> Dispatch<'_, 'g> {
    /// Extension search differs from ordinary imports: a name may bring in
    /// several overloads, only some of which accept this receiver.
    fn applicable(&self, item: &Item<'g>, receiver: &Ty<'g>) -> Fit {
        let Some(sig) = item.signature else {
            return Fit::No;
        };
        let sig = item.place.signature(sig);
        if let Usage::Call(Some(n)) = self.1 {
            // `val Box.show: (String) -> Unit` can stand before arguments as well.
            let is_called = || matches!(self.type_of_item(*item).value().unapplied(), Ty::Function(..));
            if if item.kind == DeclKind::Function { !sig.takes(n) } else { !is_called() } {
                return Fit::No;
            }
        } else if item.kind == DeclKind::Function {
            return Fit::No;
        }
        let Some(written) = sig.receiver else {
            return Fit::No;
        };
        self.takes(receiver, &self.eval_value(item.written(written)), true)
    }
    fn extended(
        &self,
        id: UseId,
        keys: impl Iterator<Item = (TypePath, Name)>,
        receiver: &Ty<'g>,
        least: Fit,
    ) -> Resolution {
        let mut best = Fit::Unknown;
        let mut found = Vec::new();
        for (path, name) in keys {
            let mut hits = self.reader.members(self.kt_key(path), Meaning::VALUE, name);
            let value = matches!(self.1, Usage::Read | Usage::Write);
            hits.found.retain(|it| it.flags.has(Flags::EXTENSION) && !(value && it.kind == DeclKind::Function));
            self.kt_visible(&mut hits, self.1, self.2);
            if hits.is_open {
                return OPEN;
            }
            let items = hits.found.into_iter().filter_map(|hit| {
                let item = self.item_of(hit.symbol)?;
                let fit = self.applicable(&item, receiver);
                (fit >= least).then_some((hit, item, fit))
            });
            let items: Vec<_> = items.collect();
            let overloaded = items.len() > 1;
            for (hit, item, fit) in items {
                // A more specific receiver has priority only among overloads
                // whose parameters accept this call (including its labels).
                if item.kind == DeclKind::Function && matches!(self.1, Usage::Call(Some(_))) {
                    if let Some(call) = self.call(id) {
                        let Some(choice) = self.choice(&call, 0, hit, false) else {
                            continue;
                        };
                        // `1 and 0xff` runs the operator of the language, which takes numbers and nothing else.
                        let is_number = |ty: &Ty<'g>| matches!(self.kind(ty), Some((Kind::Number, _)));
                        let is_operator = || {
                            let of_numbers = platform::competes(name) && is_number(receiver);
                            of_numbers && call.args.iter().all(|(_, arg)| is_number(&self.eval_value(*arg)))
                        };
                        match self.fit(&call, &choice, &[]) {
                            Fit::No => continue,
                            Fit::Yes if is_operator() => continue,
                            // An unknown argument can still exclude the nearest
                            // receiver. Do not silently promote it over a base.
                            Fit::Unknown if overloaded => return MANY,
                            _ => {}
                        }
                    }
                }
                if fit < best {
                    continue;
                }
                if fit > best {
                    best = fit;
                    found.clear();
                }
                found.push(hit);
            }
        }
        self.select(found.into_iter())
    }
    /// `least` says how much has to be known of the receiver for an extension to count.
    pub(super) fn extension(&self, id: UseId, of: &Ty<'g>, name: Name, least: Fit) -> Resolution {
        let receiver = of.clone().value();
        if matches!(receiver, Ty::Plain) || least >= Fit::Yes && matches!(receiver, Ty::Unknown) {
            return OPEN;
        }
        let memory = &self.memory.jvm;
        let locals = memory.locals.get_or_init(|| {
            let mut by_scope = HashedMap::<_, Vec<_>>::default();
            for (id, decl) in self.facts.decls.iter() {
                if decl.flags.has(Flags::EXTENSION) && decl.flags.has(Flags::LOCAL) {
                    by_scope.entry((decl.scope, self.facts.name(decl.name))).or_default().push(id);
                }
            }
            by_scope
        });
        let each = &self.facts.uses[id];
        for (scope, around) in self.facts.scopes_from(each.scope) {
            if let Some(local) = locals.get(&(scope, name)) {
                let mut found = local.iter().copied().filter(|&decl| {
                    let local = &self.facts.decls[decl];
                    let value = matches!(self.1, Usage::Read | Usage::Write);
                    local.span.start < each.span.start && !(value && local.kind == DeclKind::Function)
                        && self.applicable(&Item::own(self.file, self.facts, decl), &receiver) >= least
                });
                if let Some(first) = found.next() {
                    return if found.next().is_none() { self.0.declared(first) } else { MANY };
                }
            }
            if around.kind == ScopeKind::Type {
                let own = self.extended(id, std::iter::once((around.container, name)), &receiver, least);
                if own != MISSING {
                    return own;
                }
            }
        }
        let single = memory.singles.get_or_init(|| {
            let mut by_name = HashedMap::<_, Vec<_>>::default();
            for (_, imp) in self.facts.imports.iter() {
                if let (ImportKind::Named(name), Some(local)) = (imp.kind, imp.local) {
                    let package = owner(&imp.from);
                    let mut target = self.facts.name(name);
                    let mut visible = self.facts.name(local);
                    // The simulated edit changes the imported declaration, not
                    // a written alias or an unrelated import of the same word.
                    if let Some(edit) = self.reader.renamed.filter(|edit| edit.old == target) {
                        let declarations = self.reader.members(self.kt_key(package), Meaning::VALUE, target);
                        if declarations.found.iter().any(|hit| edit.members.contains(&hit.symbol)) {
                            target = edit.new;
                            if imp.imported_span == imp.local_span {
                                visible = edit.new;
                            }
                        }
                    }
                    by_name.entry(visible).or_default().push((package, target));
                }
            }
            by_name
        });
        let unread = if let Some(imports) = single.get(&name) {
            let named = self.extended(id, imports.iter().copied(), &receiver, least);
            if named != MISSING {
                return named;
            }
            // When that package is unread, we still have to check the next tier.
            let is_here = |(path, name): &(TypePath, Name)| {
                let hits = self.reader.members(self.kt_key(*path), Meaning::VALUE, *name);
                hits.is_open || !hits.found.is_empty()
            };
            !imports.iter().all(is_here)
        } else {
            false
        };
        let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
        let own = self.extended(id, std::iter::once((package, name)), &receiver, least);
        if own != MISSING {
            let is_behind = unread && own.is_found();
            return if is_behind { self.behind_import(id, own, self.imported_absent(name)) } else { own };
        }
        let stars = memory.stars.get_or_init(|| self.kt_stars(self.file));
        let packages = stars.iter().filter(|star| !star.class).map(|star| (star.path, name));
        let other = self.extended(id, packages, &receiver, least);
        if unread && other.is_found() {
            return self.behind_import(id, other, self.imported_absent(name));
        }
        if unread && other == MISSING && each.place != Place::Bare { self.imported_absent(name) } else { other }
    }
    /// What a name is that an import brings from where nothing has it: one of a library, or of a file that nobody has read.
    fn imported_absent(&self, name: Name) -> Resolution {
        let is_it = |import: &&Import| import.local.is_some_and(|local| self.facts.name(local) == name);
        let import = self.facts.imports.as_slice().iter().find(is_it);
        import.map_or(MISSING, |import| self.answer(self.jvm_absent(&import.from), MISSING))
    }
}
