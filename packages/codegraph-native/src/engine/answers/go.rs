//! What belongs to a Go declaration besides its uses.

use super::DoubtKind;
use crate::engine::facts::{Decl, DeclKind, FileFacts, Flags};
use crate::engine::generation::Generation;

/// No form works out a name, but the language itself starts `main` and `init`. An interface of another module can need an
/// exported method, and nobody here knows which one: `suite.Run` of testify calls `SetupTest`. A struct converted to one of
/// another module, as in `image.Point(value)`, has to keep the names of its fields as well, which nothing here sees.
pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    if decl.flags.has(Flags::METHOD) && decl.flags.has(Flags::EXPORTED) {
        return Some(DoubtKind::Outside);
    }
    let name = facts.text(decl.name);
    let is_main = name == "main" && facts.package.is_some_and(|package| facts.text(package) == "main");
    let is_started = decl.kind == DeclKind::Function && !decl.flags.has(Flags::MEMBER) && (is_main || name == "init");
    is_started.then_some(DoubtKind::Fixed)
}
