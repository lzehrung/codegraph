//! What a new name already means in the places that a rename reaches.
//!
//! | The new name | is taken if |
//! |---|---|
//! | of anything in a scope | the scope declares or imports it, or a use of either name would find the other declaration |
//! | at the top of a file | the platform gives it to every file, or one that shares the names of this one has it |
//! | in an enum or a namespace | another part of it has the name, or a use there would find the other declaration |
//! | of a property that an import binds: `const { name } = require("./module")` | the scope of that variable has it, as above |
//! | of a member | its type has it or gets it from another one, or a type that gets both from others does |
//! | of an export | a file takes it from the module, or from one that passes on what the module has |
//!
//! The words that a language keeps for itself are listed on the other side of the boundary, for every language in one
//! place.

use std::collections::HashSet;

use super::references::{self, Doubt, DoubtKind, Site};
use super::{is_type, name_in, share_names, Declared};
use crate::engine::facts::{
    has_parts, BaseKind, Builder, Decl, DeclId, DeclKind, ExportTarget, Family, FileFacts, Flags, Lexical, Meaning,
    Place, ScopeId, ScopeKind, Term, TypePath, UseId, EXPORTS_PATH,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedMap, Name};
use crate::engine::resolve::{changed, ImportTarget, Module};
use crate::engine::rules::{At, Reach, Relation, Sharing};
use crate::engine::tables::{FileId, Given, Modules, Renamed, Symbol, ThingKey};
use crate::engine::work::{count, Work};

/// `is_taken` says that a type around the members has the name.
pub(super) fn conflicts(
    generation: &Generation,
    targets: &HashSet<Declared>,
    sites: &[Site],
    (old, new): (Name, Name),
    is_taken: bool,
) -> Vec<Doubt> {
    // The first thing that stands against the name is shown, and chance must not decide which one that is.
    let mut each: Vec<_> = targets.iter().copied().collect();
    each.sort_unstable_by_key(|each| (each.file, each.decl.index()));
    let own: Vec<_> = each.iter().filter_map(|each| Some((each.file, each.get(generation)?))).collect();
    let mut found = in_types(generation, &own, new);
    if found.is_empty() && !is_taken {
        found.extend(inherited(generation, &each, new));
        found.extend(read_again(generation, &own, sites, (old, new)));
        found.extend(behind_interfaces(generation, &own, new));
    }
    found.extend(in_scopes(generation, &each, sites, new));
    found.extend(in_modules(generation, targets, (old, new)));
    found
}

/// A package that reads members by name need not mention the member at the call site.
/// Return a use of the API as evidence, not a same-named declaration in another language.
pub(super) fn name_reader(generation: &Generation, family: Family, names: impl Iterator<Item = Name>) -> Option<Doubt> {
    let mut names = names;
    names.find_map(|name| {
        generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
            let facts = generation.facts(file).filter(|facts| facts.language.family() == family)?;
            let at = uses_of(facts, name).next()?;
            Some(Doubt { kind: DoubtKind::Exposed, file, at: Some(at) })
        })
    })
}

/// The uses of a name in one file.
pub(super) fn uses_of(facts: &FileFacts, name: Name) -> impl Iterator<Item = UseId> + '_ {
    count(Work::NamesSeen, facts.names.len());
    let id = facts.names.iter().find(|(_, each)| *each == name).map(|(id, _)| id);
    let uses = id.into_iter().flat_map(|_| facts.uses.iter());
    uses.filter(move |(_, each)| Some(each.name) == id).map(|(id, _)| id)
}

/// The members with a name, and the type parameters, which stand in one table with them: those in some files, and all that
/// other files can see.
pub(super) fn members_of<'g>(
    generation: &'g Generation,
    name: Name,
    mut files: Vec<FileId>,
) -> Vec<(FileId, UseId, &'g Decl)> {
    files.extend(generation.mentions().of([About::Name(name)]));
    generation.mentions().sort(&mut files);
    let known = files.into_iter().filter_map(|file| Some((file, generation.facts(file)?)));
    let found = known.flat_map(|(file, facts)| {
        uses_of(facts, name).filter_map(move |at| match facts.uses[at].place {
            Place::Declaration(id) => Some((file, at, &facts.decls[id])),
            _ => None,
        })
    });
    found.filter(|(.., decl)| decl.flags.has(Flags::MEMBER) || decl.flags.has(Flags::TYPE_PARAMETER)).collect()
}

