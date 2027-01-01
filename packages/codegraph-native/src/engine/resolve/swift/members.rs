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
    /// Index every matching written path; the caller's imports and access
    /// decide visibility when looking up the actual member.
    fn swift_external_parts(&self, key: ThingKey) -> Option<Blocks> {
        let mut parts = Blocks::default();
        let bases = self.bases(key);
        let Some(head) = bases.iter().find(|b| b.kind == BaseKind::Adds) else { return Some(parts) };
        let Term::Name(id) = head.written.term() else { return Some(parts) };
        let name = head.written.name(id).name;
        for (index, (block, other)) in self.reader.adding(name).enumerate() {
            if index == MAX_BLOCKS { return None; }
            if block == key { continue; }
            if same_path(head.written, other) && matches!(self.eval_value(other), Ty::Unknown) {
                parts.each.push((block, Some(other.file())));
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
        for (i, (key, other)) in self.reader.adding(name).enumerate() {
            if i == MAX_BLOCKS { return None; }
            let Term::Name(word) = other.term() else { continue };
            if other.name(word).of.is_some() || !self.meaning(other, word).is_missing() { continue; }
            let here = self.reader.members(key, Meaning::VALUE, ask.name);
            names.found.extend(here.found.into_iter().filter(|found| {
                found.flags.has(Flags::STATIC) && !marks::in_arm(found.flags)
            }));
        }
        match self.swift_choose(&ask, names, false) {
            Said::Here(found) | Said::Perhaps(found) => Some(found),
            _ => None,
        }
    }

    /// A bare name has an instance only inside an instance member, including
    /// its local functions and closures. A default starts outside the member.
    fn swift_static_context(&self, id: UseId, of: &Ty<'g>) -> bool {
        let mut instance = false;
        for (_, scope) in self.facts.scopes_from(self.facts.uses[id].scope) {
            if scope.kind == ScopeKind::Type {
                // A nested type has no enclosing instance.
                let Some(Opening::MembersOf(receiver)) = scope.opening else { return true };
                return !instance || self.eval_value(self.own(receiver)).thing() != of.thing();
            }
            let Some(decl) = scope.decl else { continue };
            let flags = self.facts.decls[decl].flags;
            if flags.has(Flags::MEMBER) {
                if flags.has(Flags::STATIC) { return true; }
                instance = true;
            }
        }
        true
    }

    /// Only an implicit or explicit self has the bounds of the enclosing
    /// extension. Another value of the same nominal type need not have them.
    pub(super) fn swift_self_scope(&self, ask: &Ask) -> Option<ThingKey> {
        let each = &self.facts.uses[ask.id?];
        let (_, scope) = self.facts.scopes_from(each.scope).find(|(_, s)| s.kind == ScopeKind::Type)?;
        let Opening::MembersOf(this) = scope.opening? else { return None };
        let is_self = match each.place {
            Place::Bare => true,
            Place::Member(of) => of == this || matches!(self.facts.terms[of], Term::Cast(value) if value == this),
            _ => false,
        };
        is_self.then(|| ThingKey::new(self.unit, self.file, scope.container))
    }

    pub(crate) fn swift_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        if ask.scope == Some(ScopeKind::Head) && ask.usage != Usage::Type { return Said::No; }
        if let Ty::Module(Module::Directory(key)) = of {
            let Some(module) = self.swift_directory(ask.file, *key) else { return Said::No };
            return self.swift_top(ask, |name| name == module);
        }
        if let Ty::Module(Module::File(file)) = of {
            let Some(module) = self.swift_package(*file) else { return Said::No };
            return self.swift_top(ask, |name| name == module);
        }
        let value = of.clone().value().unapplied();
        let static_use = if ask.scope.is_some() {
            ask.id.map(|id| self.swift_static_context(id, &value))
        } else { Some(matches!(of, Ty::TypeName(_))) };
        let concrete = !matches!(value, Ty::Named { kind: DeclKind::Interface, .. });
        let mut names = Candidates::default();
        let search = Members { ask, static_use, concrete, receiver: &value };
        if let Err(why) = self.swift_members(&search, &value, &mut Vec::new(), &mut names) {
            return Said::Unread(why);
        }
        self.swift_choose(ask, names, true)
    }

    /// Every visible part, including extensions of an unindexed type, is
    /// one overload set. Only an identical signature hides a base member.
    fn swift_members(&self, search: &Members<'_, 'g>, of: &Ty<'g>, seen: &mut Vec<ThingKey>, names: &mut Candidates) -> Result<(), Reason> {
        let Some((key, _)) = of.thing() else { return Ok(()) };
        if seen.len() >= MAX_PARTS { return Err(Reason::TooFar); }
        if seen.contains(&key) { return Ok(()); }
        seen.push(key);
        let ask = search.ask;
        let parts = self.swift_parts(of).ok_or(Reason::TooFar)?;
        let owners = || std::iter::once(key).chain(parts.each.iter().map(|(part, _)| *part));
        let meaning = if ask.usage == Usage::Type { Meaning::TYPE } else { Meaning::VALUE };
        let first = names.found.len();
        for owner in owners() {
            let here = self.reader.members(owner, meaning, ask.name);
            names.is_open |= here.is_open;
            names.found.extend(here.found.into_iter().filter(|f| search.accepts(f) && self.swift_visible(ask, f)));
        }
        for &(part, _) in &parts.unknown {
            let here = self.reader.members(part, meaning, ask.name);
            if here.found.iter().any(|f| search.accepts(f) && self.swift_visible(ask, f)) { names.is_open = true; }
        }
        let own = names.found.len();
        if own > first && ask.usage == Usage::Type { return Ok(()); }
        for owner in owners() {
            for base in self.bases(owner) {
                if base.kind == BaseKind::Joins {
                    if self.swift_self_scope(ask) != Some(owner) { continue; }
                } else if base.kind != BaseKind::Extends { continue; }
                if matches!(base.written.term(), Term::Unknown) {
                    names.is_open = true;
                    continue;
                }
                let ty = self.eval_value(base.written).unapplied();
                self.bounded(Err(Reason::TooFar), || self.swift_members(search, &ty, seen, names))?;
            }
        }
        if first == own || names.found.len() - first < 2 { return Ok(()); }
        if own == names.found.len() && !names.found[first..].iter().any(|f| marks::requirement(f.flags)) {
            return Ok(());
        }
        if names.found.len() - first > MAX_PARTS { return Err(Reason::TooFar); }
        // The nearer declaration overrides the same signature. For a
        // protocol receiver the requirement, not the default body, is the
        // target. For a concrete receiver its implementation takes priority.
        let outranks = |i: usize, j: usize| {
            let (one, other) = (names.found[i], names.found[j]);
            let req = marks::requirement(one.flags);
            let other_req = marks::requirement(other.flags);
            if req != other_req { return req != search.concrete; }
            i < own && j >= own && !marks::constrained(one.flags) && !marks::in_arm(one.flags)
        };
        let mut hidden = Vec::new();
        for i in first..names.found.len() {
            let beats = |j| outranks(j, i) && self.swift_same_signature(names.found[i], names.found[j], search.receiver);
            if (first..names.found.len()).any(beats) { hidden.push(i); }
        }
        for i in hidden.into_iter().rev() { names.found.remove(i); }
        Ok(())
    }
}

struct Members<'a, 'g> {
    ask: &'a Ask,
    static_use: Option<bool>,
    concrete: bool,
    receiver: &'a Ty<'g>,
}

impl Members<'_, '_> {
    fn accepts(&self, item: &Found) -> bool {
        let ask = self.ask;
        if marks::generic(item.flags) { return ask.scope.is_some(); }
        if ask.usage == Usage::Type || ask.name == Name::new("init") { return true; }
        let Some(static_use) = self.static_use else { return true };
        if is_type(item.kind) { return ask.scope.is_some() || static_use; }
        // An unbound method can be named on the type as a function value.
        if ask.scope.is_none() && static_use && ask.usage == Usage::Read && item.kind == DeclKind::Function { return true; }
        static_use == (item.flags.has(Flags::STATIC) || marks::enum_case(item.flags))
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
