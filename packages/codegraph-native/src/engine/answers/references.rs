//! Every use of a declaration, and every place that keeps the list from being called complete.

use super::{is_type, Declared, How};
use crate::engine::facts::{DeclKind, FileFacts, Flags, Place, Usage, Use, UseId};
use crate::engine::generation::{Generation, Outcome};
use crate::engine::parallel;
use crate::engine::resolve::{Reason, Resolution};
use crate::engine::tables::FileId;

/// One use of the declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Site {
    pub file: FileId,
    pub at: UseId,
    pub how: How,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum DoubtKind {
    /// A listed file has no facts, so nobody knows what it says.
    UnreadableFile,
    /// The name stands in text the parser could not read.
    SyntaxError,
    /// An import that could lead to the declaration leads nowhere.
    UnresolvedImport,
    /// A use of the same name without a certain target.
    OpenUse(Reason),
    /// Another declaration must change its name with this one, although no use connects them.
    Linked,
    /// One token stands for this declaration and for another one.
    SharedToken,
}

impl DoubtKind {
    /// Its number on the other side of the boundary. An open use carries its reason.
    pub(crate) fn code(self) -> u32 {
        match self {
            Self::UnreadableFile => 0,
            Self::SyntaxError => 1,
            Self::UnresolvedImport => 2,
            Self::Linked => 3,
            Self::SharedToken => 4,
            Self::OpenUse(reason) => 16 + reason as u32,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Doubt {
    pub kind: DoubtKind,
    pub file: FileId,
    pub at: Option<UseId>,
}

#[derive(Debug, Default)]
pub(crate) struct References {
    pub sites: Vec<Site>,
    pub doubts: Vec<Doubt>,
    /// Declarations that belong to the same name, such as the twin for another build.
    pub twins: Vec<Declared>,
}

/// Whether the caller wants to read about the uses or to change them all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Purpose {
    Read,
    Rename,
}

pub(crate) fn references(generation: &Generation, target: Declared, purpose: Purpose) -> References {
    let mut found = References::default();
    let Some(facts) = generation.facts(target.file) else { return found };
    let decl = &facts.decls[target.decl];
    let name = facts.name(decl.name);
    found.twins = twins(generation, target);
    let family = facts.language.family();
    let one_file = decl.flags.has(Flags::LOCAL);
    let mentions = |file: &FileId| {
        let other = generation.facts(*file);
        other.is_some_and(|other| other.language.family() == family && other.mentions(name))
    };
    let files: Vec<_> = match one_file {
        true => vec![target.file],
        false => generation.listed().iter().copied().filter(mentions).collect(),
    };
    // Resolving is the expensive part, and it is only shared out when many files were never asked about.
    let open = files.iter().filter(|file| !generation.is_resolved(**file)).count();
    if open > 1 {
        parallel::map(&files, parallel::threads_for(open, 0), |file| {
            generation.results(*file);
        });
    }
    for file in files {
        collect(generation, file, target, purpose, &mut found);
    }
    if !one_file {
        let unreadable = |file: &&FileId| {
            let each = generation.file(**file);
            let same_family = each.language.is_some_and(|language| language.family() == family);
            same_family && matches!(each.outcome, Outcome::Failed(_) | Outcome::NoText)
        };
        let doubt = |file: &FileId| Doubt { kind: DoubtKind::UnreadableFile, file: *file, at: None };
        found.doubts.extend(generation.listed().iter().filter(unreadable).map(doubt));
    }
    found
}

fn collect(generation: &Generation, file: FileId, target: Declared, purpose: Purpose, found: &mut References) {
    let (Some(facts), Some(results)) = (generation.facts(file), generation.results(file)) else { return };
    let Some(owner) = generation.facts(target.file) else { return };
    let decl = &owner.decls[target.decl];
    let name = owner.name(decl.name);
    for (id, each) in facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name) {
        let resolution = results.uses[id.index()];
        let doubt = |kind| Doubt { kind, file, at: Some(id) };
        if let Some(reached) = Declared::of(generation, file, resolution) {
            let hit = reached == target || found.twins.contains(&reached);
            if hit && !matches!(each.place, Place::Declaration(_)) {
                found.sites.push(Site { file, at: id, how: How::of(generation, file, id, reached) });
            }
            if purpose == Purpose::Rename && hit && shares_token(facts, id) {
                found.doubts.push(doubt(DoubtKind::SharedToken));
            }
            continue;
        }
        let (Resolution::Ambiguous(reason) | Resolution::Unresolved(reason)) = resolution else { continue };
        if !could_mean(each, decl.kind, decl.flags) {
            continue;
        }
        let broken = facts.errors.iter().any(|error| error.overlaps(each.span));
        found.doubts.push(doubt(match reason {
            _ if broken => DoubtKind::SyntaxError,
            Reason::MissingModule => DoubtKind::UnresolvedImport,
            _ => DoubtKind::OpenUse(reason),
        }));
    }
}

/// Whether an identifier without a target could be this declaration, by where it stands. A member is never reached by
/// a bare name, and a local is found by its scope or not at all.
fn could_mean(each: &Use, kind: DeclKind, flags: Flags) -> bool {
    if flags.has(Flags::LOCAL) && !flags.has(Flags::MEMBER) {
        return false;
    }
    match each.place {
        Place::Member(_) if flags.has(Flags::MEMBER) => each.usage != Usage::Type || is_type(kind),
        Place::Member(_) | Place::Bare => !flags.has(Flags::MEMBER),
        _ => true,
    }
}

/// `{ name }` and an embedded field are one token with two meanings, so a new name for one renames the other.
fn shares_token(facts: &FileFacts, id: UseId) -> bool {
    let uses = facts.uses.as_slice();
    let span = uses[id.index()].span;
    let neighbour =
        |index: Option<usize>| index.and_then(|index| uses.get(index)).is_some_and(|each| each.span == span);
    neighbour(id.index().checked_sub(1)) || neighbour(Some(id.index() + 1))
}

/// Declarations of the same name for builds that exclude each other.
fn twins(generation: &Generation, target: Declared) -> Vec<Declared> {
    let Some(facts) = generation.facts(target.file) else { return Vec::new() };
    let decl = &facts.decls[target.decl];
    let Some(tag) = facts.build_tag.as_ref().filter(|_| !decl.flags.has(Flags::LOCAL)) else { return Vec::new() };
    let unit = generation.unit(target.file);
    let others = generation.listed().iter().filter(|file| **file != target.file && generation.unit(**file) == unit);
    let twin = others.filter_map(|&file| {
        let other = generation.facts(file)?;
        if !other.build_tag.as_ref()?.excludes(tag) {
            return None;
        }
        Some(Declared { file, decl: other.decl_with_stable(decl.stable)? })
    });
    twin.collect()
}
