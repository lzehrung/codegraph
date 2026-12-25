//! Every use of a declaration, and every place that keeps the list from being called complete.

use super::contracts::contract;
use super::{is_type, Declared, How};
use crate::engine::facts::{
    Decl, ExportTarget, Family, FileFacts, Flags, ImportKind, Lexical, Place, Usage, Use, UseId,
};
use crate::engine::generation::{Generation, Outcome};
use crate::engine::name::Name;
use crate::engine::parallel;
use crate::engine::resolve::{ImportTarget, Reason, Resolution};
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
    found.twins = twins(generation, target);
    let family = facts.language.family();
    // A member of a type that a function writes in its signature is used wherever the function is.
    let one_file = decl.flags.has(Flags::LOCAL) && !decl.flags.has(Flags::MEMBER);
    let name = facts.name(decl.name);
    let mut known_as = vec![name];
    if family == Family::Ecma && !one_file {
        let is_renamed_back = spellings(generation, &mut known_as);
        found.doubts.extend(unfollowed_imports(generation, target.file, decl));
        if purpose == Purpose::Rename {
            let at_target = |kind| Doubt { kind, file: target.file, at: None };
            found.doubts.extend(is_renamed_back.then(|| at_target(DoubtKind::Linked)));
            if decl.flags.has(Flags::MEMBER) {
                let contract = contract(generation, target);
                found.doubts.extend(contract.is_open.then(|| at_target(DoubtKind::Linked)));
                found.doubts.extend(contract.members.iter().filter_map(|member| linked(generation, *member)));
            }
        }
    }
    let mentions = |file: &FileId| {
        let other = generation.facts(*file);
        other
            .is_some_and(|other| other.language.family() == family && known_as.iter().any(|name| other.mentions(*name)))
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
    let search = Search { generation, purpose, decl, name, known_as, target };
    for file in files {
        search.collect(file, &mut found);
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

/// The doubt about a member that no use connects with the renamed one.
fn linked(generation: &Generation, member: Declared) -> Option<Doubt> {
    let facts = generation.facts(member.file)?;
    let at = facts.uses.iter().find(|(_, each)| each.place == Place::Declaration(member.decl)).map(|(id, _)| id);
    Some(Doubt { kind: DoubtKind::Linked, file: member.file, at })
}

/// Files that load the module of an exported declaration as a value, from which its names can be taken unseen.
fn unfollowed_imports(generation: &Generation, module: FileId, decl: &Decl) -> Vec<Doubt> {
    if !decl.flags.has(Flags::EXPORTED) {
        return Vec::new();
    }
    let loads = |file: &&FileId| {
        let Some((facts, leads)) = generation.facts(**file).zip(generation.imports(**file)) else { return false };
        let mut dynamic = facts.imports.iter().filter(|(_, import)| import.kind == ImportKind::Dynamic);
        dynamic.any(|(id, _)| leads.targets[id.index()] == ImportTarget::File(module))
    };
    let files = generation.listed().iter().filter(loads);
    files.map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file: *file, at: None }).collect()
}

/// Adds the names that ECMAScript imports and exports give a declaration on its way. Returns whether one of them gets
/// back to its own name, so that an equal spelling no longer means the same name.
fn spellings(generation: &Generation, names: &mut Vec<Name>) -> bool {
    let default = Name::new("default");
    let mut is_renamed_back = false;
    let mut known = 0;
    while known < names.len() {
        known = names.len();
        for file in generation.listed().iter().filter_map(|file| generation.facts(*file)) {
            let imported = file.imports.iter().filter_map(|(_, import)| match import.kind {
                ImportKind::Named(name) => Some((file.name(name), file.name(import.local?), false)),
                ImportKind::Default => Some((default, file.name(import.local?), false)),
                _ => None,
            });
            let exported = file.exports.iter().filter_map(|(_, export)| match &export.target {
                ExportTarget::Local(name) | ExportTarget::From { imported: name, .. } => {
                    Some((file.name(*name), file.name(export.name?), true))
                }
                _ => None,
            });
            for (from, to, is_public) in imported.chain(exported).filter(|(from, to, _)| from != to) {
                if !names.contains(&from) {
                    continue;
                }
                is_renamed_back |= is_public && to == names[0];
                if !names.contains(&to) {
                    names.push(to);
                }
            }
        }
    }
    is_renamed_back
}

/// One walk over the uses of the files that could mean a declaration.
struct Search<'g> {
    generation: &'g Generation,
    purpose: Purpose,
    decl: &'g Decl,
    name: Name,
    known_as: Vec<Name>,
    target: Declared,
}

