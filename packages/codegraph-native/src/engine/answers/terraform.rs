//! What belongs to a Terraform declaration besides its uses.

use super::new_names::uses_of;
use super::{Declared, Doubt, DoubtKind};
use crate::engine::facts::flags::terraform as marks;
use crate::engine::facts::terraform::{ANY_OUTPUT, ANY_VARIABLE, CHECKED_DATA};
use crate::engine::facts::{terraform, Decl, Place, Usage, UseId};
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

/// A call cannot give a value to a variable whose name says something to Terraform there. And only a variable of `for` or
/// `dynamic` stands at the start of a path, where it hides a word that means something else.
pub(crate) fn new_name_obstacle(generation: &Generation, target: Declared, name: &str) -> Option<Doubt> {
    let facts = generation.facts(target.file)?;
    let decl = &facts.decls[target.decl];
    let is_repeated = !terraform::is_object(decl);
    // Terraform rejects a new input named provider, but an existing argument still names the input.
    let reserved_input = marks::variable(decl.flags) && (name == "provider" || terraform::OF_CALL.contains(&name));
    let is_reserved = reserved_input || is_repeated && terraform::ROOTS.contains(&name);
    let doubt = |kind, file, at| Some(Doubt { kind, file, at });
    if is_reserved {
        return doubt(DoubtKind::Reserved, target.file, facts.declaring_use(target.decl));
    }
    if marks::variable(decl.flags) {
        let reader = generation.reader();
        let known = Name::new(&format!("var.{name}"));
        return generation.mentions().of([About::Name(known)]).into_iter().find_map(|file| {
            let values = generation.facts(file)?;
            let at = uses_of(values, known).find(|at| matches!(values.uses[*at].place, Place::Key(_)))?;
            let is_own = module_with_values(&reader, file)
                .is_none_or(|(_, module)| Some(module) == generation.unit(target.file));
            is_own.then(|| Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
        });
    }
    if marks::data(decl.flags) {
        // Only a `check` sees the data sources in it, and still no other one of the module can have the same name.
        let known = Name::new(&terraform::known_as(facts, target.decl, name)?);
        let is_near = |file: &FileId| generation.unit(*file) == generation.unit(target.file);
        let declares = |file| {
            let facts = generation.facts(file)?;
            let at = uses_of(facts, known).find(|at| matches!(facts.uses[*at].place, Place::Declaration(_)))?;
            doubt(DoubtKind::Taken, file, Some(at))
        };
        let files = generation.mentions().of([known, Name::new(CHECKED_DATA)].map(About::Name));
        return files.into_iter().filter(is_near).find_map(declares);
    }
    let is_hidden = |at: &UseId| {
        let each = &facts.uses[*at];
        each.usage == Usage::Qualifier && facts.scopes_from(each.scope).any(|(scope, _)| scope == decl.scope)
    };
    let at = uses_of(facts, Name::new(name)).filter(|_| is_repeated).find(is_hidden)?;
    doubt(DoubtKind::Captured, target.file, Some(at))
}
