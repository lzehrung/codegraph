//! Declarations that several modules put together: `declare module "./other" { interface Name {} }` adds to whatever the
//! other module exports as `Name`, and the compiler has one symbol for all parts.

use std::collections::HashSet;

use super::renames::is_global;
use super::Declared;
use crate::engine::facts::{of_name, of_values, DeclId, DeclKind, FileFacts, Flags};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::resolve::{Addition, ImportTarget};
use crate::engine::tables::{FileId, Symbol};
use crate::engine::work::{count, Work};

/// The declaration at the top of a module, or of the body of a `declare module`, that a declaration is or stands in.
fn outermost(facts: &FileFacts, id: DeclId) -> DeclId {
    let around = |id: &DeclId| {
        let container = of_values(facts.decls[*id].container);
        let sides = [container, of_name(container)].into_iter();
        sides.filter_map(|path| facts.first_with_path(path)).min_by_key(|id| id.index())
    };
    std::iter::successors(Some(id), around).take(facts.scopes.len()).last().unwrap_or(id)
}

/// What the module of a `declare module` makes of a declaration at the top of its body.
fn addition(generation: &Generation, at: Declared) -> Option<Addition> {
    let additions = &generation.results(at.file)?.additions;
    let index = additions.binary_search_by_key(&at.decl.index(), |(decl, _)| decl.index()).ok()?;
    Some(additions[index].1)
}

/// Whether a type is a part of one from outside the project, or can be: in `declare module "package"` and in
/// `declare global`, and an interface of a script, which adds to one of the platform.
pub(super) fn is_of_outside(generation: &Generation, at: Declared) -> bool {
    let Some((facts, decl)) = generation.facts(at.file).zip(at.get(generation)) else { return true };
    if decl.flags.has(Flags::AUGMENTS) {
        let top = Declared { decl: outermost(facts, at.decl), ..at };
        return !matches!(addition(generation, top), Some(Addition::To(_) | Addition::New));
    }
    let may_be_outside = facts.rules().may_be_outside;
    decl.kind == DeclKind::Interface && is_global(facts, decl) && may_be_outside(generation, at.file, decl)
}

/// The other parts of a declaration, in all modules.
pub(super) fn parts(generation: &Generation, target: Declared) -> Vec<Declared> {
    let origin = match addition(generation, target) {
        Some(Addition::To(symbol)) => Declared::of_symbol(generation, symbol),
        Some(_) => None,
        None => Some(target),
    };
    let (Some(origin), Some(facts)) = (origin, origin.and_then(|origin| generation.facts(origin.file))) else {
        return Vec::new();
    };
    let own = facts.namesakes(origin.decl);
    let symbols: Vec<_> =
        own.iter().map(|decl| Symbol { file: origin.file, stable: facts.decls[*decl].stable }).collect();
    let mut found: Vec<_> = own.into_iter().map(|decl| Declared { decl, ..origin }).collect();
    for file in generation.mentions().of(symbols.iter().map(|symbol| About::AddsTo(*symbol))) {
        let additions = generation.results(file).into_iter().flat_map(|results| &results.additions);
        let additions = additions.inspect(|_| count(Work::PartsCompared, 1));
        let is_part = |addition: &Addition| matches!(addition, Addition::To(symbol) if symbols.contains(symbol));
        found.extend(
            additions.filter(|(_, addition)| is_part(addition)).map(|(decl, _)| Declared { file, decl: *decl }),
        );
    }
    found.retain(|each| *each != target);
    found
}

/// The module that the `declare module` around a declaration names.
fn way_of(generation: &Generation, at: Declared) -> Option<FileId> {
    let module = generation.facts(at.file)?.module_of_addition(at.get(generation)?.container)?;
    match generation.imports(at.file)?.targets[module.index()] {
        ImportTarget::File(file) => Some(file),
        _ => None,
    }
}

/// The module that an addition names, if others add to the same declaration through another module. The compiler joins each
/// group with the declaration itself, and not with the other group.
pub(super) fn own_way(generation: &Generation, target: Declared) -> Option<FileId> {
    let way = way_of(generation, target)?;
    let others = parts(generation, target);
    others.iter().any(|part| !is_on_way(generation, *part, way)).then_some(way)
}

/// Whether a part of a declaration is the declaration itself, or is added to it through one module.
pub(super) fn is_on_way(generation: &Generation, part: Declared, way: FileId) -> bool {
    way_of(generation, part).is_none_or(|other| other == way)
}

/// Whether a declaration in the body of a `declare module` or `declare global` can belong to one of the targets although
/// it is none of them, or is one whose other parts nobody knows.
pub(super) fn may_be_part(generation: &Generation, at: Declared, targets: &HashSet<Declared>) -> bool {
    let Some(facts) = generation.facts(at.file) else { return true };
    let top = Declared { decl: outermost(facts, at.decl), ..at };
    let is_target = targets.contains(&at);
    let top_of = |each: &Declared| Some(Declared { decl: outermost(generation.facts(each.file)?, each.decl), ..*each });
    match addition(generation, top) {
        Some(Addition::To(_)) if is_target => false,
        Some(Addition::To(_)) => {
            let others = parts(generation, top);
            targets.iter().filter_map(top_of).any(|each| others.contains(&each))
        }
        Some(Addition::New) => false,
        // Whoever imports the outside module gets the name from there.
        Some(Addition::Outside) => is_target && is_imported(generation, at.file, top.decl),
        Some(Addition::Open) => true,
        // Whatever stands in `declare global` can be a part of something of the platform, but nothing adds to an alias.
        None => !facts.decls[top.decl].flags.has(Flags::ALIAS),
    }
}

/// Whether some file imports the module that a declaration is added to.
fn is_imported(generation: &Generation, file: FileId, top: DeclId) -> bool {
    let Some(facts) = generation.facts(file) else { return true };
    let Some(module) = facts.module_of_addition(facts.decls[top].container) else { return true };
    let about = match generation.imports(file).map(|leads| leads.targets[module.index()]) {
        Some(ImportTarget::File(data)) => About::Takes(data),
        _ => About::TakesFromOutside(&facts.imports[module].from),
    };
    !generation.mentions().of([about]).is_empty()
}
