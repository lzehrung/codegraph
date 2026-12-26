//! What belongs to an ECMAScript declaration besides its uses.

use super::renames::is_global;
use super::DoubtKind;
use crate::engine::facts::{Decl, DeclId, DeclKind, FileFacts, Flags};

/// Names that the compiler or the platform looks for. What else needs a member says `members`.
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
    // The platform can declare more of a global type, `interface Window {}` for example.
    let is_mergeable = matches!(decl.kind, DeclKind::Interface | DeclKind::Namespace);
    (is_mergeable && is_global(facts, decl)).then_some(DoubtKind::Linked)
}
