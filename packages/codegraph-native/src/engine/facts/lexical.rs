//! Answers bare names from the scopes of their own file, once, for every language.
//!
//! Runs after the whole file is read, because in most languages a use can stand before its declaration.

use std::collections::{HashMap, HashSet};

use super::*;
use crate::engine::name::HashedMap;

/// The declarations of one name in one scope, linked in source order through `Decl::next`.
#[derive(Clone, Copy)]
pub(super) struct Chain {
    pub first: DeclId,
    pub last: DeclId,
}

pub(super) type Bindings = HashedMap<(ScopeId, Name), Chain>;

pub(super) type ImportBindings = HashedMap<(ScopeId, Name), ImportId>;

pub(super) fn link(facts: &mut FileFacts, bindings: &Bindings, imports: &ImportBindings) {
    for chain in bindings.values() {
        shorten(facts, chain.first);
    }
    let has_inner_imports = facts.imports.iter().any(|(_, import)| facts.scopes[import.scope].parent.is_some());
    let (open, labels, parts) = (open_names(facts), labels(facts), parts(facts));
    let linker = Linker { facts, bindings, imports, has_inner_imports, open, labels, parts };
    let found: Vec<_> = facts.uses.iter().map(|(_, each)| linker.answer(each)).collect();
    for ((lexical, opened), each) in found.into_iter().zip(facts.uses.as_mut_slice()) {
        if let (Lexical::Import(import), Usage::Write) = (lexical, each.usage) {
            // The name of an `import` is fixed, whatever a program tries.
            facts.imports[import].is_rebound = facts.imports[import].by_require;
        }
        each.lexical = lexical;
        each.opened = opened;
    }
}

/// Leaves out of a chain what no lookup can end at, because an earlier declaration always answers first. Otherwise each
/// use of a name would walk over all of its declarations, and a generated file can have thousands.
fn shorten(facts: &mut FileFacts, first: DeclId) {
    let family = facts.language.family();
    let start = &facts.decls[first];
    // The meanings that a declaration with a body answers, those that only an overload does, and the earliest offset.
    let (mut whole, mut overloaded, mut visible_from) = (start.meaning, start.meaning, start.visible_from);
    if start.flags.has(Flags::SIGNATURE) {
        whole = Meaning::NONE;
    }
    let mut last = first;
    let mut next = facts.decls[first].next;
    while let Some(id) = next {
        let decl = &facts.decls[id];
        next = decl.next;
        let is_reached = match family {
            Family::Go => decl.visible_from < visible_from,
            Family::Ecma if decl.flags.has(Flags::SIGNATURE) => !(whole | overloaded).covers(decl.meaning),
            Family::Ecma => !whole.covers(decl.meaning),
        };
        if !is_reached {
            continue;
        }
        visible_from = visible_from.min(decl.visible_from);
        overloaded = overloaded | decl.meaning;
        if !decl.flags.has(Flags::SIGNATURE) {
            whole = whole | decl.meaning;
        }
        facts.decls[last].next = Some(id);
        last = id;
    }
    facts.decls[last].next = None;
}

struct Linker<'f> {
    facts: &'f FileFacts,
    bindings: &'f Bindings,
    imports: &'f ImportBindings,
    has_inner_imports: bool,
    /// The names that no rule took, under each scope that they could be declared in: from the one around them up to
    /// the one that a hoisted declaration would go to.
    open: HashSet<(ScopeId, Name)>,
    /// Labels have a namespace of their own that spans the whole function, also before the label.
    labels: HashMap<(ScopeId, NameId), DeclId>,
    /// What a bare name in any block of an enum or a namespace can reach, by the path of both and the name.
    parts: HashMap<(TypePath, Name), Vec<DeclId>>,
}

fn open_names(facts: &FileFacts) -> HashSet<(ScopeId, Name)> {
    let mut open = HashSet::new();
    for (_, each) in facts.uses.iter().filter(|(_, each)| each.place == Place::Unplaced) {
        for (id, scope) in facts.scopes_from(each.scope) {
            open.insert((id, facts.name(each.name)));
            if !matches!(scope.kind, ScopeKind::Block | ScopeKind::Head) {
                break;
            }
        }
    }
    open
}

