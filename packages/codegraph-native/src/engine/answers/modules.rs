//! The name of a whole module: what it opens, and the places that write it. For a module that is one file they stand in
//! the whole project. A package of several files has its name from the import in each file, and only there.

use std::collections::HashSet;

use super::references::{lost_takers, spellings, unfollowed, Unread, Walked, Ways};
use super::{Doubt, DoubtKind, How, References, Site, Through};
use crate::engine::facts::{ExportTarget, Family, FileFacts, ImportId, ImportKind, Manner, Place, UseId, WHOLE};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::{FileResults, ImportTarget, Module, Reason, Target};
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
    let address = (family.rules().module_name)(&generation.file(module.file).path, Some(own));
    if matches!(address, Some(crate::engine::rules::ModuleName::Relative(_))) {
        found.doubts.push(Doubt { file: module.file, at: None, kind: DoubtKind::UnresolvedImport });
    }
    let (files, names, public) = match module.import {
        Some(_) => (vec![module.file], Names::default(), Names::default()),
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
                // The path of a package is no use of its name.
                Place::Address(_) if module.import.is_some() => continue,
                // An object only has the names that somebody gives away.
                Place::Member(_) => public.contains(&facts.name(each.name)),
                Place::Key(_) | Place::Address(_) => false,
                _ if module.import.is_some() => named.is_empty(),
                _ => names.contains(&facts.name(each.name)),
            };
            let is_it = named.contains(&module);
            if is_it {
                let how = if each.manner == Manner::Tentative { How::Tentative } else { how };
                found.sites.push(Site { file, at: id, how, through: Through::of(facts, results, id) });
            }
            let is_candidate =
                || results.candidates(id).is_none_or(|set| set.targets.contains(&Target::File(module.file)));
            let kind = match results.open(id) {
                _ if (is_it || can_be) && facts.is_broken(each.span) => DoubtKind::SyntaxError,
                _ if (is_it || can_be) && each.manner == Manner::Tentative => DoubtKind::OpenUse(Reason::Unsupported),
                Some(reason) if can_be && is_candidate() => DoubtKind::of(reason),
                _ => continue,
            };
            found.doubts.push(Doubt { kind, file, at: Some(id) });
        }
    }
    // A file has one name for a package. Only where nothing leads to it, any can be the one that the package gives itself,
    // which its path need not say.
    if let Some(known) = found.sites.first().filter(|_| module.import.is_some()).map(|site| own.uses[site.at].name) {
        found.doubts.retain(|doubt| doubt.at.is_none_or(|at| own.uses[at].name == known));
    }
    found.steps = Some((Ways, Walked, Unread));
    found
}

/// Whether an import of a file that leads nowhere asks for a module of this name.
fn misses(generation: &Generation, file: FileId, name: Name) -> bool {
    let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return true };
    count(Work::ClausesSeen, facts.imports.len());
    facts.imports.iter().any(|(id, import)| {
        let is_taken = matches!(import.kind, ImportKind::Named(taken) if facts.name(taken) == name);
        let is_last = || import.from.rsplit('.').next().is_some_and(|word| Name::new(word) == name);
        (is_taken || is_last()) && leads.targets_of(id).any(|target| target == ImportTarget::Missing)
    })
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
    let mut files = mentions.of([About::Takes(module), About::Runs(module), About::PassesOn(module)]);
    // An import that finds no package can lead to every file.
    let own = match (family.rules().module_name)(&generation.file(module).path, generation.facts(module)) {
        Some(crate::engine::rules::ModuleName::Directory { name, .. } | crate::engine::rules::ModuleName::Relative(name)) => Some(Name::new(name)),
        _ => None,
    };
    let can_mean = |file: &FileId| own.is_none_or(|own| misses(generation, *file, own));
    let astray = mentions.of([About::Strays(family)]).into_iter().filter(can_mean);
    doubts.extend(astray.map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file, at: None }));
    let (mut names, mut public, mut held) = (Names::default(), Names::default(), Names::default());
    for &file in &files {
        let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
        count(Work::ClausesSeen, facts.imports.len() + facts.exports.len());
        let is_it = |target: ImportTarget| target == ImportTarget::File(module);
        let is_whole = |kind| matches!(kind, ImportKind::Namespace | ImportKind::Whole);
        let all = facts.imports.iter().filter(|(id, each)| is_whole(each.kind) && leads.targets_of(*id).any(is_it));
        let taken = leads.holds.iter().filter(|(_, held)| *held == module).map(|(id, _)| *id);
        let here: HashSet<_> = all.map(|(id, _)| id).chain(taken).filter_map(|id| facts.imports[id].local).collect();
        // Without clauses, others can take each of them from here.
        for name in here.iter().filter(|_| facts.rules().exported.is_none()).map(|name| facts.name(*name)) {
            names.insert(name);
            public.insert(name);
            spellings(generation, name, vec![file], &mut names, &mut public);
        }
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
            doubts.extend(unfollowed(generation, file));
        }
        held.extend(here.into_iter().map(|name| facts.name(name)));
    }
    // Behind a dot, a package has its modules by the names that they have.
    names.extend(own);
    public.extend(own);
    files.extend(mentions.of(names.iter().map(|name| About::Name(*name))));
    files.retain(|file| generation.facts(*file).is_some_and(|it| it.language.family() == family && !it.is_opaque));
    mentions.sort(&mut files);
    doubts.extend(lost_takers(generation, module, names.clone()));
    names.extend(held);
    (files, names, public)
}
