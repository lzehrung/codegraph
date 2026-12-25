//! Answers bare names from the scopes of their own file, once, for every language.
//!
//! Runs after the whole file is read, because in most languages a use can stand before its declaration.

use super::*;
use crate::engine::name::HashedMap;

pub(super) fn link(
    facts: &mut FileFacts,
    bindings: &HashedMap<(ScopeId, Name), DeclId>,
    imports: &HashedMap<Name, ImportId>,
) {
    for index in 0..facts.uses.len() {
        let id = UseId::new(index);
        let (lexical, opened) = match facts.uses[id].place {
            Place::Bare => look_up(facts, bindings, imports, &facts.uses[id]),
            Place::Label => (label(facts, &facts.uses[id]).map_or(Lexical::Free, Lexical::Local), None),
            _ => continue,
        };
        facts.uses[id].lexical = lexical;
        facts.uses[id].opened = opened;
    }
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
    wanted: &Use,
) -> (Lexical, Option<ScopeId>) {
    let name = facts.name(wanted.name);
    let family = facts.language.family();
    let mut opened = None;
    let mut at = Some(wanted.scope);
    while let Some(scope) = at {
        let mut candidate = bindings.get(&(scope, name)).copied();
        while let Some(id) = candidate {
            if binds(family, &facts.decls[id], wanted) {
                return (Lexical::Local(id), opened);
            }
            candidate = facts.decls[id].next;
        }
        if facts.scopes[scope].opening.is_some() {
            opened = opened.or(Some(scope));
        }
        at = facts.scopes[scope].parent;
    }
    let import = imports.get(&name).map_or(Lexical::Free, |&id| Lexical::Import(id));
    (import, opened)
}

fn binds(family: Family, decl: &Decl, wanted: &Use) -> bool {
    match family {
        Family::Go => decl.visible_from <= wanted.span.start,
        Family::Ecma => ecma::names_kind(wanted.usage, decl.kind, decl.flags),
    }
}
