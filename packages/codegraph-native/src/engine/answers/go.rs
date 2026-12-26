//! What belongs to a Go declaration besides its uses.

use super::{Declared, DoubtKind, Purpose};
use crate::engine::facts::{Decl, DeclKind, FileFacts, Flags};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::tables::go_condition::{are_opposite, conditions_of};
use crate::engine::tables::FileId;

/// The declarations for the builds that exclude this one.
pub(crate) fn twins(generation: &Generation, target: Declared, _: Purpose) -> Vec<Declared> {
    let Some(facts) = generation.facts(target.file) else { return Vec::new() };
    let decl = &facts.decls[target.decl];
    let conditions =
        |file: FileId, facts: &FileFacts| conditions_of(&generation.file(file).path, facts.build_tag.as_ref());
    let own = conditions(target.file, facts);
    if own.is_empty() || decl.flags.has(Flags::LOCAL) {
        return Vec::new();
    }
    let unit = generation.unit(target.file);
    let named = generation.mentions().of([About::Name(facts.name(decl.name))]).into_iter();
    let others = named.filter(|file| *file != target.file && generation.unit(*file) == unit);
    let twin = others.filter_map(|file| {
        let other = generation.facts(file)?;
        let twin = other.decl_with_stable(decl.stable)?;
        are_opposite(&own, &conditions(file, other)).then_some(Declared { file, decl: twin })
    });
    twin.collect()
}

/// No form works out a name, but the language itself starts `main` and `init`. A method can also be there for an
/// interface of another module, which nobody here knows.
pub(crate) fn unproven(facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    let is_main = name == "main" && facts.package.is_some_and(|package| facts.text(package) == "main");
    let is_started = decl.kind == DeclKind::Function && !decl.flags.has(Flags::MEMBER) && (is_main || name == "init");
    is_started.then_some(DoubtKind::Fixed)
}
