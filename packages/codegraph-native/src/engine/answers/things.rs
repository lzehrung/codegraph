//! Which declarations are one thing, and which have to take a new name together.
//!
//! | Another declaration of the name | What it is |
//! |---|---|
//! | in the same place of the file, or at the same token | the same thing, if the language has it so |
//! | in the same place of another file | what the two say with their files ([`Tie`]) |
//! | in a block that adds to this one: `declare module "./other" { interface Name {} }` | the same thing |
//! | that only gives it another name: `using Near = Kit.Box;` | the same thing for a reader, and left alone by a new name |

use std::collections::HashSet;

use super::members::{of_token, Related};
use super::new_names::uses_of;
use super::references::{Doubt, DoubtKind};
use super::renames::is_global;
use super::{named_by, share_names, Declared};
use crate::engine::facts::{
    is_own_file, of_name, of_values, DeclId, DeclKind, FileFacts, Flags, Place, Term, TermId, UseId,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::{ImportTarget, Resolution, Tie};
use crate::engine::rules::{Relation, Sharing};
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// Whether several declarations of a name in one place of a file are one thing, and not a mistake.
fn makes_one(facts: &FileFacts) -> bool {
    facts.rules().telling_decls == 1
}

/// Says that a declaration can be one thing with another one.
pub(super) fn linked(generation: &Generation, with: Declared) -> Doubt {
    let at = generation.facts(with.file).and_then(|facts| facts.declaring_use(with.decl));
    Doubt { kind: DoubtKind::Linked, file: with.file, at }
}

/// The others that are one thing with a declaration, so that a use of each is a use of all. For a reader, the one that
/// takes its place in another build is as well. The doubts are about those that can be one with it, and the obstacles about
/// those that only collide with it.
pub(super) fn same(generation: &Generation, target: Declared) -> Related {
    let mut found = Related::default();
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return found };
    let alike = if makes_one(facts) { facts.namesakes(target.decl) } else { Vec::new() };
    let own = alike.into_iter().chain(of_token(facts, target.decl));
    found.members.extend(own.map(|decl| Declared { decl, ..target }));
    let is_unknown_elsewhere = decl.flags.has(Flags::LOCAL) || decl.flags.has(Flags::REPLACED);
    if let Some(parts) = facts.rules().parts.filter(|_| !is_unknown_elsewhere) {
        let others = parts(generation, target);
        found.members.extend(others.members);
        (found.doubts, found.obstacles) = (others.doubts, others.obstacles);
    } else if !is_unknown_elsewhere && decl.kind != DeclKind::Label {
        beside(generation, target, &mut found);
        in_blocks(generation, target, &mut found);
    }
    let mut known = HashSet::from([target]);
    found.members.retain(|each| known.insert(*each));
    found
}

/// What gives one of these declarations another name, whose uses are uses of the declaration.
pub(super) fn other_names(generation: &Generation, of: &[Declared]) -> Vec<Declared> {
    let mut known: HashSet<_> = of.iter().copied().collect();
    let name_of = |each: &Declared| Some(generation.facts(each.file)?.name(each.get(generation)?.name));
    let mut names: Vec<_> = of.first().and_then(name_of).into_iter().collect();
    let mut found = Vec::new();
    while let Some(name) = names.pop() {
        for file in generation.mentions().of([About::Renames(name)]) {
            let Some(facts) = generation.facts(file) else { continue };
            count(Work::PartsCompared, facts.decls.len());
            let others = facts.decls.iter().filter(|(_, decl)| facts.stands_for(decl).is_some());
            for other in others.map(|(decl, _)| Declared { file, decl }) {
                let is_meant = named_by(generation, other).is_some_and(|meant| known.contains(&meant));
                if is_meant && known.insert(other) {
                    names.extend(name_of(&other));
                    found.push(other);
                }
            }
        }
    }
    found
}

