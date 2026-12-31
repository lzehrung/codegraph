//! What belongs to a Terraform declaration besides its uses.

use std::collections::HashSet;

use super::new_names::uses_of;
use super::{Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::flags::terraform as marks;
use crate::engine::facts::terraform::values::ANY;
use crate::engine::facts::{terraform, Decl, Term, Typing, Usage};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::terraform::module_with_values;
use crate::engine::resolve::ImportTarget;
use crate::engine::tables::FileId;

/// The label of a `dynamic` block is the name of the block that it makes, which only the provider knows.
pub(crate) fn unproven(decl: &Decl) -> Option<DoubtKind> {
    marks::block(decl.flags).then_some(DoubtKind::Fixed)
}

/// `value = module.net` gives away every output of the module, and a file with values that nobody can read can set each of
/// its variables.
pub(crate) fn taken_whole(generation: &Generation, target: Declared) -> Option<Doubt> {
    let mentions = generation.mentions();
    let flags = target.get(generation)?.flags;
    if marks::variable(flags) {
        let reader = generation.reader();
        let is_own = |file: &FileId| {
            module_with_values(&reader, *file).is_none_or(|(_, module)| Some(module) == generation.unit(target.file))
        };
        let file = mentions.of([About::Name(Name::new(ANY))]).into_iter().find(is_own)?;
        return Some(Doubt { kind: DoubtKind::UnreadableFile, file, at: None });
    }
    if !marks::output(flags) {
        return None;
    }
    let mut calls = HashSet::new();
    for file in mentions.of([About::Runs(target.file)]) {
        let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
        let is_called = |decl: &Decl| {
            let Typing::Value(mut module) = decl.typing else { return false };
            if let Term::Sequence(of) | Term::Map(_, of) = facts.terms[module] {
                module = of;
            }
            let Term::Loaded(import) = facts.terms[module] else { return false };
            leads.targets_of(import).any(|lead| lead == ImportTarget::File(target.file))
        };
        let called = facts.decls.iter().filter(|(_, decl)| is_called(decl));
        calls.extend(called.map(|(_, decl)| (generation.unit(file), facts.name(decl.name))));
    }
    let names: HashSet<_> = calls.iter().map(|(_, name)| *name).collect();
    mentions.of(names.iter().map(|name| About::Name(*name))).into_iter().find_map(|file| {
        let facts = generation.facts(file)?;
        let own = names.iter().filter(|name| calls.contains(&(generation.unit(file), **name)));
        let at = own.flat_map(|name| uses_of(facts, *name)).find(|at| facts.uses[*at].usage == Usage::Either)?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(at) })
    })
}

/// A call cannot give a value to a variable whose name says something to Terraform there.
pub(crate) fn new_name_obstacle(generation: &Generation, target: Declared, _: &[Site], name: &str) -> Option<Doubt> {
    let is_reserved = marks::variable(target.get(generation)?.flags) && terraform::OF_CALL.contains(&name);
    let at = generation.facts(target.file)?.declaring_use(target.decl);
    is_reserved.then_some(Doubt { kind: DoubtKind::Reserved, file: target.file, at })
}
