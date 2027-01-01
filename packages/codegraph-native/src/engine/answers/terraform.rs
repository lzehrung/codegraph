//! What belongs to a Terraform declaration besides its uses.

use super::new_names::uses_of;
use super::{Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::flags::terraform as marks;
use crate::engine::facts::terraform::{ANY_OUTPUT, ANY_VARIABLE};
use crate::engine::facts::{terraform, Decl, Place, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::terraform::{module_with_values, whole_module};
use crate::engine::resolve::Resolution;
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
        let file = mentions.of([About::Name(Name::new(ANY_VARIABLE))]).into_iter().find(is_own)?;
        return Some(Doubt { kind: DoubtKind::UnreadableFile, file, at: None });
    }
    if !marks::output(flags) {
        return None;
    }
    let (any, unit) = (Name::new(ANY_OUTPUT), generation.unit(target.file));
    mentions.of([About::Name(any)]).into_iter().find_map(|file| {
        let (facts, results) = generation.facts(file).zip(generation.results(file))?;
        let is_own = |at: &UseId| {
            let Place::Key(of) = facts.uses[*at].place else { return false };
            results.of(*at) != Resolution::External && whole_module(generation, file, of) == unit
        };
        let at = uses_of(facts, any).find(is_own)?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(at) })
    })
}

/// A call cannot give a value to a variable whose name says something to Terraform there.
pub(crate) fn new_name_obstacle(generation: &Generation, target: Declared, _: &[Site], name: &str) -> Option<Doubt> {
    let is_reserved = marks::variable(target.get(generation)?.flags) && terraform::OF_CALL.contains(&name);
    let at = generation.facts(target.file)?.declaring_use(target.decl);
    is_reserved.then_some(Doubt { kind: DoubtKind::Reserved, file: target.file, at })
}
