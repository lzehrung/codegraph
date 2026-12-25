//! What belongs to an ECMAScript declaration besides its uses.

use super::parts::parts;
use super::renames::is_global;
use super::{Declared, DoubtKind, Purpose};
use crate::engine::facts::{is_inner, Decl, DeclId, DeclKind, FileFacts, Flags, Meaning, ScopeKind};
use crate::engine::generation::Generation;

/// Overloads and merged declarations, also in other modules, and whatever one token declares together.
pub(crate) fn twins(generation: &Generation, target: Declared, purpose: Purpose) -> Vec<Declared> {
    let Some(facts) = generation.facts(target.file) else { return Vec::new() };
    let decl = &facts.decls[target.decl];
    // `constructor(private store: Store)` declares a parameter and a field with one token.
    let same_token = facts.decls.iter().filter(|(_, other)| other.span == decl.span).map(|(id, _)| id);
    // `const Shape` and `type Shape` have uses of their own, and take a new name together.
    let same_name = match purpose {
        Purpose::Read => facts.namesakes(target.decl),
        Purpose::Rename => facts.same_name(target.decl),
    };
    let own = same_name.into_iter().chain(same_token).filter(|other| *other != target.decl);
    let mut others: Vec<_> = own.map(|other| Declared { decl: other, ..target }).collect();
    if !is_inner(decl) && !decl.flags.has(Flags::MEMBER) {
        others.extend(parts(generation, target).into_iter().filter(|part| part.file != target.file));
    }
    others
}

/// No key can stand for `#name`. Any other member has no proof: `keyof`, `Pick`, `object[key]`, mapped types and each
/// assignment to another type can depend on the name without spelling it, and `object[key]` reaches a `private` one from
/// everywhere.
pub(crate) fn unproven(facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    let scope = &facts.scopes[decl.scope];
    let is_member = decl.flags.has(Flags::MEMBER);
    // The compiler takes the types of elements from the namespace `JSX`, and elements call `React` by default.
    let is_jsx = |decl: &Decl| decl.kind == DeclKind::Namespace && facts.text(decl.name) == "JSX";
    let is_in_jsx = |around: DeclId| is_jsx(&facts.decls[around]);
    let is_constructor = decl.flags.has(Flags::METHOD) && name == "constructor";
    let is_react = name == "React" && !is_member && !decl.flags.has(Flags::LOCAL);
    if is_constructor || is_react || is_jsx(decl) || scope.decl.is_some_and(is_in_jsx) {
        return Some(DoubtKind::Fixed);
    }
    let is_of_namespace = scope.kind == ScopeKind::Namespace && decl.meaning.overlaps(Meaning::VALUE);
    if is_of_namespace || is_member && !name.starts_with('#') {
        return Some(DoubtKind::Member);
    }
    // The platform can declare more of a global type, `interface Window {}` for example.
    let is_mergeable = matches!(decl.kind, DeclKind::Interface | DeclKind::Namespace);
    (is_mergeable && is_global(facts, decl)).then_some(DoubtKind::Linked)
}
