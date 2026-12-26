//! What belongs to a Go declaration besides its uses.

use super::DoubtKind;
use crate::engine::facts::{Decl, DeclKind, FileFacts, Flags};

/// No form works out a name, but the language itself starts `main` and `init`. A method can also be there for an
/// interface of another module, which nobody here knows.
pub(crate) fn unproven(facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    let is_main = name == "main" && facts.package.is_some_and(|package| facts.text(package) == "main");
    let is_started = decl.kind == DeclKind::Function && !decl.flags.has(Flags::MEMBER) && (is_main || name == "init");
    is_started.then_some(DoubtKind::Fixed)
}
