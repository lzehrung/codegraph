//! The member of a concrete receiver comes from its own declarations first.
//! On a protocol a requirement precedes the default body in an extension.
use super::*;

impl<'g> Resolver<'g> {
    pub(super) fn swift_parts(&self, of: &Ty<'g>) -> Option<Rc<Blocks>> {
        let identity = of.thing()?;
        let cache = &self.memory.swift.parts;
        if let Some(known) = cache.borrow().get(&identity) { return Some(known.clone()); }
        let parts = if identity.1.is_some() {
            self.blocks_of(of)?
        } else {
            self.swift_external_parts(identity.0)?
        };
        let parts = Rc::new(parts);
        cache.borrow_mut().insert(identity, parts.clone());
        Some(parts)
    }

    /// A file may extend a platform type whose declaration is unavailable.
    /// Only compare siblings with the same written path in the same module.
    fn swift_external_parts(&self, key: ThingKey) -> Option<Blocks> {
        let mut parts = Blocks::default();
        let bases = self.bases(key);
        let Some(head) = bases.iter().find(|b| b.kind == BaseKind::Adds) else { return Some(parts) };
        let Term::Name(id) = head.written.term() else { return Some(parts) };
        let name = head.written.name(id).name;
        let package = self.swift_package(head.written.file());
        for (index, (block, other)) in self.reader.adding(name).enumerate() {
            if index == MAX_BLOCKS { return None; }
            if block == key || self.swift_package(other.file()) != package { continue; }
            if same_path(head.written, other) && matches!(self.eval_value(other), Ty::Unknown) {
                parts.unknown.push((block, Some(other.file())));
            }
        }
        Some(parts)
    }

    /// The library itself is not indexed. An extension in the current module
    /// can still suggest a static member, unless a declaration owns the name.
    pub(super) fn swift_static(&self, id: UseId, of: TermId) -> Option<Resolution> {
        let Term::Name(head) = self.facts.terms[of] else { return None };
        if !matches!(self.facts.uses[head].place, Place::Bare) || !self.resolve(head).is_missing() { return None; }
        let name = self.name_of(head);
        let ask = Ask { file: self.file, id: Some(id), name: self.name_of(id), usage: self.facts.uses[id].usage, scope: None };
        let mut names = Candidates::default();
        let module = self.swift_package(self.file)?;
        for (i, (key, other)) in self.reader.adding(name).enumerate() {
            if i == MAX_BLOCKS { return None; }
            if self.swift_package(other.file()) != Some(module) { continue; }
            let Term::Name(word) = other.term() else { continue };
            if other.name(word).of.is_some() || !self.meaning(other, word).is_missing() { continue; }
            let here = self.reader.members(key, Meaning::VALUE, ask.name);
            names.found.extend(here.found.into_iter().filter(|found| {
                found.flags.has(Flags::STATIC) && !marks::in_arm(found.flags)
            }));
        }
        match self.swift_choose(&ask, names, true, None) {
            Said::Here(found) | Said::Perhaps(found) => Some(found),
            _ => None,
        }
    }

    fn requirements(&self, key: ThingKey) -> Option<Vec<Name>> {
        let mut requirements = Vec::new();
        for base in self.bases(key).into_iter().filter(|b| b.kind == BaseKind::Implements) {
            let Term::BuiltIn(name) = base.written.term() else { return None };
            requirements.push(base.written.spelling(name));
        }
        Some(requirements)
    }