/// Other members of the same types. The methods of a Go type stand in any file of its package, and only collide with what
/// some build has as well.
fn in_types(generation: &Generation, own: &[(FileId, &Decl)], name: Name) -> Vec<Doubt> {
    let key = |file: FileId, decl: &Decl| Some(ThingKey::new(generation.unit(file)?, file, decl.container));
    let members = own.iter().filter(|(_, decl)| decl.flags.has(Flags::MEMBER));
    let types: Vec<_> = members.map(|(file, decl)| (*file, key(*file, decl))).collect();
    if types.is_empty() {
        return Vec::new();
    }
    let reader = generation.reader();
    let meet = |own: FileId, file: FileId| {
        let relation = generation.facts(file).map(|facts| (facts.rules().relation)(&reader, own, file));
        matches!(relation, Some(Relation::Together | Relation::Unknown))
    };
    let files = types.iter().map(|(file, _)| *file).collect();
    let others = members_of(generation, name, files).into_iter().filter(|(file, _, decl)| {
        let ty = key(*file, decl);
        types.iter().any(|(own, known)| *known == ty && meet(*own, *file))
    });
    others.map(|(file, at, _)| Doubt { kind: DoubtKind::Taken, file, at: Some(at) }).collect()
}

/// A member that would hide one of the new name, which its type gets from another type.
fn inherited(generation: &Generation, targets: &[Declared], name: Name) -> Option<Doubt> {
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

/// A use that would not mean what it means now: one of the member that finds another one by the new name, or one of that
/// name that finds the member, because the type before the dot gets both from other types.
fn read_again(
    generation: &Generation,
    own: &[(FileId, &Decl)],
    sites: &[Site],
    (old, new): (Name, Name),
) -> Option<Doubt> {
    let is_program = generation.facts(own.first()?.0)?.rules().sharing == Sharing::Program;
    // The namespaces of a program have its types like members.
    let members =
        own.iter().filter(|(_, decl)| decl.flags.has(Flags::MEMBER) || is_program && !decl.flags.has(Flags::LOCAL));
    let members: HashSet<_> = members.map(|(file, decl)| Symbol { file: *file, stable: decl.stable }).collect();
    let files = generation.mentions().of([About::Name(new)]);
    // Any value of an outside type can have a member that nobody here writes, and it counts before a function of the project.
    let is_extension = own.iter().any(|(_, decl)| decl.flags.has(Flags::EXTENSION));
    let is_spelled = !files.is_empty();
    if members.is_empty() || !is_spelled && !is_extension {
        return None;
    }
    let renamed = Renamed { members, old, new, sites: sites.iter().map(|site| (site.file, site.at)).collect() };
    let changed = |(file, uses): (FileId, Vec<UseId>)| {
        let (now, mut then) = (generation.reader(), generation.reader());
        then.renamed = Some(&renamed);
        let at = changed(file, generation.facts(file)?, (now, then), uses.into_iter())?;
        // Nobody here spells a name that only something from outside can have.
        let kind = if is_spelled { DoubtKind::Captured } else { DoubtKind::Outside };
        Some(Doubt { kind, file, at: Some(at) })
    };
    let own = sites.chunk_by(|one, other| one.file == other.file);
    let own = own.map(|part| (part[0].file, part.iter().map(|site| site.at).collect()));
    let others = files.into_iter().filter_map(|file| Some((file, uses_of(generation.facts(file)?, new).collect())));
    own.chain(others).find_map(changed)
}

/// An interface that asks for the new name. A method makes its type fit it, and a program can ask any value whether it does.
/// Whatever embeds the type around a member can have that method from elsewhere as well, and no dot says that the member
/// hides or meets it.
fn behind_interfaces(generation: &Generation, own: &[(FileId, &Decl)], name: Name) -> Option<Doubt> {
    let rules = generation.facts(own.first()?.0)?.rules();
    // Where a type says itself what it fits, a method alone makes no difference.
    if rules.related.is_some() {
        return None;
    }
    let is_near = |file: FileId| own.iter().any(|(own, _)| generation.unit(*own) == generation.unit(file));
    let mut named = members_of(generation, name, Vec::new()).into_iter();
    let (file, at, _) = named.find(|(file, _, decl)| {
        // A lower-case name of another package is another name.
        decl.flags.has(Flags::SIGNATURE) && (decl.flags.has(Flags::EXPORTED) || is_near(*file))
    })?;
    let is_met = |(file, decl): &(FileId, &Decl)| {
        decl.flags.has(Flags::METHOD) || decl.flags.has(Flags::MEMBER) && is_embedded(generation, *file, decl.container)
    };
    own.iter().any(is_met).then_some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
}

/// Whether some type embeds the one with a path, also under another name: an alias, or a type that is made from it.
fn is_embedded(generation: &Generation, file: FileId, path: TypePath) -> bool {
    let mut open = vec![(file, path)];
    let mut known = HashSet::new();
    while let Some((home, path)) = open.pop() {
        if !known.insert((home, path)) {
            continue;
        }
        let Some(facts) = generation.facts(home) else { continue };
        let own = facts.decls.iter().find(|(_, decl)| is_type(decl.kind) && decl.path == path);
        let Some(name) = own.map(|(_, decl)| facts.name(decl.name)) else { continue };
        let mut files = generation.mentions().of([About::Name(name)]);
        // Only its own file knows a type that a function declares.
        files.push(home);
        for file in files {
            let Some(facts) = generation.facts(file) else { continue };
            count(Work::PartsCompared, facts.bases.len());
            let is_meant = |term| name_in(facts, term).is_some_and(|id| facts.name(facts.uses[id].name) == name);
            for base in facts.bases.iter().filter(|base| is_meant(base.term)) {
                if base.kind == BaseKind::Embeds {
                    return true;
                }
                open.push((file, base.of));
            }
        }
    }
    false
}

/// Whether the scopes around a name say what it means. Those of a private name are the bodies of classes, and an enum
/// reads its own members by their bare names.
fn is_lexical(facts: &FileFacts, decl: &Decl) -> bool {
    let is_bare = || facts.text(decl.name).starts_with('#') || has_parts(facts, &facts.scopes[decl.scope]);
    if decl.flags.has(Flags::MEMBER) {
        is_bare()
    } else {
        decl.kind != DeclKind::Label
    }
}

/// The places a declaration binds, including clauses where a type switch binds an unused name.
fn binds_at(facts: &FileFacts, id: DeclId) -> impl Iterator<Item = (ScopeId, Meaning, u32)> + '_ {
    let decl = &facts.decls[id];
    let written = (decl.visible_from != u32::MAX).then_some(decl);
    let clauses = if written.is_some() { &[] } else { &facts.decls.as_slice()[id.index() + 1..] };
    let copies = clauses
        .iter()
        .take_while(move |each| facts.scopes[decl.scope].span.contains(each.span))
        .filter(move |each| each.narrows == Some(id));
    written.into_iter().chain(copies).map(|each| (each.scope, each.meaning, each.visible_from))
}

