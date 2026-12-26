//! What a new name already means in the places that a rename reaches.
//!
//! | The new name | is taken if |
//! |---|---|
//! | of anything in a scope | the scope declares or imports it, or a use of either name would find the other declaration |
//! | at the top of a file whose names others share | one of these files has it |
//! | in a namespace | another part of the namespace has it, or a use there would find the other declaration |
//! | of a member | its type has it or gets it from another one, or the type behind the dot of a use does |
//! | of an export | a file takes it from the module, or from one that passes on what the module has |
//!
//! The words that a language keeps for itself are listed on the other side of the boundary, for every language in one
//! place.

use std::collections::HashSet;

use super::references::{Doubt, DoubtKind, Site};
use super::renames::is_global;
use super::Declared;
use crate::engine::facts::{
    Builder, Decl, DeclKind, ExportId, ExportTarget, FileFacts, Flags, Lexical, Meaning, Place, Scope, ScopeId, ScopeKind, Term,
    UseId,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedMap, Name};
use crate::engine::resolve::{Given, ImportTarget, Module, Modules, Resolution};
use crate::engine::rules::Sharing;
use crate::engine::tables::{FileId, TypeKey};
use crate::engine::work::{count, Work};

/// `is_taken` says that a type around the members has the name.
pub(super) fn conflicts(
    generation: &Generation,
    targets: &HashSet<Declared>,
    sites: &[Site],
    (old, new): (Name, Name),
    is_taken: bool,
) -> Vec<Doubt> {
    let own: Vec<_> = targets.iter().filter_map(|each| Some((each.file, each.get(generation)?))).collect();
    let mut found = in_types(generation, &own, new);
    if found.is_empty() && !is_taken {
        found.extend(inherited(generation, targets, new));
        found.extend(behind_dots(generation, &own, sites, new));
    }
    found.extend(in_scopes(generation, &own, sites, new));
    found.extend(in_modules(generation, targets, (old, new)));
    found
}

/// The uses of a name in one file.
pub(super) fn uses_of(facts: &FileFacts, name: Name) -> impl Iterator<Item = UseId> + '_ {
    count(Work::NamesSeen, facts.names.len());
    let id = facts.names.iter().find(|(_, text)| text.name == name).map(|(id, _)| id);
    let uses = id.into_iter().flat_map(|_| facts.uses.iter());
    uses.filter(move |(_, each)| Some(each.name) == id).map(|(id, _)| id)
}

/// Other members of the same types, and their type parameters, which stand in one table with the members. The methods of
/// a Go type stand in any file of its package, and only collide with what some build has as well.
fn in_types(generation: &Generation, own: &[(FileId, &Decl)], name: Name) -> Vec<Doubt> {
    let key = |file: FileId, decl: &Decl| Some(TypeKey::new(generation.unit(file)?, file, decl.container));
    let members = own.iter().filter(|(_, decl)| decl.flags.has(Flags::MEMBER));
    let types: Vec<_> = members.map(|(file, decl)| (*file, key(*file, decl))).collect();
    let mut files: Vec<_> = types.iter().map(|(file, _)| *file).collect();
    if files.is_empty() {
        return Vec::new();
    }
    files.extend(generation.mentions().of([About::Name(name)]));
    generation.mentions().sort(&mut files);
    let conditions = |file: FileId| {
        let facts = generation.facts(file)?;
        Some((facts.rules().conditions)(&generation.file(file).path, facts.build_tag.as_ref()))
    };
    let meet = |own: FileId, facts: &FileFacts, file: FileId| {
        let both = conditions(own).zip(conditions(file));
        both.is_none_or(|(one, other)| (facts.rules().can_meet)(&one, &other))
    };
    let mut found = Vec::new();
    for file in files {
        let Some(facts) = generation.facts(file) else { continue };
        found.extend(uses_of(facts, name).filter_map(|at| {
            let Place::Declaration(id) = facts.uses[at].place else { return None };
            let is_in_type = |decl: &&Decl| decl.flags.has(Flags::MEMBER) || decl.flags.has(Flags::TYPE_PARAMETER);
            let decl = Some(&facts.decls[id]).filter(is_in_type)?;
            let ty = key(file, decl);
            let is_same = |(own, known): &(FileId, Option<TypeKey>)| *known == ty && meet(*own, facts, file);
            types.iter().any(is_same).then_some(Doubt { kind: DoubtKind::Taken, file, at: Some(at) })
        }));
    }
    found
}