    /// Only a call through this very receiver has the guarantees of the
    /// enclosing extension. Require a unique most-specific applicable body.
    pub(super) fn swift_specialized(&self, ask: &Ask, key: ThingKey, options: &[Found]) -> Option<Symbol> {
        if options.len() > MAX_PARTS || !options.iter().any(|f| marks::constrained(f.flags)) { return None; }
        let each = &self.facts.uses[ask.id?];
        let (_, owner) = self.facts.scopes_from(each.scope).find(|(_, scope)| scope.kind == ScopeKind::Type)?;
        let Some(Opening::MembersOf(this)) = owner.opening else { return None };
        // An inherited protocol can have its own constraints on associated
        // types. Its unconstrained implementation is not a proven default.
        if self.eval_value(self.own(this)).thing()?.0 != key { return None; }
        if let Place::Member(of) = each.place {
            if of != this && !matches!(self.facts.terms[of], Term::Cast(value) if value == this) { return None; }
        } else if each.place != Place::Bare { return None; }
        let held = self.requirements(ThingKey::new(self.unit, self.file, owner.container))?;
        let mut viable = Vec::new();
        for option in options {
            let item = self.item_of(option.symbol)?;
            let needs = if marks::constrained(item.flags) {
                let required = self.requirements(ThingKey::new(self.unit, item.symbol.file, item.container))?;
                if required.is_empty() { return None; }
                required
            } else { Vec::new() };
            if needs.iter().all(|name| held.contains(name)) { viable.push((item.symbol, needs)); }
        }
        let mut best = viable.iter().filter(|(_, needs)| viable.iter().all(|(_, other)| other.iter().all(|c| needs.contains(c))));
        let (winner, _) = best.next()?;
        best.next().is_none().then_some(*winner)
    }

