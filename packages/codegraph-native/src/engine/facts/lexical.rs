//! Answers bare names from the scopes of their own file, once, for every language.
//!
//! Runs after the whole file is read, because in most languages a use can stand before its declaration.

use std::collections::HashSet;

use super::*;
use crate::engine::name::HashedMap;

pub(super) fn link(
    facts: &mut FileFacts,
    bindings: &HashedMap<(ScopeId, Name), DeclId>,
    imports: &HashedMap<Name, ImportId>,
) {
    let open = open_names(facts);
    for index in 0..facts.uses.len() {
        let id = UseId::new(index);
        let (lexical, opened) = match facts.uses[id].place {
            Place::Bare => look_up(facts, bindings, imports, &open, &facts.uses[id]),
            Place::Label => (label(facts, &facts.uses[id]).map_or(Lexical::Free, Lexical::Local), None),
            _ => continue,
        };
        facts.uses[id].lexical = lexical;
        facts.uses[id].opened = opened;
    }
}

/// The names that no rule took, under each scope that they could be declared in: from the one around them up to the one
/// that a hoisted declaration would go to.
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

/// Labels have a namespace of their own that spans the whole function, also before the label.
fn label(facts: &FileFacts, wanted: &Use) -> Option<DeclId> {
    let function = function_scope(facts, wanted.scope);
    let mut labels = facts.decls.iter().filter(|(_, decl)| decl.kind == DeclKind::Label);
    let found = labels.find(|(_, decl)| decl.name == wanted.name && function_scope(facts, decl.scope) == function);
    found.map(|(id, _)| id)
}

fn function_scope(facts: &FileFacts, mut scope: ScopeId) -> ScopeId {
    while let (true, Some(parent)) = (facts.scopes[scope].kind != ScopeKind::Function, facts.scopes[scope].parent) {
        scope = parent;
    }
    scope
}

fn look_up(
    facts: &FileFacts,
    bindings: &HashedMap<(ScopeId, Name), DeclId>,
    imports: &HashedMap<Name, ImportId>,
    open: &HashSet<(ScopeId, Name)>,
    wanted: &Use,
) -> (Lexical, Option<ScopeId>) {
    let name = facts.name(wanted.name);
    let family = facts.language.family();
    let mut opened = None;
    let mut at = Some(wanted.scope);
    while let Some(scope) = at {
        let first = bindings.get(&(scope, name)).copied();
        let candidates = std::iter::successors(first, |id| facts.decls[*id].next);
        let mut found = None;
        for id in candidates.filter(|id| binds(family, &facts.decls[*id], wanted)) {
            // Overloads stand before the implementation they belong to.
            if !facts.decls[id].flags.has(Flags::SIGNATURE) {
                return (Lexical::Local(id), opened);
            }
            found = found.or(Some(id));
        }
        if let Some(id) = found {
            return (Lexical::Local(id), opened);
        }
        if facts.scopes[scope].opening.is_some() {
            opened = opened.or(Some(scope));
        }
        at = facts.scopes[scope].parent;
        let import = imports.get(&name).filter(|_| at.is_none());
        match import {
            Some(&import) => return (Lexical::Import(import), opened),
            None if !open.is_empty() && open.contains(&(scope, name)) => return (Lexical::Unsure, opened),
            None => {}
        }
    }
    (Lexical::Free, opened)
}

fn binds(family: Family, decl: &Decl, wanted: &Use) -> bool {
    match family {
        Family::Go => decl.visible_from <= wanted.span.start,
        Family::Ecma => decl.meaning.overlaps(wanted.usage.meaning(family)),
    }
}
