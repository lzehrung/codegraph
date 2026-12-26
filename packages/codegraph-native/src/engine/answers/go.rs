//! What belongs to a Go declaration besides its uses.

use std::collections::HashSet;

use super::outside::{first_name, Handing};
use super::references::references;
use super::{Declared, DoubtKind, Purpose, Related, Twins};
use crate::engine::facts::{is_own_file, BaseKind, DeclKind, FileFacts, Flags, Place, Term, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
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
            BuildRelation::Rival => return Twins { rival: Some(Declared { file, decl: first }), ..Twins::default() },
            BuildRelation::Paired => {
                if let Some(twin) = std::iter::once(first).chain(peers).find(|&id| exact(id)) {
                    paired.push(Declared { file, decl: twin });
                }
            }
            BuildRelation::Separate => {}
        }
    }
    Twins { paired, ..Twins::default() }
}

/// What stands against a new name for a method. A value of its type goes to a type of another module, which can ask for the
/// method and nobody here knows. A type that embeds this one has the method as well.
pub(crate) fn related(generation: &Generation, targets: &[Declared], _: Option<Name>, threads: usize) -> Related {
    let mut found = Related::default();
    let is_method = |flags: Flags| flags.has(Flags::MEMBER) && flags.has(Flags::METHOD) && flags.has(Flags::EXPORTED);
    let methods = targets.iter().filter_map(|each| {
        let decl = each.get(generation).filter(|decl| is_method(decl.flags))?;
        Some((each.file, generation.facts(each.file)?, decl))
    });
    let owners = methods.clone().filter_map(|(file, facts, decl)| {
        let Some(receiver) = decl.signature.and_then(|id| facts.signatures[id].receiver) else {
            // A method of an interface stands in its type.
            return Some(Declared { file, decl: facts.first_with_path(decl.container)? });
        };
        let Term::Name(id) = facts.terms[receiver] else { return None };
        Declared::all(generation, file, generation.results(file)?, id).next()
    });
    let mut open: Vec<_> = owners.collect();
    let mut seen: HashSet<_> = open.iter().copied().collect();
    let Some(member) = methods.map(|(_, facts, decl)| facts.text(decl.name)).next() else { return found };
    while let Some(owner) = open.pop() {
        let types = HashSet::from([owner]);
        let handing = Handing { generation, types: &types, member };
        let uses = references(generation, owner, Purpose::ReadMeaning, threads);
        for part in uses.sites.chunk_by(|one, other| one.file == other.file) {
            let file = part[0].file;
            let Some(facts) = generation.facts(file) else { continue };
            if let Some(doubt) = handing.find(file) {
                found.obstacles.push(doubt);
                return found;
            }
            let is_meant = |id: UseId| part.iter().any(|site| site.at == id);
            let embeds = facts.bases.iter().filter(|base| base.kind == BaseKind::Embeds);
            let outer = embeds.filter(|base| first_name(facts, base.term).is_some_and(is_meant));
            let outer = outer.filter_map(|base| Some(Declared { file, decl: facts.first_with_path(base.of)? }));
            open.extend(outer.filter(|outer| seen.insert(*outer)));
        }
    }
    found
}

/// A type of another module can ask for any method, and so can the parameter of a function there. Of the predeclared types
/// only `error` asks for one.
pub(crate) fn asks_for(facts: &FileFacts, id: UseId, member: &str) -> bool {
    let each = &facts.uses[id];
    matches!(each.place, Place::Member(_)) || member == "Error" && facts.text(each.name) == "error"
}

/// No form works out a name, but the language itself starts `main` and `init`.
pub(crate) fn unproven(generation: &Generation, target: Declared) -> Option<DoubtKind> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    let name = facts.text(decl.name);
    let is_main = name == "main" && facts.package.is_some_and(|package| facts.text(package) == "main");
    let is_started = decl.kind == DeclKind::Function && !decl.flags.has(Flags::MEMBER) && (is_main || name == "init");
    is_started.then_some(DoubtKind::Fixed)
}
