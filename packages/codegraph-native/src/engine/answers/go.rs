//! What belongs to a Go declaration besides its uses.

use super::{Declared, DoubtKind, Purpose, Twins};
use crate::engine::facts::{is_own_file, Decl, DeclKind, FileFacts, Flags};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::tables::go_condition::{conditions_of, relation, BuildRelation};
use crate::engine::tables::FileId;

/// Declarations are paired where builds select exactly one, but an overlapping declaration makes the name uncertain.
pub(crate) fn twins(generation: &Generation, target: Declared, _: Purpose) -> Twins {
    let Some(facts) = generation.facts(target.file) else { return Twins::default() };
    let decl = &facts.decls[target.decl];
    // Each file may have its own init function; they do not declare a package name.
    let is_init = decl.kind == DeclKind::Function && !decl.flags.has(Flags::MEMBER) && facts.text(decl.name) == "init";
    if decl.flags.has(Flags::LOCAL) || decl.kind == DeclKind::Label || is_init {
        return Twins::default();
    }
    let conditions =
        |file: FileId, facts: &FileFacts| conditions_of(&generation.file(file).path, facts.build_tag.as_ref());
    let own = conditions(target.file, facts);
    let unit = generation.unit(target.file);
    let name = facts.name(decl.name);
    let mut paired = Vec::new();
    for file in generation.mentions().of([About::Name(name)]) {
        if generation.unit(file) != unit || (file != target.file && is_own_file(decl.container)) {
            continue;
        }
        let Some(other) = generation.facts(file) else { continue };
        let mut peers = other.declared_in(decl.container, name).filter(|&id| Declared { file, decl: id } != target);
        let Some(first) = peers.next() else { continue };
        let exact = |id| other.decls[id].stable == decl.stable;
        match relation(&own, &conditions(file, other)) {
            BuildRelation::Rival => return Twins { paired: Vec::new(), rival: Some(Declared { file, decl: first }) },
            BuildRelation::Paired => {
                if let Some(twin) = std::iter::once(first).chain(peers).find(|&id| exact(id)) {
                    paired.push(Declared { file, decl: twin });
                }
            }
            BuildRelation::Separate => {}
        }
    }
    Twins { paired, rival: None }
}

/// No form works out a name, but the language itself starts `main` and `init`. An interface of another module can need an
/// exported method, and nobody here knows which one: `suite.Run` of testify calls `SetupTest`. A struct converted to one of
/// another module, as in `image.Point(value)`, has to keep the names of its fields as well, which nothing here sees.
pub(crate) fn unproven(facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    if decl.flags.has(Flags::METHOD) && decl.flags.has(Flags::EXPORTED) {
        return Some(DoubtKind::Outside);
    }
    let name = facts.text(decl.name);
    let is_main = name == "main" && facts.package.is_some_and(|package| facts.text(package) == "main");
    let is_started = decl.kind == DeclKind::Function && !decl.flags.has(Flags::MEMBER) && (is_main || name == "init");
    is_started.then_some(DoubtKind::Fixed)
}