fn labels(facts: &FileFacts) -> HashMap<(ScopeId, NameId), DeclId> {
    let mut labels = HashMap::new();
    for (id, decl) in facts.decls.iter().filter(|(_, decl)| decl.kind == DeclKind::Label) {
        labels.entry((function_scope(facts, decl.scope), decl.name)).or_insert(id);
    }
    labels
}

fn parts(facts: &FileFacts) -> HashMap<(TypePath, Name), Vec<DeclId>> {
    let mut parts = HashMap::<_, Vec<_>>::new();
    for (id, decl) in facts.decls.iter() {
        if has_parts(facts, &facts.scopes[decl.scope]) {
            parts.entry((decl.container, facts.name(decl.name))).or_default().push(id);
        }
    }
    parts
}

fn has_parts(facts: &FileFacts, scope: &Scope) -> bool {
    scope.kind == ScopeKind::Namespace || scope.decl.is_some_and(|decl| facts.decls[decl].kind == DeclKind::Enum)
}

fn function_scope(facts: &FileFacts, mut scope: ScopeId) -> ScopeId {
    while let (true, Some(parent)) = (facts.scopes[scope].kind != ScopeKind::Function, facts.scopes[scope].parent) {
        scope = parent;
    }
    scope
}

impl Linker<'_> {
    /// What the file itself says about a use, and the innermost open scope on the way to it.
    fn answer(&self, wanted: &Use) -> (Lexical, Option<ScopeId>) {
        match wanted.place {
            Place::Bare => self.look_up(wanted),
            // The key of a Go literal is an ordinary expression if the type, which can stand in another file, is a map.
            Place::Key(_) if self.facts.language.family() == Family::Go => self.look_up(wanted),
            Place::Label => {
                let label = self.labels.get(&(function_scope(self.facts, wanted.scope), wanted.name));
                (label.map_or(Lexical::Free, |label| Lexical::Local(*label)), None)
            }
            _ => (Lexical::Free, None),
        }
    }

    fn look_up(&self, wanted: &Use) -> (Lexical, Option<ScopeId>) {
        let facts = self.facts;
        let name = facts.name(wanted.name);
        let family = facts.language.family();
        let mut opened = None;
        let mut at = Some(wanted.scope);
        while let Some(scope) = at {
            let first = self.bindings.get(&(scope, name)).map(|chain| chain.first);
            let candidates = std::iter::successors(first, |id| facts.decls[*id].next);
            let mut found = None;
            for id in candidates.filter(|id| binds(family, &facts.decls[*id], wanted)) {
                // Overloads stand before the implementation they belong to.
                if !facts.decls[id].flags.has(Flags::SIGNATURE) {
                    return (Lexical::Local(id), opened);
                }
                found = found.or(Some(id));
            }
            let elsewhere = || self.in_other_part(&facts.scopes[scope], name, wanted);
            if let Some(id) = found.or_else(elsewhere) {
                return (Lexical::Local(id), opened);
            }
            if facts.scopes[scope].opening.is_some() {
                opened = opened.or(Some(scope));
            }
            at = facts.scopes[scope].parent;
            let can_import = at.is_none() || self.has_inner_imports;
            let import = if can_import { self.imports.get(&(scope, name)) } else { None };
            match import {
                Some(&import) => return (Lexical::Import(import), opened),
                None if !self.open.is_empty() && self.open.contains(&(scope, name)) => {
                    return (Lexical::Unsure, opened);
                }
                None => {}
            }
        }
        (Lexical::Free, opened)
    }
}

impl Linker<'_> {
    fn in_other_part(&self, scope: &Scope, name: Name, wanted: &Use) -> Option<DeclId> {
        if self.parts.is_empty() || !has_parts(self.facts, scope) {
            return None;
        }
        let candidates = self.parts.get(&(scope.container, name)).into_iter().flatten().copied();
        let family = self.facts.language.family();
        candidates.map(|id| self.facts.meant(id)).find(|id| binds(family, &self.facts.decls[*id], wanted))
    }
}

fn binds(family: Family, decl: &Decl, wanted: &Use) -> bool {
    match family {
        Family::Go => decl.visible_from <= wanted.span.start,
        Family::Ecma => decl.meaning.overlaps(wanted.usage.meaning(family)),
    }
}