/// A member that would hide one of the new name, which its type gets from another type.
fn inherited(generation: &Generation, targets: &HashSet<Declared>, name: Name) -> Option<Doubt> {
    if generation.mentions().of([About::Name(name)]).is_empty() {
        return None;
    }
    targets.iter().find_map(|each| {
        let decl = each.get(generation).filter(|decl| decl.flags.has(Flags::MEMBER))?;
        let is_hiding = generation.has_member(each.file, decl.container, name);
        let at = generation.facts(each.file)?.declaring_use(each.decl);
        is_hiding.then_some(Doubt { kind: DoubtKind::Captured, file: each.file, at })
    })
}

/// A use of a member behind whose dot the new name means another one.
fn behind_dots(generation: &Generation, own: &[(FileId, &Decl)], sites: &[Site], name: Name) -> Option<Doubt> {
    let is_member = own.iter().any(|(_, decl)| decl.flags.has(Flags::MEMBER));
    if !is_member || generation.mentions().of([About::Name(name)]).is_empty() {
        return None;
    }
    sites.chunk_by(|one, other| one.file == other.file).find_map(|part| {
        let file = part[0].file;
        let at = generation.taken_behind_dot(file, part.iter().map(|site| site.at), name)?;
        Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
    })
}

/// Whether the scopes around a name say what it means. Those of a private name are the bodies of classes.
fn is_lexical(facts: &FileFacts, decl: &Decl) -> bool {
    let is_private = || facts.text(decl.name).starts_with('#');
    if decl.flags.has(Flags::MEMBER) {
        is_private()
    } else {
        decl.kind != DeclKind::Label
    }
}

/// The scope and meaning of a name that introduces a lexical binding. A clause of a type switch declares the variable
/// once more, for which its uses there stand.
fn binding(facts: &FileFacts, at: UseId) -> Option<(ScopeId, Meaning)> {
    let each = &facts.uses[at];
    match each.place {
        Place::Declaration(id) => {
            let decl = &facts.decls[id];
            is_lexical(facts, decl).then_some((decl.scope, decl.meaning))
        }
        Place::Import(id) | Place::ImportAlias(id) => {
            let import = &facts.imports[id];
            let meaning = if import.type_only { Meaning::TYPE | Meaning::NAMESPACE } else { Meaning::ANY };
            (import.local_span == Some(each.span)).then_some((import.scope, meaning))
        }
        Place::Bare => {
            let Lexical::Local(id) = each.lexical else { return None };
            let decl = &facts.decls[id];
            decl.narrows.is_some().then_some((decl.scope, decl.meaning))
        }
        _ => None,
    }
}

/// The scopes from a use up to the one that holds what it means, or nothing if they do not decide about it.
fn between(facts: &FileFacts, at: UseId) -> Option<impl Iterator<Item = ScopeId> + '_> {
    let each = &facts.uses[at];
    let is_private = matches!(each.place, Place::Member(_)) && facts.text(each.name).starts_with('#');
    if !is_private && each.place != Place::Bare {
        return None;
    }
    let mut around = facts.scopes_from(each.scope).map(|(scope, _)| scope);
    let holder = match each.lexical {
        Lexical::Local(id) => Some(facts.decls[id].scope),
        Lexical::Import(id) => Some(facts.imports[id].scope),
        _ if is_private => {
            let known = uses_of(facts, facts.name(each.name)).filter_map(|at| binding(facts, at));
            let known: Vec<_> = known.map(|(scope, _)| scope).collect();
            around.find(|scope| known.contains(scope))
        }
        Lexical::Free | Lexical::Unsure => None,
    };
    Some(facts.scopes_from(each.scope).map(|(scope, _)| scope).take_while(move |scope| Some(*scope) != holder))
}

/// The scopes that share the names of the one around a declaration, in the files that have the name: the tops of a
/// package or of all scripts, and the parts of a namespace.
fn beside(generation: &Generation, file: FileId, decl: &Decl, name: Name) -> Vec<(FileId, ScopeId)> {
    let Some(facts) = generation.facts(file) else { return Vec::new() };
    let kind = facts.scopes[decl.scope].kind;
    if !matches!(kind, ScopeKind::Module | ScopeKind::Namespace) {
        return Vec::new();
    }
    let shares = |other: FileId, them: &FileFacts| match facts.rules().sharing {
        _ if other == file => true,
        Sharing::Package => generation.unit(other) == generation.unit(file),
        Sharing::Scripts => !facts.is_module && !them.is_module,
    };
    let mut found = Vec::new();
    for other in generation.mentions().of([About::Name(name)]) {
        let Some(them) = generation.facts(other).filter(|them| shares(other, them)) else { continue };
        if kind == ScopeKind::Module {
            found.push((other, decl.scope));
            continue;
        }
        let is_part = |scope: &Scope| scope.kind == kind && scope.container == decl.container;
        found.extend(them.scopes.iter().filter(|(_, scope)| is_part(scope)).map(|(id, _)| (other, id)));
    }
    found
}

