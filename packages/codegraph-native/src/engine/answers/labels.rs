//! Which calls can name a parameter by its label, although nobody knows what they call.
//!
//! | Code uses the function | A label in a call of something unknown |
//! |---|---|
//! | only by calling it | counts if the call has the name of the function |
//! | also as a value: `run = send`, `on(send)`, `"send"`, below a decorator | always counts, because a value can have any name |

use std::collections::HashSet;

use super::Declared;
use crate::engine::facts::{FileFacts, ImportKind, Place, Typing, Usage, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::Resolution;
use crate::engine::work::{count, Work};

/// The names with which code calls the functions of these parameters. Nothing if some code uses one of them as a value.
pub(super) fn called_as(generation: &Generation, parameters: &HashSet<Declared>) -> Option<HashSet<Name>> {
    parameters.iter().map(|parameter| called_by(generation, *parameter)).collect()
}

fn called_by(generation: &Generation, parameter: Declared) -> Option<Name> {
    let facts = generation.facts(parameter.file)?;
    // A function without a name is a value, and so is what a decorator gets.
    let decl = facts.scopes[parameter.get(generation)?.scope].decl?;
    let function = &facts.decls[decl];
    facts.declaring_use(decl)?;
    if function.typing != Typing::Unknown || (facts.rules().unproven)(generation, facts, function).is_some() {
        return None;
    }
    let (name, own) = (facts.name(function.name), Declared { file: parameter.file, decl });
    let is_value = |file| {
        let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { return true };
        count(Work::UsesSeen, facts.uses.len());
        let is_other = |id: UseId| {
            let mut all = Declared::all(generation, file, results, id);
            results.open(id).is_none() && results.of(id) != Resolution::External && !all.any(|each| each == own)
        };
        let named = facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name);
        facts.quotes.iter().any(|(quoted, _)| facts.name(*quoted) == name)
            || named.into_iter().any(|(id, _)| hands_on(facts, id) && !is_other(id))
    };
    (!generation.mentions().of([About::Name(name)]).into_iter().any(is_value)).then_some(name)
}

/// Whether a use gives away what the name stands for, instead of only calling it.
fn hands_on(facts: &FileFacts, id: UseId) -> bool {
    let each = &facts.uses[id];
    match each.place {
        Place::Declaration(_) | Place::Argument(_) | Place::Excluded(_) | Place::Address(_) => false,
        Place::Import(import) | Place::ImportAlias(import) => {
            let import = &facts.imports[import];
            matches!(import.kind, ImportKind::Named(name) if import.local != Some(name))
        }
        _ => !matches!(each.usage, Usage::Call(_) | Usage::Named | Usage::Type | Usage::Listed | Usage::Write),
    }
}
