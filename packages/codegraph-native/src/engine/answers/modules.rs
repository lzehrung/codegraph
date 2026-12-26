//! The name of a whole module: what it opens, and the places that write it. For a module that is one file they stand in
//! the whole project. A package of several files has its name from the import in each file, and only there.

use std::collections::HashSet;

use super::references::{lost_takers, spellings, unfollowed, Unread, Walked, Ways};
use super::{Doubt, DoubtKind, How, References, Site, Through};
use crate::engine::facts::{ExportTarget, Family, FileFacts, ImportId, ImportKind, Place, UseId, WHOLE};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::{FileResults, ImportTarget, Module};
use crate::engine::rules::Sharing;
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// What the name of a module opens: a file, or the import that binds a package of several files in this one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ModuleName {
    pub file: FileId,
    pub import: Option<ImportId>,
}

impl ModuleName {
    /// The modules that a token names, first the one for a reader.
    pub(super) fn all(file: FileId, facts: &FileFacts, results: &FileResults, id: UseId) -> Vec<Self> {
        if facts.rules().sharing != Sharing::Package {
            let of_file =
                |module| if let Module::File(file) = module { Some(Self { file, import: None }) } else { None };
            return results.modules(id).filter_map(of_file).collect();
        }
        // The import gives the name of a package its meaning, wherever it leads itself.
        let import = match facts.uses[id].place {
            Place::Address(import) => import,
            // What a dot import brings along are names of the package.
            Place::Bare | Place::ImportAlias(_) => Through::of(facts, results, id)
                .map(|through| through.import)
                .filter(|import| facts.imports[*import].kind == ImportKind::Namespace),
            _ => None,
        };
        import.map(|import| Self { file, import: Some(import) }).into_iter().collect()
    }
}

type Names = HashedSet<Name>;

/// Every place that writes the name of a module, and whatever could be another one.
pub(crate) fn module_references(generation: &Generation, module: ModuleName, threads: usize) -> References {
    let mut found = References::default();
    let Some(own) = generation.facts(module.file) else { return found };
    let (mentions, family) = (generation.mentions_with(threads), own.language.family());
    let (files, names, public) = match module.import {
        Some(_) => (vec![module.file], names_of_package(generation, own, module), Names::default()),
        None => ways_to_file(generation, module.file, family, &mut found.doubts),
    };
    let mut unread = mentions.of([About::Unread(family), About::Replaced(family)]);
    unread.retain(|file| module.import.is_none() || *file == module.file);
    found.doubts.extend(unread.into_iter().map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
    generation.resolve(&files, threads);
    let how = if module.import.is_some() { How::Exact } else { How::Import };
    for file in files {
        let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { continue };
        count(Work::UsesSeen, facts.uses.len());
        for (id, each) in facts.uses.iter() {
            let named = ModuleName::all(file, facts, results, id);
            let can_be = match each.place {
                // The path of a package is no use of its name, and one to a missing file is no path to another one.
                Place::Address(_) if module.import.is_some() => continue,
                Place::Address(_) => !facts.text(each.name).starts_with('.'),
                // An object only has the names that somebody gives away.
                Place::Member(_) => public.contains(&facts.name(each.name)),
                Place::Key(_) => false,
                _ => names.contains(&facts.name(each.name)) && (module.import.is_none() || named.is_empty()),
            };
            let is_it = named.contains(&module);
            if is_it {
                found.sites.push(Site { file, at: id, how, through: Through::of(facts, results, id) });
            }
            let kind = match results.open(id) {
                _ if (is_it || can_be) && facts.is_broken(each.span) => DoubtKind::SyntaxError,
                Some(reason) if can_be => DoubtKind::of(reason),
                _ => continue,
            };
            found.doubts.push(Doubt { kind, file, at: Some(id) });
        }
    }
    found.steps = Some((Ways, Walked, Unread));
    found
}

/// What the file of an import calls its package. If nothing there leads to it, any name can be the one that it gives
/// itself, which its path need not say.
fn names_of_package(generation: &Generation, own: &FileFacts, module: ModuleName) -> Names {
    let Some(results) = generation.results(module.file) else { return Names::default() };
    let is_it = |id: UseId| ModuleName::all(module.file, own, results, id).contains(&module);
    let named = own.uses.iter().filter(|(id, each)| !matches!(each.place, Place::Address(_)) && is_it(*id));
    let names: Names = named.map(|(_, each)| own.name(each.name)).collect();
    if names.is_empty() {
        own.names.iter().map(|(_, text)| text.name).collect()
    } else {
        names
    }
}

/// The files that can name a module, the names it has there, and those of them that exports give it. An export hands it on
/// under a name that goes on from there like the one of any declaration.
fn ways_to_file(
    generation: &Generation,
    module: FileId,
    family: Family,
    doubts: &mut Vec<Doubt>,
) -> (Vec<FileId>, Names, Names) {
    let mentions = generation.mentions();
    let leading = [About::Takes(module), About::Runs(module), About::PassesOn(module), About::Misses(family)];
    let mut files = mentions.of(leading);
    let (mut names, mut public, mut held) = (Names::default(), Names::default(), Names::default());
    for &file in &files {
        let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
        count(Work::ClausesSeen, facts.imports.len() + facts.exports.len());
        let is_it = |target: ImportTarget| target == ImportTarget::File(module);
        let is_whole = |kind| matches!(kind, ImportKind::Namespace | ImportKind::Whole);
        let all = facts.imports.iter().filter(|(id, each)| is_whole(each.kind) && leads.targets_of(*id).any(is_it));
        let here: HashSet<_> = all.filter_map(|(_, import)| import.local).collect();
        for (id, export) in facts.exports.iter() {
            let is_given = match &export.target {
                ExportTarget::Local(name) => here.contains(name),
                ExportTarget::From { imported, .. } if facts.text(*imported) != WHOLE => false,
                ExportTarget::From { .. } | ExportTarget::Namespace { .. } => leads.exports_of(id).any(is_it),
                _ => false,
            };
            let Some(name) = export.name.filter(|_| is_given).map(|name| facts.name(name)) else { continue };
            names.insert(name);
            public.insert(name);
            spellings(generation, name, vec![file], &mut names, &mut public);
            doubts.extend(unfollowed(generation, file, false));
        }
        held.extend(here.into_iter().map(|name| facts.name(name)));
    }
    files.extend(mentions.of(names.iter().map(|name| About::Name(*name))));
    files.retain(|file| generation.facts(*file).is_some_and(|it| it.language.family() == family && !it.is_opaque));
    mentions.sort(&mut files);
    doubts.extend(lost_takers(generation, module, names.clone()));
    names.extend(held);
    (files, names, public)
}