fn bindings(facts: &FileFacts, at: UseId) -> impl Iterator<Item = (ScopeId, Meaning, u32)> + '_ {
    let each = &facts.uses[at];
    let decl = match each.place {
        Place::Declaration(id) if is_lexical(facts, &facts.decls[id]) => Some(id),
        _ => None,
    };
    let import = match each.place {
        Place::Import(id) | Place::ImportAlias(id) => {
            let import = &facts.imports[id];
            let meaning = if import.type_only { Meaning::TYPE | Meaning::NAMESPACE } else { Meaning::ANY };
            (import.local_span == Some(each.span)).then_some((import.scope, meaning, 0))
        }
        _ => None,
    };
    decl.into_iter().flat_map(move |id| binds_at(facts, id)).chain(import)
}

/// What holds a bare name: its scope, or an enum or a namespace with all of its parts.
fn room(facts: &FileFacts, id: ScopeId) -> u64 {
    let scope = &facts.scopes[id];
    if has_parts(facts, scope) {
        scope.container
    } else {
        id.index() as u64
    }
}

/// The rooms from a use up to the one that holds what it means, or nothing if they do not decide about it.
fn between(facts: &FileFacts, at: UseId) -> Option<impl Iterator<Item = u64> + '_> {
    let each = &facts.uses[at];
    let is_private = matches!(each.place, Place::Member(_)) && facts.text(each.name).starts_with('#');
    if !is_private && each.place != Place::Bare {
        return None;
    }
    let around = || facts.scopes_from(each.scope).map(|(scope, _)| room(facts, scope));
    let holder = match each.lexical {
        Lexical::Local(id) => Some(room(facts, facts.decls[id].scope)),
        Lexical::Import(id) => Some(room(facts, facts.imports[id].scope)),
        _ if is_private => {
            let known = uses_of(facts, facts.name(each.name)).flat_map(|at| bindings(facts, at));
            let known: Vec<_> = known.map(|(scope, _, _)| room(facts, scope)).collect();
            around().find(|room| known.contains(room))
        }
        Lexical::Free | Lexical::Unsure | Lexical::Among(_) => None,
    };
    Some(around().take_while(move |room| Some(*room) != holder))
}