/// Adds the declarations of the name in the same place of all files that share their names.
fn beside(generation: &Generation, target: Declared, found: &mut Related) {
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return };
    let (rules, reader, name) = (facts.rules(), generation.reader(), facts.name(decl.name));
    let is_shared = !is_own_file(decl.container)
        && match rules.sharing {
            Sharing::Package | Sharing::Program => true,
            Sharing::Scripts => !facts.is_module,
            Sharing::File => false,
        };
    let files = if is_shared { generation.mentions().of([About::Name(name)]) } else { vec![target.file] };
    let mut variants = Vec::new();
    for file in files {
        if file == target.file && makes_one(facts) || !share_names(generation, target.file, file) {
            continue;
        }
        let Some(them) = generation.facts(file) else { continue };
        // What another one certainly replaces is none of them.
        let is_other =
            |id: &DeclId| Declared { file, decl: *id } != target && !them.decls[*id].flags.has(Flags::REPLACED);
        for other in them.declared_in(decl.container, name).filter(is_other) {
            let (at, own) = (Declared { file, decl: other }, &them.decls[other]);
            match Tie::of(rules, &reader, (target.file, decl.flags.shared), (file, own.flags.shared)) {
                Tie::Part => found.members.push(at),
                Tie::Variant if (rules.variant)(facts, decl, them, own) => variants.push(at),
                Tie::Variant | Tie::Apart => {}
                // A type and a value may be distinct without either competing for the other's uses.
                Tie::Rival if !makes_one(facts) && rules.type_names.is_some() && !decl.meaning.overlaps(own.meaning) => {}
                // Overloads are things of their own, of which each call means one. So is a method beside a field, and
                // an extension for another type.
                Tie::Rival
                    if !makes_one(facts)
                        && rules.overloads.is_some()
                        && [decl, own].iter().any(|it| it.kind == DeclKind::Function || it.flags.has(Flags::EXTENSION))
                        && (rules.relation)(&reader, target.file, file) == Relation::Together => {}
                // Nobody knows which of two declarations in one build counts, nor what takes whose place.
                Tie::Rival if !makes_one(facts) => return found.doubts.push(linked(generation, at)),
                // Two parts are one thing if their files ever belong together. Two classes of one name only collide then.
                Tie::Rival if own.flags.has(Flags::PART) => found.doubts.push(linked(generation, at)),
                Tie::Rival => found.obstacles.push(linked(generation, at)),
            }
        }
    }
    let open = variants.iter().any(|v| v.get(generation).is_some_and(|d| d.flags.has(Flags::OPEN_USES)));
    if (variants.is_empty() || open) && decl.flags.has(Flags::VARIANT) && decl.flags.has(Flags::CONDITIONAL) {
        found.doubts.push(linked(generation, target));
    }
    found.members.extend(variants);
}

/// What the token of a declaration in a block names besides, and the term for what holds that.
fn added_to(generation: &Generation, at: Declared) -> Option<(TermId, Resolution)> {
    let facts = generation.facts(at.file)?;
    let also = UseId::new(facts.declaring_use(at.decl)?.index() + 1);
    let Place::Also(of) = facts.uses.as_slice().get(also.index())?.place else { return None };
    // What a class gets from others stays theirs.
    if matches!(facts.terms[of], Term::This { .. }) {
        return None;
    }
    Some((of, generation.results(at.file)?.of(also)))
}

/// The name of a block that can add to a declaration or repeat it: the one of the type around a member. Nothing for a member
/// of a type without a name.
pub(super) fn block_name(facts: &FileFacts, id: DeclId) -> Option<Name> {
    let decl = &facts.decls[id];
    let around = || [of_values, of_name].into_iter().find_map(|side| facts.first_with_path(side(decl.container)));
    let named = if decl.flags.has(Flags::MEMBER) { around()? } else { id };
    Some(facts.name(facts.decls[named].name))
}

/// Adds the parts of a thing that blocks add to, whichever of them the target is.
fn in_blocks(generation: &Generation, target: Declared, found: &mut Related) {
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return };
    let name = facts.name(decl.name);
    let first = match added_to(generation, target) {
        None => Some(target),
        Some((_, Resolution::Target(symbol))) => Declared::of_symbol(generation, symbol),
        // Whoever imports the outside module gets the name from there.
        Some((of, Resolution::External)) if !is_imported(generation, facts, target, of) => return,
        Some((_, Resolution::External | Resolution::Several(_))) => None,
        // The block declares something new, or its own token is a doubt already.
        Some(_) => return,
    };
    let there = first.and_then(|first| Some((first, generation.facts(first.file)?, first.get(generation)?)));
    // Nothing looks for blocks under the name that an export gives a thing.
    let Some((first, there, _)) = there.filter(|(_, there, decl)| there.name(decl.name) == name) else {
        return found.doubts.push(linked(generation, target));
    };
    let Some(block) = block_name(there, first.decl) else { return };
    let mut files: Vec<_> = generation.reader().adding(block).map(|(_, written)| written.file()).collect();
    files.dedup();
    if files.is_empty() && first == target {
        return;
    }
    let own: Vec<_> = there.namesakes(first.decl).into_iter().map(|decl| Declared { decl, ..first }).collect();
    let parts = files.into_iter().flat_map(|file| parts_in(generation, file, name, &own));
    found.members.extend(own.iter().copied().chain(parts));
}

/// The declarations of a name in the blocks of a file that add to one of `own`.
fn parts_in(generation: &Generation, file: FileId, name: Name, own: &[Declared]) -> Vec<Declared> {
    let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { return Vec::new() };
    let parts = uses_of(facts, name).filter_map(|also| {
        let decl = facts.declared_with(also)?;
        let Resolution::Target(symbol) = results.of(also) else { return None };
        own.contains(&Declared::of_symbol(generation, symbol)?).then_some(Declared { file, decl })
    });
    parts.collect()
}

