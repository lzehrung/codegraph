//! Java has separate searches for fields and methods. A method competes with inherited
//! overloads, but not with methods of an enclosing class once the name has been found.
use super::calls::tagged;
use super::collections::Collections;
use super::inheritance::{is_function, Hits, Inheritance};
use super::jvm::{MANY, MISSING, OPEN};
use super::jvm_platform::{conversion, known_base, object_method, Round};
use super::overloads::{Call, Choice, Fit, Overloads};
use super::*;
use crate::engine::facts::{jvm::package_path, name_in, Marks, SignatureId};
use crate::engine::tables::{Candidates, Item};

#[derive(Default)]
pub(crate) struct Memory {
    calls: OnceCell<HashedMap<UseId, TermId>>,
    pub(super) stars: OnceCell<Vec<super::jvm_kotlin::Star>>,
    pub(super) incomplete: OnceCell<HashSet<TypePath>>,
    pub(super) singles: OnceCell<HashedMap<Name, Vec<(TypePath, Name)>>>,
    pub(super) explicit: OnceCell<HashedMap<Name, (ImportId, UseId)>>,
    pub(super) locals: OnceCell<HashedMap<(ScopeId, Name), Vec<DeclId>>>,
    /// The variables and parameters inside code, by their names.
    pub(super) inner: OnceCell<HashedMap<Name, Vec<DeclId>>>,
    pub(super) parents: OnceCell<HashedMap<UseId, TermId>>,
    pub(super) assigned: OnceCell<HashSet<UseId>>,
}

pub(super) struct Java<'a, 'g>(pub &'a Resolver<'g>, pub Usage);
impl<'g> std::ops::Deref for Java<'_, 'g> {
    type Target = Resolver<'g>;
    fn deref(&self) -> &Self::Target {
        self.0
    }
}

impl<'g> Inheritance<'g> for Java<'_, 'g> {
    fn declared(&self, key: ThingKey, name: Name, meaning: Meaning) -> Candidates {
        let mut found = self.reader.members(key, meaning, name);
        if meaning == Meaning::VALUE {
            found.found.retain(|f| {
                is_type(f.kind) || self.reader.language(f.symbol.file) != Some(crate::engine::facts::Language::Kotlin)
            });
            let views = self.reader.projected(key, name, Usage::Either);
            found.found.extend(views.found);
        }
        found.found.retain(|f| {
            !f.flags.has(Flags::UNLISTED)
                && match self.1 {
                    Usage::Call(_) => is_function(f) || f.flags.has(Flags::CALLABLE),
                    Usage::Either | Usage::Type => true,
                    _ => !is_function(f),
                }
        });
        if matches!(self.1, Usage::Call(Some(0 | 1)) | Usage::Either) {
            for n in [0, 1] {
                let usage = Usage::Call(Some(n));
                if self.1 == Usage::Either || self.1 == usage {
                    let mut views = self.reader.projected(key, name, usage);
                    for hit in &mut views.found {
                        hit.flags |= Flags::CALLABLE;
                    }
                    found.found.extend(views.found);
                }
            }
        }
        found
    }
    fn inherit(&self, key: ThingKey, hits: &mut Hits, types: &mut Vec<ThingKey>) {
        let mut keys = Vec::new();
        for base in self.bases(key) {
            match self.eval_value(base.written).unapplied() {
                Ty::Outside(origin) if known_base(origin) => {}
                ty => {
                    hits.is_lost |= matches!(ty, Ty::Unknown) && self.is_lost(base.written);
                    if let Some((key, _)) = ty.thing() {
                        keys.push(key)
                    } else {
                        hits.is_open |= !self.reader.is_trusting
                    }
                }
            }
        }
        hits.include(types, &keys);
    }
    // Two methods cannot overload on arguments of the same raw parameter
    // type. A wildcard inside it does not make the override uncertain.
    fn same_parameter(&self, one: &Ty<'g>, two: &Ty<'g>) -> bool {
        if let (Ty::Applied(left, _), Ty::Applied(right, _)) = (one, two) {
            if matches!(**left, Ty::Outside(Origin::Named(_))) && left.is_same(right) {
                return true;
            }
        }
        self.takes(one, two, true) == Fit::Same
    }
    fn takes(&self, value: &Ty<'g>, wanted: &Ty<'g>, _: bool) -> Fit {
        if let Ty::Pointer(inner) = wanted {
            return self.takes(value, &super::jvm_platform::boxed(inner), false);
        }
        if value.is_same(wanted) {
            return Fit::Same;
        }
        let class = |ty: &Ty| matches!(ty.clone().unapplied(),Ty::Outside(Origin::Named(n)) if n==Name::new("Class"));
        if class(value) {
            if class(wanted) {
                return Fit::Yes;
            }
            if wanted.thing().is_some() {
                return Fit::No;
            }
        }
        if class(wanted) && value.thing().is_some() {
            return Fit::No;
        }
        if let Some(((key, _), (other, _))) = value.thing().zip(wanted.thing()) {
            let above = self.above(value);
            let fits = self
                .bounded(Fit::Unknown, || above.iter().map(|ty| self.takes(ty, wanted, true)).max().unwrap_or(Fit::No));
            return if key == other { Fit::Same } else { fits.min(Fit::Yes) };
        }
        conversion(value, wanted)
            .map_or(Fit::Unknown, |round| if round == Round::Impossible { Fit::No } else { Fit::Yes })
    }
}