fn in_scopes(generation: &Generation, own: &[(FileId, &Decl)], sites: &[Site], name: Name) -> Option<Doubt> {
    let own = own.iter().filter(|(file, decl)| generation.facts(*file).is_some_and(|facts| is_lexical(facts, decl)));
    let own: Vec<_> = own.copied().collect();
    let meaning = own.iter().map(|(_, decl)| decl.meaning).reduce(|one, other| one | other)?;
    let mut scopes: HashSet<_> = own.iter().map(|(file, decl)| (*file, decl.scope)).collect();
    let mut files: Vec<_> = own.iter().map(|(file, _)| *file).chain(sites.iter().map(|site| site.file)).collect();
    for (file, decl) in &own {
        let others = beside(generation, *file, decl, name);
        files.extend(others.iter().map(|(other, _)| *other));
        scopes.extend(others);
    }
    // The platform declares its own names for every script.
    let shared = own.iter().find(|(file, decl)| {
        let is_shared = |facts: &FileFacts| is_global(facts, decl) && facts.rules().platform_names.contains(&name);
        generation.facts(*file).is_some_and(is_shared)
    });
    if let Some((file, decl)) = shared {
        let facts = generation.facts(*file)?;
        let at = uses_of(facts, facts.name(decl.name)).find(|at| facts.uses[*at].span == decl.span);
        return Some(Doubt { kind: DoubtKind::Taken, file: *file, at });
    }
    let declaring = scopes.clone();
    for site in sites {
        let facts = generation.facts(site.file)?;
        if !matches!(facts.uses[site.at].place, Place::ImportAlias(_)) {
            scopes.extend(binding(facts, site.at).map(|(scope, _)| (site.file, scope)));
        }
    }
    generation.mentions().sort(&mut files);
    let captured = |file, at| Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) });
    let mut taken = HashedMap::default();
    for file in files {
        let facts = generation.facts(file)?;
        for at in uses_of(facts, name) {
            if let Some((scope, other)) = binding(facts, at) {
                // A type and a value of one name in one scope compile, and are one thing from then on.
                if scopes.contains(&(file, scope)) {
                    let is_code = matches!(facts.scopes[scope].kind, ScopeKind::Function | ScopeKind::Block);
                    let is_beside = !is_code && declaring.contains(&(file, scope));
                    let kind = if is_beside { DoubtKind::Taken } else { DoubtKind::Captured };
                    return Some(Doubt { kind, file, at: Some(at) });
                }
                for one in other.each() {
                    taken.entry((file, scope, one.index())).or_insert(at);
                }
            }
            let is_meant = facts.uses[at].usage.meaning(facts.rules()).overlaps(meaning);
            let mut nearer = between(facts, at).filter(|_| is_meant).into_iter().flatten();
            if nearer.any(|scope| scopes.contains(&(file, scope))) {
                return captured(file, at);
            }
        }
    }
    if taken.is_empty() {
        return None;
    }
    sites.iter().find_map(|site| {
        let facts = generation.facts(site.file)?;
        let meaning = facts.uses[site.at].usage.meaning(facts.rules());
        let nearer = between(facts, site.at)?
            .find_map(|scope| meaning.each().find_map(|one| taken.get(&(site.file, scope, one.index()))));
        captured(site.file, *nearer?)
    })
}

