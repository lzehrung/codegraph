//! Swift lookup uses one search for bare names and explicit selections. The
//! caller's module, not the number of files with a spelling, sets visibility.
mod calls;
mod members;
mod package;
mod values;

use super::*;
use crate::engine::facts::{flags::swift as marks, name_in, path_of, ROOT_PATH};
use crate::engine::tables::{Candidates, Item};

#[derive(Default)]
pub(crate) struct Memory {
    packages: package::Packages,
    calls: OnceCell<HashedMap<calls::Callee, TermId>>,
    locals: OnceCell<HashedMap<(ScopeId, Name), Vec<DeclId>>>,
    parts: RefCell<HashedMap<(ThingKey, Option<Symbol>), Rc<Blocks>>>,
    imports: RefCell<HashedMap<FileId, Rc<Vec<(Name, Option<Name>)>>>>,
}

impl<'g> Resolver<'g> {

    /// `import struct Kit.A` brings only A. An exported import is visible in
    /// every file importing this module, including through a chain of exports.
    fn swift_visible_modules(&self, file: FileId) -> Rc<Vec<(Name, Option<Name>)>> {
        let cache = &self.memory.swift.imports;
        if let Some(known) = cache.borrow().get(&file) { return known.clone(); }
        let mut imports = Vec::new();
        for item in self.reader.imports(file) {
            if item.kind == ImportKind::Around { continue; }
            let name = if let ImportKind::Named(name) = item.kind { Some(name) } else { None };
            let module = Name::new(&item.from);
            imports.push((module, name));
        }
        let mut next = 0;
        while let Some(&(module, only)) = imports.get(next) {
            if next == MAX_STEPS as usize { break; }
            next += 1;
            if only.is_some() { continue; }
            let key = ThingKey::new(self.unit, file, path_of(ROOT_PATH, module));
            for base in self.reader.bases(key).filter(|b| b.kind == BaseKind::Forwards) {
                let Term::Name(id) = base.written.term() else { continue };
                let pair = (base.written.name(id).name, None);
                if !imports.contains(&pair) { imports.push(pair); }
            }
        }
        let visible = Rc::new(imports);
        cache.borrow_mut().insert(file, visible.clone());
        visible
    }

    fn swift_visible(&self, ask: &Ask, found: &Found) -> bool {
        let flags = found.flags;
        let file = found.symbol.file;
        if file == ask.file {
            if !flags.has(Flags::PRIVATE) || !flags.has(Flags::MEMBER) || marks::file_private(flags) { return true; }
            let Some(id) = ask.id else { return false };
            let Some(item) = self.item_of(found.symbol) else { return false };
            let inside = self.facts.scopes_from(self.facts.uses[id].scope);
            return inside.filter(|(_, scope)| scope.kind == ScopeKind::Type).any(|(_, scope)| {
                if scope.container == item.container { return true; }
                let Some(Opening::MembersOf(receiver)) = scope.opening else { return false };
                let owner = self.eval_value(self.own(receiver));
                let Some((key, _)) = owner.thing() else { return false };
                let holder = ThingKey::new(self.unit, file, item.container);
                key == holder || self.swift_parts(&owner).is_some_and(|parts| parts.each.iter().any(|(key, _)| *key == holder))
            });
        }
        if flags.has(Flags::PRIVATE) { return false; }
        let Some(package) = self.swift_package(file) else { return false };
        if Some(package) == self.swift_package(ask.file) { return true; }
        flags.has(Flags::EXPORTED) && self.swift_visible_modules(ask.file).iter().any(|(name, _)| *name == package)
    }

    fn swift_top(&self, ask: &Ask, package: impl Fn(Name) -> bool) -> Said {
        let meaning = if ask.usage == Usage::Type { Meaning::TYPE } else { Meaning::VALUE };
        let mut names = self.reader.names(self.unit, meaning, ask.name);
        names.found.retain(|found| self.swift_package(found.symbol.file).is_some_and(&package));
        self.swift_choose(ask, names, false)
    }

    pub(crate) fn swift_module(&self, ask: &Ask) -> Said {
        let Some(own) = self.swift_package(ask.file) else { return Said::Unread(Reason::IncompleteUnit) };
        let found = self.swift_top(ask, |module| module == own);
        if matches!(found, Said::No) && own == ask.name {
            return Said::Here(Resolution::Module(Module::File(ask.file)));
        }
        found
    }