/// The files with the name that share the room of a declaration: the top of a package or of all scripts, and the parts
/// of an enum or a namespace.
fn beside(generation: &Generation, file: FileId, decl: &Decl, name: Name) -> Vec<FileId> {
    let Some(facts) = generation.facts(file) else { return Vec::new() };
    let scope = &facts.scopes[decl.scope];
    if scope.kind != ScopeKind::Module && !has_parts(facts, scope) {
        return Vec::new();
    }
    let reader = generation.reader();
    let is_apart =
        |other| matches!((facts.rules().relation)(&reader, file, other), Relation::Paired | Relation::Separate);
    let mut found = generation.mentions().of([About::Name(name)]);
    found.retain(|other| share_names(generation, file, *other) && !is_apart(*other));
    found
}

fn in_scopes(generation: &Generation, own: &[Declared], sites: &[Site], name: Name) -> Option<Doubt> {
    let mut meaning: Option<Meaning> = None;
    let mut rooms = HashedMap::default();
    let mut files = Vec::new();
    let add = |rooms: &mut HashedMap<_, (u32, bool)>, at, start: u32, owns| {
        let (from, declaring) = rooms.entry(at).or_insert((start, owns));
        *from = start.min(*from);
        *declaring |= owns;
    };
    for each in own {
        let facts = generation.facts(each.file)?;
        let decl = &facts.decls[each.decl];
        meaning = Some(meaning.map_or(decl.meaning, |one| one | decl.meaning));
        if !is_lexical(facts, decl) {
            continue;
        }
        files.push(each.file);
        for (scope, _, from) in binds_at(facts, each.decl) {
            add(&mut rooms, (each.file, room(facts, scope)), from, true);
        }
        for other in beside(generation, each.file, decl, name) {
            files.push(other);
            add(&mut rooms, (other, room(facts, decl.scope)), 0, true);
        }
    }
    // An import can give a property a variable of the same name: `const { name } = require("./module")`.
    for site in sites {
        let facts = generation.facts(site.file)?;
        if matches!(facts.uses[site.at].place, Place::Import(_)) {
            for (scope, _, from) in bindings(facts, site.at) {
                add(&mut rooms, (site.file, room(facts, scope)), from, false);
            }
        }
    }
    let is_given = |(file, room): &&(FileId, u64)| {
        let names = generation.facts(*file).map(|facts| (facts.rules().given_names)(&generation.file(*file).path));
        let is_top = *room == Builder::module_scope().index() as u64;
        is_top && names.is_some_and(|names| names.iter().any(|each| Name::new(each) == name))
    };
    if let Some((file, _)) = rooms.keys().filter(is_given).min() {
        return Some(Doubt { kind: DoubtKind::Taken, file: *file, at: None });
    }
    // Where a bare name can be a member, a variable of the new name takes it over.
    let has_bare_members = generation.facts(own.first()?.file)?.rules().reaches(At::Bare, Reach::Member);
    let meaning = meaning.filter(|_| has_bare_members || !rooms.is_empty())?;
    files.extend(sites.iter().map(|site| site.file));
    generation.mentions().sort(&mut files);
    let captured = |file, at| Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) });
    let mut taken = HashedMap::default();
    for file in files {
        let facts = generation.facts(file)?;
        for at in uses_of(facts, name) {
            for (scope, other, from) in bindings(facts, at) {
                let room = room(facts, scope);
                if let Some(&(_, declaring)) = rooms.get(&(file, room)) {
                    let is_code = matches!(facts.scopes[scope].kind, ScopeKind::Function | ScopeKind::Block);
                    let kind = if !is_code && declaring { DoubtKind::Taken } else { DoubtKind::Captured };
                    return Some(Doubt { kind, file, at: Some(at) });
                }
                for one in other.each() {
                    let old: &mut (u32, UseId) = taken.entry((file, room, one.index())).or_insert((from, at));
                    if from < old.0 {
                        *old = (from, at);
                    }
                }
            }
            let is_meant = facts.uses[at].usage.meaning(facts.rules()).overlaps(meaning);
            let mut nearer = between(facts, at).filter(|_| is_meant).into_iter().flatten();
            let start = facts.uses[at].span.start;
            if nearer.any(|room| rooms.get(&(file, room)).is_some_and(|&(from, _)| from <= start)) {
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
        let start = facts.uses[site.at].span.start;
        let visible =
            |room, one: Meaning| taken.get(&(site.file, room, one.index())).filter(|&&(from, _)| from <= start);
        let nearer = between(facts, site.at)?.find_map(|room| meaning.each().find_map(|one| visible(room, one)));
        captured(site.file, nearer?.1)
    })
}