impl Resolver<'_> {
    pub(super) fn jvm_call(&self, id: UseId) -> Option<(TermId, crate::engine::facts::List, Option<usize>)> {
        let calls = self.memory.jvm.calls.get_or_init(|| {
            self.facts
                .terms
                .iter()
                .filter_map(|(at, term)| {
                    let Term::Call { callee, .. } = *term else { return None };
                    Some((name_in(self.facts, callee)?, at))
                })
                .collect()
        });
        let Term::Call { callee, args } = self.facts.terms[*calls.get(&id)?] else { return None };
        let types =
            if let Term::Applied { args, .. } = self.facts.terms[callee] { Some(args.range().len()) } else { None };
        Some((callee, args, types))
    }
}
impl<'g> Overloads<'g> for Java<'_, 'g> {
    fn call(&self, id: UseId) -> Option<Call<'g>> {
        let (callee, args, types) = self.jvm_call(id)?;
        let place = self.own(callee);
        Some(Call { args: tagged(place, args).into_iter().zip(place.list(args)).collect(), types, callee })
    }
    fn takes_function(&self, literal: SignatureId, wanted: &Ty<'g>) -> Fit {
        let Some((_, inputs)) = self.function_type(wanted) else { return Fit::Unknown };
        if inputs.len() == self.facts.signatures[literal].params.range().len() {
            Fit::Yes
        } else {
            Fit::No
        }
    }
    fn function_type<'t>(&self, ty: &'t Ty<'g>) -> Option<(&'t Ty<'g>, &'t [Ty<'g>])> {
        let (kind, args) = self.kind(ty)?;
        if kind != super::collections::Kind::Function {
            return None;
        }
        args.split_last()
    }
    fn prefer(&self, call: &Call<'g>, left: &mut Vec<&Choice<'g>>) {
        if left.len() < 2 {
            return;
        }
        // No boxing in the first round. A varargs formal can be passed as an ordinary array.
        let round = |choice: &&Choice<'g>| {
            let many = choice.params.last().is_some_and(|(tag, _)| tag.marks.has(Marks::MANY));
            if many && choice.params.len() != call.args.len() {
                return Round::Spread;
            }
            let mut round = Round::Strict;
            for ((_, arg), (tag, param)) in call.args.iter().zip(&choice.params) {
                let (value, ty) = (self.eval_value(*arg), self.eval_value(*param));
                if tag.marks.has(Marks::MANY) && !matches!(value, Ty::Sequence(_) | Ty::Unknown) {
                    return Round::Spread;
                }
                if conversion(&value, &ty) == Some(Round::Boxed) {
                    round = Round::Boxed;
                }
            }
            round
        };
        if let Some(best) = left.iter().filter(|choice| choice.fit >= Fit::Yes).map(round).min() {
            left.retain(|choice| round(choice) <= best);
        }
        // A missing classpath type can denote the argument itself. Do not let
        // the known spelling of another formal break a tie with that candidate.
        if left.iter().any(|choice| {
            choice.fit == Fit::Unknown
                && choice.params.iter().any(|(_, ty)| matches!(self.eval_value(*ty).unapplied(), Ty::Unknown))
        }) {
            return;
        }
        if left.iter().any(|choice| choice.fit == Fit::Same) {
            left.retain(|choice| choice.fit == Fit::Same);
        }
        if left.len() < 2 {
            return;
        }
        let narrower = |one: &&Choice<'g>, other: &&Choice<'g>| {
            if one.params.len() != other.params.len() || one.fit < Fit::Yes {
                return false;
            }
            let mut strict = false;
            for ((_, a), (_, b)) in one.params.iter().zip(&other.params) {
                let (a, b) = (self.eval_value(*a), self.eval_value(*b));
                if a.is_same(&b) {
                    continue;
                }
                if self.takes(&a, &b, true) < Fit::Yes || conversion(&a, &b) == Some(Round::Boxed) {
                    return false;
                }
                strict = true;
            }
            strict
        };
        let first = left
            .iter()
            .find(|one| left.iter().all(|two| one.found.symbol == two.found.symbol || narrower(one, two)))
            .copied();
        if let Some(first) = first {
            left.clear();
            left.push(first);
        }
    }
}

