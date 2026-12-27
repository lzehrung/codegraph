//! What stands against a new name in Python.

use std::collections::HashSet;

use super::{Declared, Doubt, DoubtKind, How, Site};
use crate::engine::facts::{
    Binder, Builder, Decl, DeclKind, FileFacts, Flags, ImportKind, Lexical, Place, ScopeKind, UseId,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::python_names::BUILTINS;
use crate::engine::resolve::{ImportTarget, Module, Reason};
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// Python looks for some names itself, and nothing says yet who else has a member.
pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    if name.starts_with("__") && name.ends_with("__") {
        return Some(DoubtKind::Fixed);
    }
    // A type checker wants the same parameters from each `@overload` and the code behind them.
    let function = facts.scopes[decl.scope].decl.filter(|_| decl.flags.has(Flags::PARAMETER));
    if let Some(function) = function.map(|function| &facts.decls[function]).filter(|each| each.flags.has(Flags::PART)) {
        let mut parts = facts.decls.iter().filter(|(_, each)| each.path == function.path);
        if parts.any(|(_, each)| each.flags.has(Flags::SIGNATURE)) {
            return Some(DoubtKind::Linked);
        }
    }
    decl.flags.has(Flags::MEMBER).then_some(DoubtKind::OpenUse(Reason::Unsupported))
}

/// What the new name of something would mean elsewhere, or no longer mean.
pub(crate) fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    sites: &[Site],
    name: &str,
) -> Option<Doubt> {
    let found = brought_along(generation, target, sites, name).or_else(|| mangled(generation, target));
    let is_unbound = |site: &&Site| {
        let Some(facts) = generation.facts(site.file) else { return false };
        let each = &facts.uses[site.at];
        let is_open = match each.lexical {
            Lexical::Free => true,
            // Such an import only runs for a type checker.
            Lexical::Import(import) => facts.imports[import].type_only,
            Lexical::Among(among) => {
                let among = &facts.among[among];
                // Such an import may have nothing of the name.
                among.is_open || among.each.iter().any(|each| matches!(each, Binder::Star(_) | Binder::MaybeStar(_)))
            }
            _ => false,
        };
        is_open && each.place == Place::Bare
    };
    // Where nothing has bound the name yet, one of the language would answer in its place.
    let taken = || sites.iter().find(is_unbound).filter(|_| BUILTINS.contains(&Name::new(name)));
    found.or_else(|| taken().map(|site| Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) }))
}

/// `account._Account__limit` has the name of the class in that of its member.
fn mangled(generation: &Generation, target: Declared) -> Option<Doubt> {
    let facts = generation.facts(target.file)?;
    let class = target.get(generation).filter(|decl| decl.kind == DeclKind::Class)?;
    let path = class.path;
    let is_private = |name: &str| name.starts_with("__") && !name.ends_with("__");
    let own = facts.decls.iter().filter(|(_, decl)| decl.container == path && is_private(facts.text(decl.name)));
    let class = facts.text(class.name).trim_start_matches('_');
    let mut named = own.map(|(_, decl)| Name::new(&format!("_{class}{}", facts.text(decl.name))));
    let (name, file) = named.find_map(|name| Some((name, *generation.mentions().of([About::Name(name)]).first()?)))?;
    let there = generation.facts(file)?;
    let at = there.uses.iter().find(|(_, each)| there.name(each.name) == name).map(|(id, _)| id);
    Some(Doubt { kind: DoubtKind::SharedToken, file, at })
}

/// `import *` can bring the new name to a file that means something else by it, or leave it out because it is private.
fn brought_along(generation: &Generation, target: Declared, sites: &[Site], name: &str) -> Option<Doubt> {
    let decl = target.get(generation)?;
    if decl.scope != Builder::module_scope() || decl.flags.has(Flags::MEMBER) {
        return None;
    }
    let starred = sites.iter().find(|site| name.starts_with('_') && site.how == How::StarImport);
    if let Some(site) = starred {
        return Some(Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) });
    }
    let wanted = Name::new(name);
    let mut modules = vec![target.file];
    let mut at = 0;
    while let Some(module) = modules.get(at).copied() {
        at += 1;
        for file in generation.mentions().of([About::Takes(module)]) {
            let (facts, leads) = (generation.facts(file)?, generation.imports(file)?);
            let is_star = |id| leads.targets_of(id).any(|lead| lead == ImportTarget::File(module));
            let mut stars = facts.imports.iter().filter(|(_, import)| import.kind == ImportKind::Star);
            if !stars.any(|(id, _)| is_star(id)) || modules.contains(&file) {
                continue;
            }
            modules.push(file);
            let own = facts.uses.iter().find(|(_, each)| facts.name(each.name) == wanted);
            if let Some((id, _)) = own {
                return Some(Doubt { kind: DoubtKind::Captured, file, at: Some(UseId::new(id.index())) });
            }
        }
    }
    None
}

/// A place that uses a module as a value from which others can take one of these names of some modules. Each module of
/// the family gives away all that it has.
pub(crate) fn held(generation: &Generation, own: &[FileId], names: &HashedSet<Name>) -> Option<Doubt> {
    let mentions = generation.mentions();
    let (mut ways, mut open) = (own.iter().copied().collect::<HashSet<_>>(), own.to_vec());
    while let Some(way) = open.pop() {
        for file in mentions.of([About::Takes(way)]) {
            let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
            count(Work::ClausesSeen, facts.imports.len());
            let is_taken = |kind| match kind {
                ImportKind::Star => true,
                ImportKind::Named(name) => names.contains(&facts.name(name)),
                _ => false,
            };
            let is_way = |target| target == ImportTarget::File(way);
            let taken = facts.imports.iter().filter(|(_, import)| is_taken(import.kind));
            for (_, import) in taken.filter(|(id, _)| leads.targets_of(*id).any(is_way)) {
                // In the body of a class, an import gives the class a member.
                if facts.scopes[import.scope].kind == ScopeKind::Type {
                    return Some(Doubt { kind: DoubtKind::HandedOn, file, at: None });
                }
                if ways.insert(file) {
                    open.push(file);
                }
            }
        }
    }
    let holding = mentions.of(ways.iter().map(|way| About::Holds(*way)));
    generation.resolve(&holding, 1);
    holding.into_iter().find_map(|file| {
        let mut handed_on = generation.results(file)?.handed_on.iter();
        let is_way = |module: &Module| matches!(module, Module::File(file) if ways.contains(file));
        let (at, _) = handed_on.find(|(_, module)| is_way(module))?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(*at) })
    })
}