/// The modules from which others take a declaration by the name that it has, and would by a new one: its own ones, and those
/// that pass it on without a clause that keeps the name.
fn ways_out(generation: &Generation, own: &HashSet<Declared>, name: Name) -> HashSet<FileId> {
    // `module.exports = name` gives away a value, and the name of it to nobody.
    let own = own.iter().map(|each| each.file).filter(|file| generation.passes(*file).clause(name).is_some());
    let own: Vec<_> = own.collect();
    let mut ways = references::ways_out(generation, &own, About::PassesOn);
    ways.retain(|&module| generation.passed().follows(generation, Given { module, name }, &own) == Some(true));
    ways
}

/// Whoever takes the new name from the module of an export finds something else there now, or nothing.
fn in_modules(generation: &Generation, targets: &HashSet<Declared>, (old, new): (Name, Name)) -> Vec<Doubt> {
    let is_exported = |each: &&Declared| {
        each.get(generation).is_some_and(|decl| {
            let is_top = !decl.flags.has(Flags::MEMBER) && decl.scope == Builder::module_scope();
            decl.flags.has(Flags::EXPORTED) && (is_top || decl.container == EXPORTS_PATH)
        })
    };
    let own: HashSet<_> = targets.iter().filter(is_exported).copied().collect();
    let facts = own.iter().next().and_then(|each| generation.facts(each.file));
    if facts.is_none_or(|facts| facts.rules().exported.is_none()) {
        return Vec::new();
    }
    let ways = ways_out(generation, &own, old);
    let is_way = |target: ImportTarget| matches!(target, ImportTarget::File(file) if ways.contains(&file));
    let named = generation.mentions().of([About::Name(new)]).into_iter().filter_map(|file| {
        let (facts, results, leads) = (generation.facts(file)?, generation.results(file)?, generation.imports(file)?);
        let is_public = |name| facts.name(name) == new;
        if ways.contains(&file) && facts.exports.iter().any(|(_, each)| each.name.is_some_and(is_public)) {
            return Some(Doubt { kind: DoubtKind::Exported, file, at: uses_of(facts, new).next() });
        }
        let found = uses_of(facts, new).find(|at| match facts.uses[*at].place {
            Place::Import(import) => leads.targets_of(import).any(is_way),
            Place::ReExport(export) => leads.exports_of(export).any(is_way),
            Place::Member(of) => match facts.terms[of] {
                Term::Name(module) => {
                    let mut modules = results.modules(module);
                    modules.any(|module| matches!(module, Module::File(file) if ways.contains(&file)))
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
    let mut each: Vec<_> = ways.iter().copied().collect();
    generation.mentions().sort(&mut each);
    let others = each.into_iter().filter_map(|way| Some((way, generation.facts(way)?, generation.imports(way)?)));
    let mut stars = others.filter(|(_, facts, leads)| {
        let stars = facts.exports.iter().filter(|(_, export)| matches!(export.target, ExportTarget::Star { .. }));
        let mut modules = stars.flat_map(|(id, _)| leads.exports_of(id).collect::<Vec<_>>());
        modules.any(
            |target| matches!(target, ImportTarget::File(module) if generation.passes(module).clause(new).is_some()),
        )
    });
    if found.is_empty() {
        found.extend(stars.next().map(|(file, ..)| Doubt { kind: DoubtKind::Exported, file, at: None }));
    }
    found
}