/// The modules from which others take a declaration by the name that it has: its own ones, and step by step those that
/// pass it on without giving it another name.
pub(super) fn ways_by_name(generation: &Generation, own: &HashSet<Declared>, name: Name) -> HashSet<FileId> {
    let is_way = |ways: &HashSet<FileId>, target: ImportTarget| matches!(target, ImportTarget::File(file) if ways.contains(&file));
    let has_it = |ways: &HashSet<FileId>, file: FileId| {
        let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return false };
        count(Work::ClausesSeen, facts.exports.len());
        facts.exports.iter().any(|(id, export)| {
            let is_as_named = export.name.is_some_and(|public| facts.name(public) == name);
            match &export.target {
                ExportTarget::Star { .. } => leads.exports_of(id).any(|target| is_way(ways, target)),
                ExportTarget::Own(decl) => is_as_named && own.contains(&Declared { file, decl: *decl }),
                ExportTarget::From { imported, .. } => {
                    let is_same = is_as_named && facts.name(*imported) == name;
                    is_same && leads.exports_of(id).any(|target| is_way(ways, target))
                }
                ExportTarget::Local(local) if is_as_named && facts.name(*local) == name => {
                    let mut imports = facts.imports.iter().filter(|(_, import)| import.local == Some(*local));
                    let is_own = own.iter().any(|each| each.file == file);
                    is_own || imports.any(|(id, _)| leads.targets_of(id).any(|target| is_way(ways, target)))
                }
                _ => false,
            }
        })
    };
    let mut ways = HashSet::new();
    let mut open: Vec<_> = own.iter().map(|each| each.file).collect();
    while let Some(file) = open.pop() {
        if !ways.contains(&file) && has_it(&ways, file) {
            ways.insert(file);
            open.extend(generation.mentions().of([About::PassesOn(file)]));
        }
    }
    ways
}

/// Whoever takes the new name from the module of an export finds something else there now, or nothing.
fn in_modules(generation: &Generation, targets: &HashSet<Declared>, (old, new): (Name, Name)) -> Vec<Doubt> {
    let is_exported = |each: &&Declared| {
        let decl = each.get(generation).filter(|decl| !decl.flags.has(Flags::MEMBER));
        decl.is_some_and(|decl| decl.flags.has(Flags::EXPORTED) && decl.scope == Builder::module_scope())
    };
    let own: HashSet<_> = targets.iter().filter(is_exported).copied().collect();
    let facts = own.iter().next().and_then(|each| generation.facts(each.file));
    if facts.is_none_or(|facts| !facts.rules().has_export_clauses) {
        return Vec::new();
    }
    let ways = ways_by_name(generation, &own, old);
    let is_way = |target: ImportTarget| matches!(target, ImportTarget::File(file) if ways.contains(&file));
    let named = generation.mentions().of([About::Name(new)]).into_iter().filter_map(|file| {
        let (facts, results, leads) = (generation.facts(file)?, generation.results(file)?, generation.imports(file)?);
        // `export { old as new }` beside `export * from` the same module gives both names to one thing.
        let is_meant = |at: UseId| Declared::all(generation, file, results, at).any(|each| targets.contains(&each));
        let is_own = |export: ExportId| {
            let is_clause = |place: Place| place == Place::ReExport(export) || place == Place::ExportAlias(export);
            facts.uses.iter().any(|(at, each)| is_clause(each.place) && is_meant(at))
        };
        let public = |wanted| facts.exports.iter().filter(move |(_, each)| each.name.is_some_and(|name| facts.name(name) == wanted));
        // Only what a star gives can have both names. Two clauses cannot export one name.
        let is_spelled = public(old).next().is_some();
        if ways.contains(&file) && public(new).any(|(export, _)| is_spelled || !is_own(export)) {
            return Some(Doubt { kind: DoubtKind::Exported, file, at: uses_of(facts, new).next() });
        }
        let found = uses_of(facts, new).filter(|at| !is_meant(*at)).find(|at| match facts.uses[*at].place {
            Place::Import(import) => leads.targets_of(import).any(is_way),
            Place::ReExport(export) => leads.exports_of(export).any(is_way),
            Place::Member(of) => match facts.terms[of] {
                Term::Name(module) => {
                    matches!(results.uses[module.index()], Resolution::Module(Module::File(file)) if ways.contains(&file))
                }
                Term::Loaded(import) => leads.targets_of(import).any(is_way),
                _ => false,
            },
            _ => false,
        });
        found.map(|at| Doubt { kind: DoubtKind::Taken, file, at: Some(at) })
    });
    let mut found: Vec<_> = named.collect();
    // `export *` from two modules with one name exports neither.
    let others = ways.iter().filter_map(|way| Some((*way, generation.facts(*way)?, generation.imports(*way)?)));
    let mut stars = others.filter(|(_, facts, leads)| {
        let stars = facts.exports.iter().filter(|(_, export)| matches!(export.target, ExportTarget::Star { .. }));
        let mut modules = stars.flat_map(|(id, _)| leads.exports_of(id).collect::<Vec<_>>());
        modules.any(
            |target| matches!(target, ImportTarget::File(module) if generation.exports(Given { module, name: new })),
        )
    });
    if found.is_empty() {
        found.extend(stars.next().map(|(file, ..)| Doubt { kind: DoubtKind::Exported, file, at: None }));
    }
    found
}
