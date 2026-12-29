//! What the C# code of a file shows to packages of the types of the project ([`super::exposed`]).
//!
//! | The code | A package sees |
//! |---|---|
//! | `Ok(box)`, `box.Adapt<Row>()`, `view.Model = box` | what it is given |
//! | `Deserialize<Box>(text)`, `DbSet<Box>`, `typeof(Box)` | the type that is named |
//! | `MapGet("/", () => box)`, a public method of a class below one of the package | what that code takes and gives back |
//! | `boxes.Add(box)`, `List<Box>`, `Task<Box>` | nothing: the platform has these, and they never look for a name |
//!
//! Code of the project can take a value for something else: `Send(object value)`, `ToJson<T>(T value)`, `reply.Data = box`.
//! Such a function or type stands for whatever others put into it, so what it does with that reaches all of them.

use std::collections::HashSet;

use super::csharp_members::is_shown;
use super::csharp_platform::{is_nameless, OF_OBJECT};
use super::exposed::{Exposed, Link};
use super::*;
use crate::engine::facts::{name_in, of_values, BaseKind, Decl, DeclKind, List};
use crate::engine::tables::Item;

/// Whether code outside can find a member by its name: a public property or field, or a name of an enum.
pub(crate) fn is_found_by_name(facts: &FileFacts, decl: &Decl) -> bool {
    let hidden = Flags::PRIVATE | Flags::GUARDED | Flags::INTERNAL | Flags::REPLACED;
    let is_open = decl.kind == DeclKind::Variable && decl.flags.has(Flags::MEMBER) && !decl.flags.has(hidden);
    is_open && (!decl.flags.has(Flags::STATIC) || owner_kind(facts, decl) == Some(DeclKind::Enum))
}

fn owner_kind(facts: &FileFacts, decl: &Decl) -> Option<DeclKind> {
    facts.scopes[decl.scope].decl.map(|owner| facts.decls[owner].kind)
}

#[derive(Default)]
struct Found {
    shown: Vec<(ThingKey, UseId)>,
    links: Vec<(Link, ThingKey, ThingKey)>,
    known: HashSet<(Option<(Link, ThingKey)>, ThingKey)>,
}

impl Found {
    fn show(&mut self, types: Vec<ThingKey>, at: UseId) {
        let new = types.into_iter().filter(|ty| self.known.insert((None, *ty)));
        self.shown.extend(new.map(|ty| (ty, at)));
    }

    fn link(&mut self, link: Link, from: ThingKey, types: Vec<ThingKey>) {
        let new = types.into_iter().filter(|ty| self.known.insert((Some((link, from)), *ty)));
        self.links.extend(new.map(|ty| (link, from, ty)));
    }
}

impl<'g> Resolver<'g> {
    pub(crate) fn csharp_exposed(&self) -> Exposed {
        let mut found = Found::default();
        for (_, term) in self.facts.terms.iter() {
            match *term {
                Term::Call { callee, args } | Term::Construct(callee, args) => {
                    self.show_given(callee, args, &mut found)
                }
                Term::Applied { base, args } => self.show_named(base, args, &mut found),
                Term::Either(target, value) => self.show_set(target, value, &mut found),
                _ => {}
            }
        }
        for (id, decl) in self.facts.decls.iter() {
            self.show_declared(id, decl, &mut found);
        }
        let above = |base: &&Base| matches!(base.kind, BaseKind::Extends | BaseKind::Implements);
        for base in self.facts.bases.iter().filter(above) {
            let ty = self.eval_value(self.own(base.term)).unapplied();
            let own = self.type_key(self.file, base.of);
            own.into_iter().for_each(|own| found.link(Link::Extends, own, self.types_in(&ty)));
        }
        Exposed { shown: found.shown.into(), links: found.links.into() }
    }

    /// Whether a name belongs to a package that can look for names, or to one that nobody knows. Nothing for the project.
    fn is_package(&self, id: UseId) -> Option<bool> {
        let is_outside = matches!(self.resolve(id), Resolution::External | Resolution::Unresolved(_));
        is_outside.then(|| !self.csharp_is_nameless(id))
    }