    pub(crate) fn swift_imports(&self, ask: &Ask) -> Said {
        let imports = self.swift_visible_modules(ask.file);
        if imports.is_empty() { return Said::No; }
        let visible = |module| imports.iter().any(|&(m, only)| m == module && only.is_none_or(|name| name == ask.name));
        let found = self.swift_top(ask, visible);
        if matches!(found, Said::No) && imports.iter().any(|&(module, only)| {
            module == ask.name && (only.is_none() || ask.usage == Usage::Qualifier)
        }) {
            if let Some(module) = self.swift_module_named(ask.file, ask.name) {
                return Said::Here(Resolution::Module(module));
            }
        }
        found
    }

    /// A shared build arm or the body of the same constrained extension
    /// can inform a choice between rivals, never the text of a where clause.
    fn swift_certain(&self, ask: &Ask, item: Item<'g>) -> bool {
        if !marks::in_arm(item.flags) && !marks::constrained(item.flags) { return true; }
        let Some(id) = ask.id.filter(|_| item.symbol.file == self.file) else { return false };
        let each = &self.facts.uses[id];
        if marks::in_arm(item.flags) {
            let at = self.facts.conditions_at((each.scope, each.span.start));
            if !item.conditions().iter().all(|test| at.contains(test)) { return false; }
        }
        !marks::constrained(item.flags) || self.facts.scopes_from(each.scope).any(|(_, scope)| scope.container == item.container)
    }

    fn swift_choose(&self, ask: &Ask, mut names: Candidates, members: bool) -> Said {
        let all = &mut names.found;
        if !members { all.retain(|found| self.swift_visible(ask, found)); }
        if names.is_open && !self.reader.is_trusting { return Said::Unread(Reason::IncompleteUnit); }
        if matches!(ask.usage, Usage::Call(_)) {
            if let Some(call) = ask.id.and_then(|id| self.swift_call(calls::Callee::Name(id))) {
                self.swift_matching(call, all);
            }
        } else if ask.usage != Usage::Type && all.iter().any(|f| f.kind == DeclKind::Variable) {
            all.retain(|f| f.kind == DeclKind::Variable);
        }
        if all.len() > 1 && all.iter().all(|f| marks::in_arm(f.flags)) {
            let same_arm = |f: &Found| self.item_of(f.symbol).is_some_and(|item| self.swift_certain(ask, item));
            if all.iter().any(same_arm) { all.retain(same_arm); }
        }
        if members && all.len() > 1 && all.iter().all(|f| f.kind == DeclKind::Function) {
            if let Some(id) = ask.id {
                if let Some(best) = self.swift_exact(id, all) { all.retain(|f| f.symbol == best); }
            }
        }
        if members && all.len() > 1 && self.reader.is_trusting {
            // This choice is only a hint. The first pass kept every rival
            // for reference and rename coverage, including conditional ones.
            // Within a constrained implementation prefer its own members;
            // otherwise prefer the unconditional overload, if there is one.
            let local = |f: &&Found| {
                marks::constrained(f.flags) && self.item_of(f.symbol).is_some_and(|item| self.swift_certain(ask, item))
            };
            if let Some(hint) = ask.id.and_then(|id| self.swift_result_hint(id, all)) {
                return Said::Here(self.found(&hint));
            }
            let hint = all.iter().find(local)
                .or_else(|| all.iter().find(|f| !marks::constrained(f.flags))).unwrap_or(&all[0]);
            return Said::Here(self.found(hint));
        }
        let [found] = all.as_slice() else { return self.said(&names) };
        // An overload added under a build flag can wrap an imported function
        // of the same shape. Do not turn the forwarding call into recursion.
        if marks::in_arm(found.flags) && found.symbol.file == self.file && matches!(ask.usage, Usage::Call(_)) {
            if let Some(id) = ask.id {
                let mut scopes = self.facts.scopes_from(self.facts.uses[id].scope);
                if scopes.any(|(_, scope)| scope.decl.is_some_and(|id| self.facts.decls[id].stable == found.symbol.stable)) {
                    return Said::Missed(Reason::BuildVariants);
                }
            }
        }
        let result = self.found(found);
        // A unique self call keeps its declaration. On another receiver
        // there is no evidence that its generic bounds permit this member.
        let unproven_receiver = marks::constrained(found.flags) && self.swift_self_scope(ask).is_none();
        if unproven_receiver { return Said::Perhaps(result); }
        if marks::in_arm(found.flags) && !self.item_of(found.symbol).is_some_and(|item| self.swift_certain(ask, item)) {
            return Said::Perhaps(result);
        }
        Said::Here(result)
    }
}