    pub(crate) fn swift_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        // A nested extension sees the outer type parameters in its head,
        // but it has no outer instance to supply an unqualified property.
        if ask.scope == Some(ScopeKind::Head) && ask.usage != Usage::Type { return Said::No; }
        if let Ty::Module(Module::Directory(key)) = of {
            let Some(module) = self.swift_directory(ask.file, *key) else { return Said::No };
            return self.swift_top(ask, |name| name == module);
        }
        if let Ty::Module(Module::File(file)) = of {
            let Some(module) = self.swift_package(*file) else { return Said::No };
            return self.swift_top(ask, |name| name == module);
        }
        let static_use = matches!(of, Ty::TypeName(_)) && ask.scope.is_none();
        let value = of.clone().value().unapplied();
        let concrete = !matches!(value, Ty::Named { kind: DeclKind::Interface, .. });
        self.swift_member(ask, &value, static_use, concrete, &mut Vec::new())
    }

    fn swift_member(&self, ask: &Ask, of: &Ty<'g>, static_use: bool, concrete: bool, seen: &mut Vec<ThingKey>) -> Said {
        let Some((key, _)) = of.thing() else { return Said::No };
        if seen.len() >= MAX_PARTS { return Said::Unread(Reason::TooFar); }
        if seen.contains(&key) { return Said::No; }
        seen.push(key);
        let Some(parts) = self.swift_parts(of) else { return Said::Unread(Reason::TooFar) };
        let owners = || std::iter::once(key).chain(parts.each.iter().map(|(part, _)| *part));
        let meaning = if ask.usage == Usage::Type { Meaning::TYPE } else { Meaning::VALUE };
        let mut names = Candidates::default();
        for owner in owners() {
            let here = self.reader.members(owner, meaning, ask.name);
            names.is_open |= here.is_open;
            names.found.extend(here.found);
        }
        names.found.retain(|item| {
            if marks::generic(item.flags) { return ask.scope.is_some(); }
            if ask.scope.is_some() || ask.usage == Usage::Type { return true; }
            if is_type(item.kind) { return static_use; }
            if ask.name == Name::new("init") { return true; }
            if static_use && ask.usage == Usage::Read && item.kind == DeclKind::Function { return true; }
            static_use == (item.flags.has(Flags::STATIC) || marks::enum_case(item.flags))
        });
        let chosen = self.swift_choose(ask, names, concrete, Some(key));
        // A declaration we could not read might override a visible base member.
        if matches!(chosen, Said::Unread(_)) && !self.reader.is_trusting { return chosen; }
        let requirement = |said| match said {
            Said::Here(found) => self.item_behind(found).is_some_and(|item| marks::requirement(item.flags)),
            _ => false,
        };
        let own = matches!(chosen, Said::Here(_) | Said::Perhaps(_));
        let method = |said| match said {
            Said::Here(found) => self.item_behind(found).is_some_and(|item| item.kind == DeclKind::Function),
            _ => false,
        };
        let seek_field = ask.usage == Usage::Read && method(chosen);
        let seek_method = matches!(ask.usage, Usage::Call(_)) && matches!(chosen, Said::Here(found)
            if self.item_behind(found).is_some_and(|item| item.kind == DeclKind::Variable)
                && !matches!(self.type_of(found), Ty::Function(..)));
        if own && !seek_field && !seek_method && (concrete || requirement(chosen)) { return chosen; }
        if !parts.unknown.is_empty() {
            let mut siblings = Candidates::default();
            for &(part, _) in &parts.unknown {
                let here = self.reader.members(part, meaning, ask.name);
                siblings.found.extend(here.found);
            }
            // Inside the extension, `self` has exactly the extended type.
            // An unambiguous call on that receiver can use a sibling with
            // the same written requirements (or a subset). A possible
            // competing overload with a different bound still blocks it.
            let on_self = || {
                let each = &self.facts.uses[ask.id?];
                let (_, scope) = self.facts.scopes_from(each.scope).find(|(_, s)| s.kind == ScopeKind::Type)?;
                let Some(Opening::MembersOf(this)) = scope.opening else { return None };
                let receiver = match each.place {
                    Place::Bare => this,
                    Place::Member(of) if matches!(self.facts.terms[of], Term::Cast(inner) if inner == this) => this,
                    _ => return None,
                };
                self.eval_value(self.own(receiver)).thing()
            };
            let external = matches!(on_self(), Some((owner, None)) if owner == key);
            let unique = siblings.found.len() == 1 && !siblings.is_open;
            let possible = self.swift_choose(ask, siblings, concrete, Some(key));
            match possible {
                Said::Here(found) if !own && external && unique && matches!(ask.usage, Usage::Call(_)) => return Said::Here(found),
                Said::Here(found) | Said::Perhaps(found) if !own => return Said::Perhaps(found),
                Said::No => {}
                _ => return Said::Unread(Reason::IncompleteUnit),
            }
        }
        let mut above = Vec::new();
        for owner in owners() {
            for base in self.bases(owner) {
                if base.kind == BaseKind::Joins {
                    let here = ask.id.is_some_and(|id| {
                        let each = &self.facts.uses[id];
                        self.facts.scopes_from(each.scope).any(|(_, scope)| {
                            ThingKey::new(self.unit, self.file, scope.container) == owner
                                && scope.kind == ScopeKind::Type
                                && (each.place == Place::Bare || matches!((each.place, scope.opening),
                                    (Place::Member(of), Some(Opening::MembersOf(this)))
                                        if matches!(self.facts.terms[of], Term::Cast(value) if value == this)))
                        })
                    });
                    if !here { continue; }
                } else if base.kind != BaseKind::Extends { continue; }
                if matches!(base.written.term(), Term::Unknown) {
                    above.push(Said::Unread(Reason::IncompleteUnit));
                    continue;
                }
                let ty = self.eval_value(base.written);
                let next = self.bounded(Said::Unread(Reason::TooFar), || self.swift_member(ask, &ty, static_use, concrete, seen));
                if !matches!(next, Said::No) { above.push(next); }
            }
        }
        let inherited = self.equals(above.into_iter());
        if requirement(inherited) && !concrete { return inherited; }
        if seek_field && matches!(inherited, Said::Here(_)) && !method(inherited) { return inherited; }
        if seek_method && method(inherited) { return inherited; }
        if own { return chosen; }
        if !matches!(inherited, Said::No) { return inherited; }
        chosen
    }
}

fn same_path(mut left: Written, mut right: Written) -> bool {
    for _ in 0..MAX_PARTS {
        let (Term::Name(one), Term::Name(two)) = (left.term(), right.term()) else { return false };
        let (one, two) = (left.name(one), right.name(two));
        if one.name != two.name { return false; }
        match (one.of, two.of) {
            (Some(a), Some(b)) => (left, right) = (left.at(a), right.at(b)),
            (None, None) => return true,
            _ => return false,
        }
    }
    false
}
