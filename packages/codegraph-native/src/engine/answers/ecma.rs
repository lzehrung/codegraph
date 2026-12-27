//! What belongs to an ECMAScript declaration besides its uses.

use super::renames::is_global;
use super::DoubtKind;
use crate::engine::facts::{Decl, DeclId, DeclKind, FileFacts, Flags, Language};
use crate::engine::generation::Generation;

/// The types that the compiler takes from the namespace `JSX`.
const JSX_TYPES: [&str; 9] = [
    "Element",
    "ElementAttributesProperty",
    "ElementChildrenAttribute",
    "ElementClass",
    "ElementType",
    "IntrinsicAttributes",
    "IntrinsicClassAttributes",
    "IntrinsicElements",
    "LibraryManagedAttributes",
];

/// Names that the compiler or the platform looks for. What else needs a member says `members`.
pub(crate) fn unproven(generation: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    let scope = &facts.scopes[decl.scope];
    let is_member = decl.flags.has(Flags::MEMBER);
    let is_jsx = |decl: &Decl| decl.kind == DeclKind::Namespace && facts.text(decl.name) == "JSX";
    let is_in_jsx = |around: DeclId| is_jsx(&facts.decls[around]) && JSX_TYPES.contains(&name);
    let is_constructor = decl.flags.has(Flags::METHOD) && name == "constructor";
    // Elements call `React` by default, or what a config says. Only some files can hold one that sees a local name.
    let is_react = name == "React" && !is_member;
    let is_seen = !decl.flags.has(Flags::LOCAL) || facts.language != Language::TypeScript;
    let is_called = is_seen && (is_react || generation.reader().is_factory(facts.name(decl.name), is_member));
    if is_constructor || is_called || is_jsx(decl) || scope.decl.is_some_and(is_in_jsx) {
        return Some(DoubtKind::Fixed);
    }
    // The platform can declare more of a global type, `interface Window {}` for example.
    let is_mergeable = matches!(decl.kind, DeclKind::Interface | DeclKind::Namespace);
    (is_mergeable && is_global(facts, decl)).then_some(DoubtKind::Linked)
}
