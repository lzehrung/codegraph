//! Declarations that several modules put together: `declare module "./other" { interface Name {} }` adds to whatever the
//! other module exports as `Name`, and the compiler has one symbol for all parts.

use std::collections::HashSet;

use super::Declared;
use crate::engine::facts::{of_values, DeclId, FileFacts, ImportKind};
use crate::engine::generation::Generation;
use crate::engine::resolve::Addition;
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// The declaration at the top of a module, or of the body of a `declare module`, that a declaration is or stands in.
fn outermost(facts: &FileFacts, id: DeclId) -> DeclId {
    let around = |id: &DeclId| {
        let container = of_values(facts.decls[*id].container);
        let mut decls = facts.decls.iter().inspect(|_| count(Work::PartsCompared, 1));
        decls.find(|(_, each)| of_values(each.path) == container).map(|(id, _)| id)
    };
    std::iter::successors(Some(id), around).take(facts.scopes.len()).last().unwrap_or(id)
}

/// What the module of a `declare module` makes of a declaration at the top of its body.
fn addition(generation: &Generation, at: Declared) -> Option<Addition> {
    let additions = &generation.imports(at.file)?.additions;
    additions.iter().find(|(decl, _)| *decl == at.decl).map(|(_, addition)| *addition)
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
    let own = facts.namesakes(origin.decl).into_iter().map(|decl| Declared { decl, ..origin });
    let mut found: Vec<_> = own.collect();
    count(Work::FilesSeen, generation.listed().len());
    for &file in generation.listed() {
        let Some(leads) = generation.imports(file).filter(|leads| !leads.additions.is_empty()) else { continue };
        let is_part = |(decl, addition): &(DeclId, Addition)| match addition {
            Addition::To(symbol) => {
                let of = Declared::of_symbol(generation, *symbol);
                of.is_some_and(|of| found.contains(&of)).then_some(Declared { file, decl: *decl })
            }
            _ => None,
        };
        let more: Vec<_> = leads.additions.iter().filter_map(is_part).collect();
        found.extend(more);
    }
    found.retain(|each| *each != target);
    found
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
        Some(Addition::Open) | None => true,
    }
}

/// Whether some file imports the module that a declaration is added to.
fn is_imported(generation: &Generation, file: FileId, top: DeclId) -> bool {
    let Some(facts) = generation.facts(file) else { return true };
    let module = facts.additions.iter().find(|(_, path)| *path == facts.decls[top].container);
    let Some(from) = module.map(|(import, _)| &facts.imports[*import].from) else { return true };
    let listed = generation.listed().iter().inspect(|_| count(Work::FilesSeen, 1));
    let mut known = listed.filter_map(|file| generation.facts(*file));
    known.any(|facts| facts.imports.iter().any(|(_, import)| import.kind != ImportKind::Effect && import.from == *from))
}