    fn show_given(&self, callee: TermId, args: List, found: &mut Found) {
        let Some(id) = name_in(self.facts, callee) else { return };
        let Some(is_package) = self.is_package(id) else {
            for (function, value) in self.csharp_lost(id) {
                found.link(Link::Holds, function, self.types_behind(value));
            }
            return;
        };
        if is_package {
            self.facts.list(args).iter().for_each(|arg| found.show(self.types_behind(*arg), id));
            let Place::Member(of) = self.facts.uses[id].place else { return };
            if !OF_OBJECT.contains(&self.name_of(id)) && !matches!(self.eval(self.own(of)), Ty::TypeName(_)) {
                found.show(self.types_behind(of), id);
            }
        }
    }

    fn show_named(&self, base: TermId, args: List, found: &mut Found) {
        let args = self.facts.list(args);
        let named = || args.iter().flat_map(|arg| self.types_behind(*arg)).collect::<Vec<_>>();
        let Some(id) = name_in(self.facts, base) else {
            // `typeof(Box)` is a value that says everything about the type.
            if matches!(self.facts.terms[base], Term::BuiltIn(name) if self.facts.name(name) == Name::new("Type")) {
                name_in(self.facts, args[0]).into_iter().for_each(|at| found.show(named(), at));
            }
            return;
        };
        match self.is_package(id) {
            Some(true) => found.show(named(), id),
            Some(false) => {}
            None => {
                let all = self.items_behind(self.resolve(id)).into_iter().filter_map(|item| self.put_into(&item));
                all.for_each(|inside| found.link(Link::Holds, inside, named()));
            }
        }
    }

    fn show_set(&self, target: TermId, value: TermId, found: &mut Found) {
        // `bag["box"] = box`
        let target = if let Term::Element { of, .. } = self.facts.terms[target] { of } else { target };
        let Some(id) = name_in(self.facts, target) else { return };
        match self.is_package(id) {
            Some(true) => found.show(self.types_behind(value), id),
            Some(false) => {}
            None => {
                for item in self.items_behind(self.resolve(id)).into_iter().filter(|item| item.flags.has(Flags::MEMBER))
                {
                    let owner = self.type_key(item.symbol.file, of_values(item.container));
                    let owner = owner.filter(|_| self.csharp_hides(&self.type_of_item(item)));
                    owner.into_iter().for_each(|own| found.link(Link::Holds, own.of_name(), self.types_behind(value)));
                }
            }
        }
    }

    fn show_declared(&self, id: DeclId, decl: &Decl, found: &mut Found) {
        let is_member = decl.flags.has(Flags::MEMBER);
        let own = self.type_key(self.file, of_values(if is_member { decl.container } else { decl.path }));
        let (Some(own), Some(at)) = (own, self.facts.declaring_use(id)) else { return };
        if !is_member {
            if decl.kind == DeclKind::Class && self.is_run_outside(own) {
                found.show(vec![own], at);
            }
        } else if decl.kind == DeclKind::Function {
            let is_open = is_shown(decl.flags) && !decl.flags.has(Flags::INTERNAL);
            let Some(signature) = decl.signature.filter(|_| is_open) else { return };
            let types = || self.types_in(&Ty::Function(self.own(TermId::new(0)), signature, None));
            if owner_kind(self.facts, decl) == Some(DeclKind::Interface) {
                found.link(Link::Asks, own, types());
            } else if self.is_run_outside(own) {
                found.show(types(), at);
            }
        } else if is_found_by_name(self.facts, decl) {
            let ty = self.type_of_item(Item::own(self.file, self.facts, id));
            let inside = self.csharp_hides(&ty).then(|| own.of_name());
            found.link(Link::Holds, own, self.types_in(&ty).into_iter().chain(inside).collect());
        }
    }

    /// Whether a class extends one of a package, which can make values of it and run its methods: a controller, a page.
    pub(super) fn is_run_outside(&self, class: ThingKey) -> bool {
        let extended = self.bases(class).into_iter().filter(|base| base.kind == BaseKind::Extends);
        extended.into_iter().any(|base| match self.eval_value(base.written).unapplied() {
            Ty::Named { key, .. } => self.bounded(false, || self.is_run_outside(key)),
            Ty::Outside(origin) => !is_nameless(origin),
            _ => true,
        })
    }