/// The module that the block around a declaration at its top names.
fn way_of(generation: &Generation, at: Declared) -> Option<FileId> {
    let Term::Loaded(import) = generation.facts(at.file)?.terms[added_to(generation, at)?.0] else { return None };
    match generation.imports(at.file)?.targets[import.index()] {
        ImportTarget::File(file) => Some(file),
        _ => None,
    }
}

/// Leaves out the parts that blocks add through another module than the one around the target does, and gives that
/// module if there are any. Only the order of the files says whether the compiler makes one type of both groups, so the
/// search meets each of these parts as a doubt.
pub(super) fn keep_way(generation: &Generation, target: Declared, parts: &mut Vec<Declared>) -> Option<FileId> {
    let way = way_of(generation, target)?;
    let all = parts.len();
    parts.retain(|part| way_of(generation, *part).is_none_or(|other| other == way));
    (parts.len() < all).then_some(way)
}

/// Whether some file imports the module to which a block adds. `of` holds there what the target adds to.
fn is_imported(generation: &Generation, facts: &FileFacts, target: Declared, of: TermId) -> bool {
    let around = |term: &TermId| match facts.terms[*term] {
        Term::Name(outer) => {
            if let Place::Also(of) = facts.uses[outer].place {
                Some(of)
            } else {
                None
            }
        }
        Term::Cast(of) => Some(of),
        _ => None,
    };
    let module = std::iter::successors(Some(of), around).last();
    let Some(Term::Loaded(import)) = module.map(|term| facts.terms[term]) else { return true };
    let about = match generation.imports(target.file).map(|leads| leads.targets[import.index()]) {
        Some(ImportTarget::File(data)) => About::Takes(data),
        _ => About::TakesFromOutside(&facts.imports[import].from),
    };
    !generation.mentions().of([about]).is_empty()
}

/// Whether a type is a part of one from outside the project, or can be: in `declare module "package"` and in
/// `declare global`, and an interface of a script, which adds to one of the platform.
pub(super) fn is_of_outside(generation: &Generation, at: Declared) -> bool {
    let Some((facts, decl)) = generation.facts(at.file).zip(at.get(generation)) else { return true };
    match added_to(generation, at) {
        Some((_, found)) => !matches!(found, Resolution::Target(_) | Resolution::NotAReference),
        None => decl.kind == DeclKind::Interface && is_global(facts, decl),
    }
}

impl Related {
    /// Takes over what others say, each declaration once.
    fn add(&mut self, others: Self, known: &mut HashSet<Declared>) {
        self.members.extend(others.members.into_iter().filter(|other| known.insert(*other)));
        self.doubts.extend(others.doubts);
        self.obstacles.extend(others.obstacles);
    }
}

/// What has to take a new name in one edit with these declarations of one thing, and what stands against that.
pub(super) fn together(
    generation: &Generation,
    targets: &[Declared],
    new_name: Option<Name>,
    threads: usize,
) -> Related {
    let mut found = Related::default();
    let Some(facts) = targets.first().and_then(|first| generation.facts(first.file)) else { return found };
    // Disjoint builds cannot prove an edit across variants. A conditional contract
    // and its implementations are checked together by their language instead.
    let reader = generation.reader();
    let side = |each: &Declared| Some((each.file, each.get(generation)?.flags.shared));
    let is_variant = |other: &&Declared| {
        let both = side(&targets[0]).zip(side(other));
        both.is_some_and(|(one, other)| {
            facts.rules().parts.is_none()
                && !one.1.has(Flags::CONDITIONAL) && Tie::of(facts.rules(), &reader, one, other) == Tie::Variant
        })
    };
    found.obstacles.extend(targets[1..].iter().find(is_variant).map(|variant| linked(generation, *variant)));
    let mut known: HashSet<_> = targets.iter().copied().collect();
    // `const Shape` and `type Shape` have uses of their own, and take a new name together.
    let mut places = HashSet::new();
    for target in targets {
        let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { continue };
        let is_new = places.insert((target.file, decl.container));
        let alike = if is_new && makes_one(facts) { facts.same_name(target.decl) } else { Vec::new() };
        for other in alike.into_iter().map(|decl| Declared { decl, ..*target }) {
            if !known.contains(&other) {
                let mut others = same(generation, other);
                others.members.insert(0, other);
                found.add(others, &mut known);
            }
        }
    }
    if let Some(related) = facts.rules().related {
        let all: Vec<_> = targets.iter().chain(&found.members).copied().collect();
        found.add(related(generation, &all, new_name, threads), &mut known);
    }
    found
}
