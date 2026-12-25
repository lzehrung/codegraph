//! Every use of a declaration, and every place that keeps the list from being called complete.

use std::collections::HashSet;

use super::contracts::contract;
use super::{Declared, How};
use crate::engine::facts::{
    is_inner, Decl, ExportTarget, Family, FileFacts, Flags, ImportKind, Lexical, Place, ScopeKind, Use, UseId,
};
use crate::engine::generation::Generation;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::{ImportTarget, Reason, Resolution};
use crate::engine::tables::{are_opposite, conditions_of, missing, FileId};

/// One use of the declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Site {
    pub file: FileId,
    pub at: UseId,
    pub how: How,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum DoubtKind {
    /// Nobody could read a file, and it contains the name or may contain it.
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

pub(crate) fn references(generation: &Generation, target: Declared, purpose: Purpose, threads: usize) -> References {
    let mut found = References::default();
    let Some(facts) = generation.facts(target.file) else { return found };
    found.twins = twins(generation, target, purpose);
    // Whoever asks for one of them asks for all: `constructor(private store: Store)` is a parameter and a field.
    let targets: Vec<_> = std::iter::once(target).chain(found.twins.iter().copied()).collect();
    let decls: Vec<_> = targets.iter().filter_map(|each| each.get(generation)).collect();
    let family = facts.language.family();
    let one_file = decls.iter().all(|decl| is_inner(decl));
    let name = facts.name(facts.decls[target.decl].name);
    let mut known_as = HashedSet::from_iter([name]);
    if family == Family::Ecma && !one_file {
        let is_renamed_back = spellings(generation, name, &mut known_as);
        found.doubts.extend(unfollowed_imports(generation, target.file, &decls));
        if purpose == Purpose::Rename {
            let at_target = |kind| Doubt { kind, file: target.file, at: None };
            found.doubts.extend(is_renamed_back.then(|| at_target(DoubtKind::Linked)));
            let is_fixed = decls.iter().any(|decl| is_fixed(decl, facts.text(decl.name)));
            found.doubts.extend(is_fixed.then(|| at_target(DoubtKind::Linked)));
            // Merged declarations of one type have one contract.
            let is_member = |each: &&Declared| each.get(generation).is_some_and(|decl| decl.flags.has(Flags::MEMBER));
            if let Some(member) = targets.iter().find(is_member) {
                generation.resolve(generation.listed(), threads);
                let contract = contract(generation, *member);
                found.doubts.extend(contract.is_open.then(|| at_target(DoubtKind::Linked)));
                found.doubts.extend(contract.members.iter().filter_map(|member| linked(generation, *member)));
            }
        }
    }
    let mentions = |file: &FileId| {
        let other = generation.facts(*file).filter(|other| other.language.family() == family);
        other.is_some_and(|other| other.names.iter().any(|(_, text)| known_as.contains(&text.name)))
    };
    let files: Vec<_> = match one_file {
        true => vec![target.file],
        false => generation.listed().iter().copied().filter(mentions).collect(),
    };
    generation.resolve(&files, threads);
    let is_global = family == Family::Ecma && !facts.is_module && !one_file;
    let targets = targets.into_iter().collect();
    let search = Search { generation, purpose, targets, unlike: unlike(decls), name, known_as, target, is_global };
    for file in files {
        search.collect(file, &mut found);
    }
    if !one_file {
        let unreadable = |file: &&FileId| {
            let each = generation.file(**file);
            each.language.is_some_and(|language| language.family() == family) && each.facts.is_none()
        };
        let doubt = |file: &FileId| Doubt { kind: DoubtKind::UnreadableFile, file: *file, at: None };
        found.doubts.extend(generation.listed().iter().filter(unreadable).map(doubt));
    }
    found
}

/// Whether the language itself calls a member by its name: `constructor() {}`, and `new (): Shape` in a type.
fn is_fixed(decl: &Decl, name: &str) -> bool {
    // The grammar takes `new` for a property when the parameters stand in the next line.
    let is_signature = decl.flags.has(Flags::SIGNATURE) || decl.flags.has(Flags::STRUCTURAL);
    decl.flags.has(Flags::METHOD) && name == "constructor" || name == "new" && is_signature
}

/// The doubt about a member that no use connects with the renamed one.
fn linked(generation: &Generation, member: Declared) -> Option<Doubt> {
    let at = generation.facts(member.file)?.declaring_use(member.decl);
    Some(Doubt { kind: DoubtKind::Linked, file: member.file, at })
}

/// Files that load the module of an exported declaration as a value, from which its names can be taken unseen.
fn unfollowed_imports(generation: &Generation, module: FileId, decls: &[&Decl]) -> Vec<Doubt> {
    if !decls.iter().any(|decl| decl.flags.has(Flags::EXPORTED)) {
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
fn spellings(generation: &Generation, own: Name, names: &mut HashedSet<Name>) -> bool {
    let default = Name::new("default");
    let mut given = Vec::new();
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
        given.extend(imported.chain(exported).filter(|(from, to, _)| from != to));
    }
    given.sort_unstable_by_key(|(from, ..)| *from);
    let mut is_renamed_back = false;
    let mut open = vec![own];
    while let Some(name) = open.pop() {
        let first = given.partition_point(|(from, ..)| *from < name);
        for (_, to, is_public) in given[first..].iter().take_while(|(from, ..)| *from == name) {
            is_renamed_back |= *is_public && *to == own;
            if names.insert(*to) {
                open.push(*to);
            }
        }
    }
    is_renamed_back
}

/// Leaves out declarations that every place treats like one of the others: a generated file can merge thousands.
fn unlike(mut decls: Vec<&Decl>) -> Vec<&Decl> {
    let mut known = HashSet::new();
    decls.retain(|decl| {
        let kinds = [Flags::MEMBER, Flags::EXPORTED, Flags::LOCAL].map(|flag| decl.flags.has(flag));
        known.insert((kinds, decl.meaning, is_inner(decl).then_some(decl.scope)))
    });
    decls
}

/// One walk over the uses of the files that could mean a declaration.
struct Search<'g> {
    generation: &'g Generation,
    purpose: Purpose,
    /// The declaration and everything that belongs to the same name.
    targets: HashSet<Declared>,
    /// Some of them, one for each way in which a place can rule them out.
    unlike: Vec<&'g Decl>,
    name: Name,
    known_as: HashedSet<Name>,
    target: Declared,
    /// Declared at the top of a script, for every file.
    is_global: bool,
}

impl Search<'_> {
    fn collect(&self, file: FileId, found: &mut References) {
        let (Some(facts), Some(results)) = (self.generation.facts(file), self.generation.results(file)) else { return };
        let spelled = |each: &Use| facts.name(each.name);
        let mut named = facts.uses.iter().filter(|(_, each)| self.known_as.contains(&spelled(each)));
        if facts.is_opaque {
            let first = named.next().map(|(id, _)| Doubt { kind: DoubtKind::UnreadableFile, file, at: Some(id) });
            return found.doubts.extend(first);
        }
        for (id, each) in named {
            let doubt = |kind| Doubt { kind, file, at: Some(id) };
            if let Place::Declaration(decl) = each.place {
                if self.is_rival(file, facts, &facts.decls[decl]) {
                    found.doubts.push(doubt(DoubtKind::Linked));
                }
            }
            // The parser guessed what stands here, so whatever a rule made of it is a guess as well.
            let is_broken = facts.is_broken(each.span);
            let is_near = |decl: &&Decl| !is_inner(decl) || self.is_in_scope(decl, file, facts, each);
            if is_broken && self.unlike.iter().any(is_near) {
                found.doubts.push(doubt(DoubtKind::SyntaxError));
            }
            let mut meant = None;
            let mut is_shared = false;
            for reached in Declared::all(self.generation, file, results, id) {
                if self.targets.contains(&reached) {
                    meant = meant.or(Some(reached));
                } else {
                    is_shared = true;
                }
            }
            if meant.is_some() || is_shared {
                let is_renamed = self.purpose == Purpose::Read || self.takes_new_name(facts, each);
                // `export { name as name }`: whoever takes the name from here keeps it, although it is spelled the same.
                let is_kept = matches!(each.place, Place::ExportAlias(_)) && facts.name(each.name) == self.name;
                if meant.is_some() && !is_renamed && is_kept {
                    found.doubts.push(doubt(DoubtKind::Linked));
                }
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
            if is_broken || self.unlike.iter().all(|decl| self.is_ruled_out(decl, file, facts, each)) {
                continue;
            }
            found.doubts.push(doubt(match reason {
                Reason::MissingModule => DoubtKind::UnresolvedImport,
                _ => DoubtKind::OpenUse(reason),
            }));
        }
    }

    /// Whether another declaration can be one thing with the renamed one although nothing connects the two for certain.
    fn is_rival(&self, file: FileId, facts: &FileFacts, decl: &Decl) -> bool {
        // Scripts with one global name are one thing if they run in one program, and nothing says whether they do.
        let is_global = !facts.is_module && facts.scopes[decl.scope].kind == ScopeKind::Module;
        let is_rival = self.is_global && is_global && file != self.target.file;
        decl.flags.has(Flags::AUGMENTS) || is_rival && self.purpose == Purpose::Rename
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

    /// Whether the place of a name without a target proves that the declaration is not meant. Only proof keeps the name
    /// from being a doubt.
    fn is_ruled_out(&self, decl: &Decl, file: FileId, facts: &FileFacts, each: &Use) -> bool {
        let is_member = decl.flags.has(Flags::MEMBER);
        let has_no_role = each.place == Place::Unplaced;
        if is_inner(decl) {
            // The scopes of its own file find an inner declaration, unless a name in them is not understood, or the use is
            // a Go key that means this variable if it is no field.
            let is_key = match (each.place, each.lexical) {
                (Place::Key(_), Lexical::Local(id)) => self.targets.contains(&Declared { file, decl: id }),
                _ => false,
            };
            let is_open = has_no_role || each.lexical == Lexical::Unsure || is_key;
            return !is_open || !self.is_in_scope(decl, file, facts, each);
        }
        if has_no_role {
            return false;
        }
        let family = facts.language.family();
        if !decl.meaning.overlaps(each.usage.meaning(family)) {
            return true;
        }
        match (each.place, family) {
            // Whatever stands before the dot can be a module as a whole, from `await import("./other")`, or the global
            // object. In Go it is a value or a package.
            (Place::Member(_), Family::Ecma) => !is_member && !decl.flags.has(Flags::EXPORTED) && !self.is_global,
            (Place::Key(_), Family::Ecma) => !is_member,
            (Place::Bare, _) => is_member,
            _ => false,
        }
    }

    fn is_in_scope(&self, decl: &Decl, file: FileId, facts: &FileFacts, each: &Use) -> bool {
        file == self.target.file && facts.scopes[decl.scope].span.contains(each.span)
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
fn twins(generation: &Generation, target: Declared, purpose: Purpose) -> Vec<Declared> {
    let Some(facts) = generation.facts(target.file) else { return Vec::new() };
    let decl = &facts.decls[target.decl];
    if facts.language.family() == Family::Ecma {
        // `constructor(private store: Store)` declares a parameter and a field with one token.
        let same_token = facts.decls.iter().filter(|(_, other)| other.span == decl.span).map(|(id, _)| id);
        // `const Shape` and `type Shape` have uses of their own, and take a new name together.
        let same_name = match purpose {
            Purpose::Read => facts.namesakes(target.decl),
            Purpose::Rename => facts.same_name(target.decl),
        };
        let others = same_name.into_iter().chain(same_token).filter(|other| *other != target.decl);
        return others.map(|other| Declared { decl: other, ..target }).collect();
    }
    let conditions =
        |file: FileId, facts: &FileFacts| conditions_of(&generation.file(file).path, facts.build_tag.as_ref());
    let own = conditions(target.file, facts);
    if own.is_empty() || decl.flags.has(Flags::LOCAL) {
        return Vec::new();
    }
    let unit = generation.unit(target.file);
    let others = generation.listed().iter().filter(|file| **file != target.file && generation.unit(**file) == unit);
    let twin = others.filter_map(|&file| {
        let other = generation.facts(file)?;
        let theirs = conditions(file, other);
        let open = missing(&own, &theirs.iter().collect::<Vec<_>>());
        let is_twin = are_opposite(&open, &missing(&theirs, &own.iter().collect::<Vec<_>>()));
        is_twin.then_some(Declared { file, decl: other.decl_with_stable(decl.stable)? })
    });
    twin.collect()
}