    /// The types of the project that a value can have. A parameter that hides them stands for what the function is given.
    fn types_behind(&self, value: TermId) -> Vec<ThingKey> {
        let ty = self.eval_value(self.own(value));
        let mut found = self.types_in(&ty);
        if matches!(ty, Ty::Unknown) {
            // Whatever `Tuple.Create(box)` makes, the value is in there.
            let inside = self.inside_value(value).into_iter();
            self.bounded((), || found.extend(inside.flat_map(|part| self.types_behind(part))));
        }
        let Term::Name(id) = self.facts.terms[value] else { return found };
        let Resolution::Local(decl) = self.resolve(id) else { return found };
        if self.facts.decls[decl].flags.has(Flags::PARAMETER) && self.csharp_hides(&ty) {
            found.extend(self.inside_of(decl));
        }
        found
    }

    /// The values that one is made of.
    fn inside_value(&self, value: TermId) -> Vec<TermId> {
        match self.facts.terms[value] {
            Term::Call { callee, args } | Term::Construct(callee, args) => {
                let before = name_in(self.facts, callee).and_then(|id| match self.facts.uses[id].place {
                    Place::Member(of) => Some(of),
                    _ => None,
                });
                self.facts.list(args).iter().copied().chain(before).collect()
            }
            Term::OneOf(list) => self.facts.list(list).to_vec(),
            Term::Either(one, other) => vec![one, other],
            Term::Element { of, .. } | Term::Item { of, .. } | Term::Pointer(of) | Term::Dereference(of) => vec![of],
            _ => Vec::new(),
        }
    }

    /// What stands for whatever other code puts into a function, or into a type by its head or a type argument.
    pub(super) fn put_into(&self, item: &Item<'g>) -> Option<ThingKey> {
        let key = self.type_key(item.symbol.file, of_values(item.path))?;
        Some(if is_type(item.kind) { key.of_name() } else { key })
    }

    /// The same for the function or the type that declares a parameter.
    fn inside_of(&self, parameter: DeclId) -> Option<ThingKey> {
        let owner = self.facts.scopes[self.facts.decls[parameter].scope].decl?;
        self.put_into(&Item::own(self.file, self.facts, owner))
    }

    /// The types of the project in a type.
    fn types_in(&self, ty: &Ty<'g>) -> Vec<ThingKey> {
        let mut found = Vec::new();
        self.add_types(ty, &mut found);
        found
    }

    fn add_types(&self, ty: &Ty<'g>, found: &mut Vec<ThingKey>) {
        match ty {
            Ty::Named { kind: DeclKind::Namespace, .. } => {}
            Ty::Named { key, .. } | Ty::Inline(key, Some(_)) => found.push(*key),
            // `new { box }`
            Ty::Inline(key, None) => {
                found.push(*key);
                for (id, decl) in self.facts.decls.iter().filter(|(_, decl)| decl.flags.has(Flags::UNLISTED)) {
                    if self.type_key(self.file, decl.container) == Some(*key) {
                        let own = self.type_of_item(Item::own(self.file, self.facts, id));
                        self.bounded((), || self.add_types(&own, found));
                    }
                }
            }
            Ty::Applied(of, given) => {
                // The names of a tuple are gone when it runs.
                if !matches!(**of, Ty::Inline(_, None)) {
                    self.add_types(of, found);
                }
                given.iter().for_each(|ty| self.add_types(ty, found));
            }
            Ty::Sequence(of) | Ty::Pointer(of) | Ty::TypeName(of) => self.add_types(of, found),
            Ty::PerBuild(each) => each.iter().for_each(|ty| self.add_types(ty, found)),
            Ty::Parameter { symbol, .. } if symbol.file == self.file => {
                let own = self.facts.decl_with_stable(symbol.stable);
                found.extend(own.and_then(|own| self.inside_of(own)));
            }
            Ty::Function(place, id, _) => {
                let signature = place.signature(*id);
                for part in place.list(signature.params).chain(place.list(signature.results)) {
                    self.bounded((), || self.add_types(&self.eval_value(part), found));
                }
            }
            _ => {}
        }
    }
}