impl<'g> Java<'_, 'g> {
    /// A static method or a static nested type cuts off enclosing instances,
    /// but not its own instance members or locals of the surrounding method.
    fn static_context(&self, mut scope: ScopeId, container: TypePath) -> bool {
        loop {
            let here = &self.facts.scopes[scope];
            if here.kind == ScopeKind::Type && here.container == container {
                return false;
            }
            if here.decl.is_some_and(|id| self.facts.decls[id].flags.has(Flags::STATIC)) {
                return true;
            }
            let Some(parent) = here.parent else { return false };
            scope = parent;
        }
    }
    fn members(&self, key: ThingKey, name: Name) -> Hits {
        let meaning = if self.1 == Usage::Type { Meaning::TYPE } else { Meaning::VALUE };
        // A fixed method with no parameters beats every inherited varargs method.
        // A superclass cannot add a second, different zero-parameter signature.
        if self.1 == Usage::Call(Some(0)) {
            let here = self.declared(key, name, meaning);
            let exact = |item: &Found| {
                self.item_of(item.symbol)
                    .is_some_and(|m| m.signature.is_some_and(|sig| m.place.signature(sig).max_args == Some(0)))
            };
            if !here.is_open && here.found.iter().any(exact) {
                return Hits { each: here.found.into_iter().map(|f| (0, f)).collect(), ..Hits::default() };
            }
        }
        let mut hits = self.hits(key, name, meaning);
        // A static interface method belongs only to the interface that declares it.
        hits.each.retain(|(depth, f)| *depth == 0 || !f.flags.has(Flags::STRUCTURAL) || !f.flags.has(Flags::STATIC));
        if !matches!(self.1, Usage::Type | Usage::Call(_)) && hits.each.len() > 1 {
            let has_field = hits.each.iter().any(|(_, f)| !is_function(f));
            if has_field {
                hits.each.retain(|(_, f)| !is_function(f));
            }
        }
        hits
    }
    fn unique(&self, hits: &Hits) -> Resolution {
        if hits.is_unclear {
            return OPEN;
        }
        match hits.each.as_slice() {
            [] => MISSING,
            [(_, one)] => self.found(one),
            _ => MANY,
        }
    }
    /// A static import names every accessible overload, not a call to one of them.
    pub(super) fn static_import(&self, key: ThingKey, name: Name) -> Resolution {
        let hits = self.members(key, name);
        if hits.is_unclear || !hits.each.iter().all(|(_, hit)| is_function(hit)) {
            return self.unique(&hits);
        }
        let imported = hits.each.iter().filter(|(_, hit)| {
            hit.flags.has(Flags::STATIC) && self.jvm_accessible(Resolution::Target(hit.symbol)) != OPEN
        });
        self.several(imported.map(|(_, hit)| Target::Declaration(hit.symbol)), None).unwrap_or(MISSING)
    }

    pub(super) fn named(&self, key: ThingKey, name: Name) -> Resolution {
        let hits = self.members(key, name);
        if hits.is_empty() && hits.is_open && matches!(self.1, Usage::Read | Usage::Write) {
            return OPEN;
        }
        self.unique(&hits)
    }
    fn imports(&self, name: Name) -> Hits {
        for single in [true, false] {
            let mut all = Hits::default();
            for (_, import) in self.facts.imports.iter().filter(|(_, i)| !i.type_only) {
                let path = match import.kind {
                    ImportKind::Named(id) if single && self.facts.name(id) == name => {
                        import.from.rsplit_once('.').map(|p| p.0)
                    }
                    ImportKind::Star if !single => Some(import.from.as_ref()),
                    _ => None,
                };
                let Some(path) = path else { continue };
                let mut key = ThingKey::new(self.unit, self.file, package_path(path));
                if let Some((prefix, owner)) = path.rsplit_once('.') {
                    let holder = ThingKey::new(self.unit, self.file, self.jvm_path(prefix));
                    let found = self.jvm_type(holder, Name::new(owner), self.file);
                    if let Some(item) = self.item_behind(found) {
                        key = self.class_key(item.symbol.file, item.path).unwrap_or(key);
                    } else if found == MANY {
                        return Hits { is_unclear: true, ..Hits::default() };
                    }
                }
                let mut hits = self.members(key, name);
                if hits.is_empty() {
                    hits = self.members(key.of_name(), name);
                }
                // A statically imported nested type can stand before a dot. It is not a missing field:
                // let the type lookup see it if there is no value of that name.
                if single
                    && self.1 == Usage::ElementName
                    && hits.is_empty()
                    && !self.reader.members(key, Meaning::TYPE, name).found.is_empty()
                {
                    continue;
                }
                // A single import is still first when its owner is outside the project.
                all.is_unclear |= hits.is_unclear || single && hits.is_empty();
                for (_, item) in hits.each {
                    let restricted = item.flags.has(Flags::INTERNAL | Flags::GUARDED)
                        && self.reader.package_of(item.symbol.file) != self.reader.package_of(self.file);
                    if !restricted && item.flags.has(Flags::STATIC) && !all.each.contains(&(0, item)) {
                        all.each.push((0, item));
                    }
                }
            }
            if !all.is_empty() {
                return all;
            }
        }
        Hits::default()
    }
    pub(super) fn imported(&self, name: Name) -> Resolution {
        self.unique(&self.imports(name))
    }

    /// A bound reference takes all parameters of the functional type. An unbound
    /// instance method gets its receiver from the first parameter instead.
    pub(super) fn reference(&self, value: TermId, target: TermId, name: Name) -> Resolution {
        let receiver = self.eval(self.own(value));
        let by_type = matches!(receiver, Ty::TypeName(_));
        let receiver = receiver.value().unapplied();
        let Some((key, _)) = receiver.thing() else { return OPEN };
        let mut hits = self.members(key, name);
        if !by_type {
            hits.each.retain(|(_, found)| !found.flags.has(Flags::STATIC));
        }
        if hits.each.len() <= 1 {
            return self.unique(&hits);
        }
        let Some(inputs) = self.inputs(&self.eval_value(self.own(target))) else { return MANY };
        hits.each.retain(|(_, found)| {
            let Some(item) = self.item_of(found.symbol) else { return true };
            let Some(signature) = item.signature else { return true };
            let signature = item.place.signature(signature);
            let unbound = by_type && !found.flags.has(Flags::STATIC);
            let args = if unbound {
                let Some((first, rest)) = inputs.split_first() else { return false };
                if self.takes(first, &receiver, true) == Fit::No {
                    return false;
                }
                rest
            } else {
                inputs.as_slice()
            };
            if signature.max_args.is_none() {
                return true;
            }
            let params = item.place.list(signature.params);
            args.len() == signature.params.range().len()
                && args.iter().zip(params).all(|(arg, ty)| self.takes(arg, &self.eval_value(ty), false) != Fit::No)
        });
        self.unique(&hits)
    }
    // A file facade has no source declaration. Never bind the qualifier
    // itself to one of its functions, or replace a local of the same name.
    fn facade(&self, of: TermId) -> Option<ThingKey> {
        let Term::Name(id) = self.facts.terms[of] else { return None };
        if self.facts.uses[id].place != Place::Bare || self.resolve(id).is_found() {
            return None;
        }
        let name = self.name_of(id);
        let explicit =
            self.facts.imports.iter().find(|(_, i)| matches!(i.kind,ImportKind::Named(n) if self.facts.name(n)==name));
        let path = if let Some((_, i)) = explicit {
            package_path(&i.from)
        } else {
            let package =
                self.facts.package.map_or(crate::engine::facts::ROOT_PATH, |id| package_path(self.facts.text(id)));
            crate::engine::facts::path_of(package, name)
        };
        Some(ThingKey::new(self.unit, self.file, path))
    }
    fn for_call(&self, id: UseId, name: Name) -> Hits {
        let each = &self.facts.uses[id];
        if let Place::Member(of) = each.place {
            let receiver = self.eval(self.own(of));
            // A type in an extends clause or a documentation link is not a static call qualifier.
            let by_type = matches!(receiver, Ty::TypeName(_))
                && matches!(self.facts.terms[of], Term::Name(id) if self.facts.uses[id].usage == Usage::ElementName);
            let ty = self.seen_from(each.scope, receiver.value()).unapplied();
            if let Some((key, symbol)) = ty.thing() {
                if let Term::Name(prefix) = self.facts.terms[of] {
                    if self.name_of(prefix) == Name::new("Companion") {
                        if let Some(item) = symbol.and_then(|s| self.item_of(s)).filter(|i| i.flags.has(Flags::STATIC))
                        {
                            if let Typing::Value(term) = item.typing {
                                if let Some((inner, _)) = self.eval_value(item.written(term)).thing() {
                                    return self.members(inner, name);
                                }
                            }
                        }
                    }
                }
                let mut hits = self.members(key, name);
                if by_type {
                    hits.each.retain(|(_, f)| f.flags.has(Flags::STATIC) || self.reads_kotlin(f.symbol.file));
                }
                return hits;
            }
            return self.facade(of).map_or_else(Hits::default, |key| self.members(key, name));
        }
        let mut is_lost = false;
        for (_, scope) in self.facts.scopes_from(each.scope).filter(|(_, scope)| scope.kind == ScopeKind::Type) {
            let Some(key) = self.class_key(self.file, scope.container) else { continue };
            let mut hits = self.members(key, name);
            // What another package or class keeps to itself is not inherited.
            hits.each.retain(|(_, f)| f.ty == key || self.jvm_accessible(Resolution::Target(f.symbol)) != OPEN);
            is_lost |= hits.is_lost || hits.is_open && hits.is_empty();
            hits.is_lost = is_lost;
            if !hits.is_empty()
                || object_method(name)
                || self.bases(key).iter().any(|base| {
                    let Ty::Outside(origin) = self.eval_value(base.written).unapplied() else { return false };
                    known_base(origin) && super::jvm_platform::required(origin, name, self.facts.text(each.name))
                })
            {
                if self.static_context(each.scope, scope.container) {
                    hits.each.retain(|(_, f)| f.flags.has(Flags::STATIC));
                }
                return hits;
            }
        }
        Hits { is_lost, ..self.imports(name) }
    }
}
impl<'g> Resolver<'g> {
    pub(crate) fn jvm_picked(&self, id: UseId, found: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        // A path of fields may start with a package. Keep the receiver on each field for generic substitution.
        if let (Usage::ElementName | Usage::Type | Usage::Construct(_), Place::Member(of), OPEN) =
            (each.usage, each.place, found)
        {
            return self.jvm_qualified(id, self.name_of(id), of);
        }
        if each.place == Place::Bare && matches!(each.usage, Usage::Read | Usage::Write | Usage::ElementName) {
            let access = Java(self, each.usage);
            let instance = self.item_behind(found).is_some_and(|item| {
                item.flags.has(Flags::MEMBER)
                    && !item.flags.has(Flags::STATIC)
                    && !is_type(item.kind)
                    && access.static_context(each.scope, item.container)
            });
            if instance || found == OPEN && each.usage != Usage::ElementName {
                let (name, mut doubt) = (self.name_of(id), MISSING);
                for (id, scope) in self.facts.scopes_from(each.scope) {
                    // A variable of the method around an anonymous class is nearer than any field further out.
                    if let Lexical::Local(local) = each.lexical {
                        let decl = &self.facts.decls[local];
                        if decl.scope == id && decl.flags.has(Flags::LOCAL) {
                            return self.unless(doubt, self.declared(local));
                        }
                    }
                    if scope.kind != ScopeKind::Type {
                        continue;
                    }
                    let mut hits = access.members(ThingKey::new(self.unit, self.file, scope.container), name);
                    if hits.is_lost {
                        doubt = OPEN;
                    } else if hits.is_open && hits.is_empty() && doubt == MISSING {
                        doubt = super::jvm::HIDDEN;
                    }
                    if !hits.is_empty() {
                        if access.static_context(each.scope, scope.container) {
                            hits.each.retain(|(_, f)| f.flags.has(Flags::STATIC));
                            if hits.is_empty() {
                                return OPEN;
                            }
                        }
                        return self.unless(doubt, access.unique(&hits));
                    }
                }
                return self.unless(doubt, access.imported(name));
            }
        }
        if !matches!(each.usage, Usage::Call(_)) {
            return found;
        }
        if let Place::Member(of) = each.place {
            if matches!(self.eval_value(self.own(of)).unapplied(), Ty::Outside(Origin::Named(n)) if n==Name::new("Class"))
            {
                return Resolution::External;
            }
        }
        let java = Java(self, each.usage);
        let hits = java.for_call(id, self.name_of(id));
        let doubt = if hits.is_lost { OPEN } else { MISSING };
        self.unless(doubt, self.jvm_run(id, &java, hits))
    }
    /// Which of the methods with its name a call runs.
    fn jvm_run(&self, id: UseId, java: &Java<'_, 'g>, mut hits: Hits) -> Resolution {
        let each = &self.facts.uses[id];
        if hits.is_empty() {
            if let Some((stem, _)) = self.facts.text(each.name).rsplit_once('$') {
                hits = java.for_call(id, Name::new(stem));
                hits.each.retain(|(_, f)| f.flags.has(Flags::INTERNAL) && self.reads_kotlin(f.symbol.file));
            }
        }
        if hits.is_empty() || hits.is_unclear {
            return OPEN;
        }
        let Some(call) = java.call(id) else { return java.unique(&hits) };
        if hits.each.len() == 1
            && hits.each[0].1.flags.has(Flags::CALLABLE)
            && (call.args.is_empty()
                || self.reader.language(hits.each[0].1.symbol.file) == Some(crate::engine::facts::Language::Kotlin))
        {
            return java.unique(&hits);
        }
        // In Java, depth resolves overrides, not overloads. All surviving methods compete together.
        hits.above.clear();
        hits.each.retain(|(_, f)| {
            if self.reader.language(f.symbol.file) != Some(crate::engine::facts::Language::Kotlin) {
                return true;
            }
            let Some(item) = self.item_of(f.symbol) else { return false };
            let Some(sig) = item.signature else { return false };
            let sig = item.place.signature(sig);
            sig.max_args.is_none()
                || f.flags.has(Flags::OPTIONAL)
                || sig.params.range().len() + usize::from(sig.receiver.is_some()) == call.args.len()
        });
        if let [(_, one)] = hits.each.as_slice() {
            if one.flags.has(Flags::EXTENSION) {
                return java.unique(&hits);
            }
        }
        let choices = hits.each.iter().filter_map(|(_, found)| java.choice(&call, 0, *found, false)).collect();
        let given = |item: &Item<'g>| java.given(id, item, &call, &[], false);
        match java.choose(choices, &call, given, &hits, true) {
            // A package can supply an overload. Open the unique applicable project
            // declaration, but retain the open alternative for reference and rename.
            Some(Resolution::OneOf(set)) if hits.is_open => {
                let target = match *self.sets.borrow()[set as usize].targets {
                    [Target::Declaration(symbol)] => symbol,
                    _ => return MANY,
                };
                match self.jvm_accessible(Resolution::Target(target)) {
                    Resolution::Target(_) => Resolution::Several(set),
                    other => other,
                }
            }
            Some(Resolution::OneOf(_)) => MANY,
            Some(found) => found,
            None => OPEN,
        }
    }
}
