//! What a file depends on where files share their names and nobody imports one: the files that declare what its names mean,
//! and the packages that it brings names from. Documentation counts for nothing, because nothing of it runs.

use std::collections::HashSet;

use super::graph::{in_turn, is_unrun};
use super::{name_in, Declared};
use crate::engine::facts::{FileFacts, Flags, Place, ScopeId, ScopeKind, Typing, UseId};
use crate::engine::generation::Generation;
use crate::engine::name::HashedMap;
use crate::engine::resolve::{ImportTarget, Resolution, Target};
use crate::engine::rules::{Rules, Sharing};
use crate::engine::tables::FileId;

/// One file or package that a file depends on.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Dependency {
    /// The namespace that the first name comes from, or that name if it stands in none.
    pub from: String,
    pub target: ImportTarget,
    /// Whether the name comes from elsewhere. For the namespaces around the code nobody has to write anything.
    pub is_brought: bool,
    /// Whether only a likely use says so.
    pub is_likely: bool,
}

/// The dependencies of each of these files that has no imports to say so. Without `has_edges` only those that its module shows.
pub(crate) fn dependencies(
    generation: &Generation,
    files: &[FileId],
    has_edges: bool,
    threads: usize,
) -> HashedMap<FileId, Vec<Dependency>> {
    let is_wanted = |rules: &Rules| has_edges || !rules.depends_silently;
    let is_silent = |rules: &Rules| rules.sharing == Sharing::Program && !rules.takes_text && is_wanted(rules);
    let shares = |file: &FileId| generation.head(*file).is_some_and(|facts| is_silent(facts.rules()));
    let files: Vec<_> = files.iter().copied().filter(shares).collect();
    let each = in_turn(generation, &files, threads, |generation, file| of_file(generation, file).unwrap_or_default());
    files.iter().copied().zip(each).collect()
}

fn of_file(generation: &Generation, file: FileId) -> Option<Vec<Dependency>> {
    let (facts, results) = generation.facts(file).zip(generation.results(file))?;
    let mut found: Vec<Dependency> = Vec::new();
    for name in brought(facts) {
        let target = match results.of(name) {
            Resolution::External => ImportTarget::Outside,
            result if result.is_found() => continue,
            _ => ImportTarget::Missing,
        };
        let from = path_of(facts, name);
        if !found.iter().any(|known| known.from == from) {
            found.push(Dependency { from, target, is_brought: !facts.rules().depends_silently, is_likely: false });
        }
    }
    let spaces = facts.scopes.iter().filter(|(_, scope)| scope.kind == ScopeKind::Namespace);
    let around: HashSet<_> = spaces.map(|(id, _)| space_of(facts, id)).collect();
    let mut known = HashSet::from([file]);
    // An explicit import already contributes these edges to the module.
    if let Some(imports) = generation.imports(file) {
        for target in imports.targets.iter().chain(imports.other_targets.iter().map(|(_, target)| target)) {
            if let ImportTarget::File(file) = target {
                known.insert(*file);
            }
        }
    }
    for (id, each) in facts.uses.iter() {
        let (one, several) = match results.of(id) {
            Resolution::Target(symbol) => (Some(Target::Declaration(symbol)), &[][..]),
            Resolution::Several(set) => (None, &results.sets[set as usize].targets[..]),
            Resolution::OneOf(_) if facts.rules().takes_found => match generation.likely(file, id) {
                Some(Resolution::Target(symbol)) => (Some(Target::Declaration(symbol)), &[][..]),
                _ => continue,
            },
            _ => continue,
        };
        let is_likely = matches!(results.of(id), Resolution::OneOf(_));
        for target in one.iter().chain(several) {
            let Target::Declaration(symbol) = target else { continue };
            if known.contains(&symbol.file) || is_unrun(facts, each.scope) {
                continue;
            }
            let Some(there) = generation.facts(symbol.file) else { continue };
            let Some(Declared { decl, .. }) = Declared::of_symbol(generation, *symbol) else { continue };
            if !(facts.rules().depends)(facts, results, id, &there.decls[decl]) {
                continue;
            }
            known.insert(symbol.file);
            let space = space_of(there, there.decls[decl].scope);
            let is_brought = !space.is_empty() && !around.contains(&space);
            let from = if space.is_empty() { facts.text(each.name).to_string() } else { space };
            found.push(Dependency { from, target: ImportTarget::File(symbol.file), is_brought, is_likely });
        }
    }
    Some(found)
}

/// The names of the namespaces and types that the file makes known to its code, or gives another name.
fn brought(facts: &FileFacts) -> impl Iterator<Item = UseId> + '_ {
    // The bases of a type belong to its declaration, and those of a block to none.
    let blocks = facts.bases.iter().filter(|base| base.at.is_some() && facts.first_with_path(base.of).is_none());
    let aliases = facts.decls.iter().filter(|(_, decl)| decl.flags.has(Flags::ALIAS) && !decl.flags.has(Flags::MEMBER));
    let named = aliases.filter_map(|(_, decl)| if let Typing::Written(term) = decl.typing { Some(term) } else { None });
    let names = blocks.map(|base| base.term).chain(named).filter_map(|term| name_in(facts, term));
    // An import says itself where it leads.
    names.filter(|name| !matches!(facts.uses[*name].place, Place::Import(_)))
}

/// A name with all that stands in front of it: `System.Text.Json`.
fn path_of(facts: &FileFacts, name: UseId) -> String {
    let before = |at: &UseId| match facts.uses[*at].place {
        Place::Member(of) => name_in(facts, of),
        _ => None,
    };
    let mut names: Vec<_> =
        std::iter::successors(Some(name), before).map(|at| facts.text(facts.uses[at].name)).collect();
    names.reverse();
    names.join(".")
}

/// The namespace around a scope, with those around it.
fn space_of(facts: &FileFacts, scope: ScopeId) -> String {
    let spaces = facts.scopes_from(scope).filter(|(_, scope)| scope.kind == ScopeKind::Namespace);
    let mut names: Vec<_> =
        spaces.filter_map(|(_, scope)| scope.decl).map(|space| facts.text(facts.decls[space].name)).collect();
    names.reverse();
    names.join(".")
}