impl Search<'_> {
    fn collect(&self, file: FileId, found: &mut References) {
        let (Some(facts), Some(results)) = (self.generation.facts(file), self.generation.results(file)) else { return };
        let spelled = |each: &Use| facts.name(each.name);
        for (id, each) in facts.uses.iter().filter(|(_, each)| self.known_as.contains(&spelled(each))) {
            let doubt = |kind| Doubt { kind, file, at: Some(id) };
            if let Place::Declaration(decl) = each.place {
                if facts.decls[decl].flags.has(Flags::AUGMENTS) {
                    found.doubts.push(doubt(DoubtKind::Linked));
                }
            }
            let mut meant = None;
            let mut is_shared = false;
            for reached in Declared::all(self.generation, file, results, id) {
                if reached == self.target || found.twins.contains(&reached) {
                    meant = meant.or(Some(reached));
                } else {
                    is_shared = true;
                }
            }
            if meant.is_some() || is_shared {
                let is_renamed = self.purpose == Purpose::Read || self.takes_new_name(facts, each);
                let Some(reached) = meant.filter(|_| is_renamed) else { continue };
                if !matches!(each.place, Place::Declaration(_)) {
                    found.sites.push(Site { file, at: id, how: How::of(self.generation, file, id, reached) });
                }
                if self.purpose == Purpose::Rename && (is_shared || names_two(facts, id)) {
                    found.doubts.push(doubt(DoubtKind::SharedToken));
                }
                continue;
            }
            let (Resolution::Ambiguous(reason) | Resolution::Unresolved(reason)) = results.uses[id.index()] else {
                continue;
            };
            if !self.could_mean(facts.language.family(), each) {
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

    /// Whether a use changes with the name of the declaration. One that goes through an alias keeps its spelling, also
    /// when the alias happens to be spelled the same.
    fn takes_new_name(&self, facts: &FileFacts, each: &Use) -> bool {
        let is_alias = match (each.place, each.lexical) {
            (Place::ImportAlias(_) | Place::ExportAlias(_), _) => facts.language.family() == Family::Ecma,
            (Place::Bare, Lexical::Import(id)) => facts.imports[id].imported_span != facts.imports[id].local_span,
            _ => false,
        };
        !is_alias && facts.name(each.name) == self.name
    }

    /// Whether an identifier without a target could be the declaration, by where it stands. A member is never reached
    /// by a bare name, and a local is found by its scope or not at all.
    fn could_mean(&self, family: Family, each: &Use) -> bool {
        let Decl { kind, flags, .. } = self.decl;
        let is_member = flags.has(Flags::MEMBER);
        let is_other = !self.decl.meaning.overlaps(each.usage.meaning(family));
        if is_other || flags.has(Flags::LOCAL) && !is_member {
            return false;
        }
        match (each.place, family) {
            (Place::Member(_), Family::Go) if is_member => each.usage != Usage::Type || is_type(*kind),
            // Whatever stands before the dot can be a module as a whole, from `await import("./other")`.
            (Place::Member(_), Family::Ecma) => is_member || flags.has(Flags::EXPORTED),
            (Place::Key(_), Family::Ecma) => is_member,
            (Place::Member(_) | Place::Bare, _) => !is_member,
            _ => true,
        }
    }
}

/// `{ name }` and an embedded field are one token with two meanings, so a new name for one renames the other. A preview
/// can spell out the variable in `{ name }`, but not the property.
fn names_two(facts: &FileFacts, id: UseId) -> bool {
    let uses = facts.uses.as_slice();
    let Use { span, place, .. } = uses[id.index()];
    let is_property = matches!(place, Place::Member(_) | Place::Key(_) | Place::Declaration(_));
    // Two declarations of one token are renamed together.
    let is_other = |each: &Use| {
        let both_declare = matches!((each.place, place), (Place::Declaration(_), Place::Declaration(_)));
        each.span == span && !(both_declare && facts.language.family() == Family::Ecma)
    };
    let neighbour = |index: Option<usize>| index.and_then(|index| uses.get(index)).is_some_and(is_other);
    let is_shared = neighbour(id.index().checked_sub(1)) || neighbour(Some(id.index() + 1));
    is_shared && (is_property || facts.language.family() == Family::Go)
}

/// Other declarations of the same thing: overloads and merged declarations, or those for a build that excludes this one.
fn twins(generation: &Generation, target: Declared) -> Vec<Declared> {
    let Some(facts) = generation.facts(target.file) else { return Vec::new() };
    let decl = &facts.decls[target.decl];
    if facts.language.family() == Family::Ecma {
        // `constructor(private store: Store)` declares a parameter and a field with one token.
        let same_token = facts.decls.iter().filter(|(_, other)| other.span == decl.span).map(|(id, _)| id);
        let others = facts.namesakes(target.decl).into_iter().chain(same_token).filter(|other| *other != target.decl);
        return others.map(|other| Declared { decl: other, ..target }).collect();
    }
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
