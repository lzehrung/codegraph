//! Which declarations are one thing, and which have to take a new name together.
//!
//! A name in one place finds declarations, and proves nothing about them:
//!
//! | Another declaration | What it is |
//! |---|---|
//! | of the name in the same place of the file, or at the same token | the same thing, if the language has it so |
//! | of the name in the same place of another file | what the two say with their files ([`Tie`]) |
//! | in a block that adds to this one: `declare module "./other" { interface Name {} }` | a part of it |
//! | a member of the name in a part of its owner | the same member |

use std::collections::HashSet;

use super::members::{of_token, Related};
use super::references::{Doubt, DoubtKind};
use super::renames::is_global;
use super::{share_names, Declared};
use crate::engine::facts::{
    is_own_file, of_name, of_values, BaseKind, DeclKind, FileFacts, Flags, Place, Term, TermId, UseId,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::{ImportTarget, Resolution, Tie};
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// Whether several declarations of a name in one place of a file are one thing, and not a mistake.
fn makes_one(facts: &FileFacts) -> bool {
    facts.rules().telling_decls == 1
}

/// Says that a declaration can be one thing with another one.
fn linked(generation: &Generation, with: Declared) -> Doubt {
    let at = generation.facts(with.file).and_then(|facts| facts.declaring_use(with.decl));
    Doubt { kind: DoubtKind::Linked, file: with.file, at }
}

/// The others that are one thing with a declaration, so that a use of each is a use of all. For a reader, the one that
/// takes its place in another build is as well. The doubts are about those that can be one with it, and the obstacles about
/// those that only collide with it.
pub(super) fn same(generation: &Generation, target: Declared) -> Related {
    let mut found = Related::default();
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return found };
    if makes_one(facts) {
        let own = facts.namesakes(target.decl).into_iter().chain(of_token(facts, target.decl));
        found.members.extend(own.map(|decl| Declared { decl, ..target }).filter(|own| *own != target));
    }
    let is_unknown_elsewhere = decl.flags.has(Flags::LOCAL) || decl.flags.has(Flags::REPLACED);
    if !is_unknown_elsewhere && decl.kind != DeclKind::Label {
        beside(generation, target, &mut found);
        in_blocks(generation, target, &mut found);
    }
    found
}

/// Adds the declarations of the name in the same place of all files that share their names.
fn beside(generation: &Generation, target: Declared, found: &mut Related) {
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return };
    let (rules, reader, name) = (facts.rules(), generation.reader(), facts.name(decl.name));
    let is_seen_elsewhere = !is_own_file(decl.container);
    let mut variants = Vec::new();
    for file in generation.mentions().of([About::Name(name)]) {
        let is_known = file == target.file && makes_one(facts);
        if is_known || !share_names(generation, target.file, file) || file != target.file && !is_seen_elsewhere {
            continue;
        }
        let Some(them) = generation.facts(file) else { continue };
        for other in them.declared_in(decl.container, name).filter(|id| Declared { file, decl: *id } != target) {
            let (at, own) = (Declared { file, decl: other }, &them.decls[other]);
            match Tie::of(rules, &reader, (target.file, decl.flags), (file, own.flags)) {
                Tie::Part => found.members.push(at),
                Tie::Variant if own.stable == decl.stable => variants.push(at),
                Tie::Variant | Tie::Apart => {}
                // Two parts are one thing if their files ever belong together. Two classes of one name only collide then.
                Tie::Rival if makes_one(facts) && !own.flags.has(Flags::PART) => {
                    found.obstacles.push(linked(generation, at));
                }
                Tie::Rival => found.doubts.push(linked(generation, at)),
            }
        }
    }
    // With a rival in the same build nobody knows what takes whose place.
    if found.doubts.is_empty() {
        found.members.extend(variants);
    }
}

/// What the token of a declaration in a block names besides, and the term for what holds that.
fn added_to(generation: &Generation, at: Declared) -> Option<(TermId, Resolution)> {
    let facts = generation.facts(at.file)?;
    let also = UseId::new(facts.declaring_use(at.decl)?.index() + 1);
    let Place::Also(of) = facts.uses.as_slice().get(also.index())?.place else { return None };
    Some((of, generation.results(at.file)?.uses[also.index()]))
}

/// Adds the parts of a thing that blocks add to, whichever of them the target is.
fn in_blocks(generation: &Generation, target: Declared, found: &mut Related) {
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return };
    let name = facts.name(decl.name);
    if decl.flags.has(Flags::MEMBER) {
        let side = if of_name(decl.container) == decl.container { of_name } else { of_values };
        let mut parts = Related::default();
        let owners = [of_values, of_name].into_iter().filter_map(|side| facts.first_with_path(side(decl.container)));
        owners.for_each(|owner| in_blocks(generation, Declared { decl: owner, ..target }, &mut parts));
        for part in parts.members {
            let Some((them, owner)) = generation.facts(part.file).zip(part.get(generation)) else { continue };
            let members = them.declared_in(side(owner.path), name).map(|decl| Declared { decl, ..part });
            found.members.extend(members);
        }
        found.doubts.extend((!parts.doubts.is_empty()).then(|| linked(generation, target)));
        return;
    }
    let origin = match added_to(generation, target) {
        None => Some(target),
        Some((_, Resolution::Target(symbol))) => Declared::of_symbol(generation, symbol),
        // Whoever imports the outside module gets the name from there.
        Some((of, Resolution::External)) if !is_imported(generation, facts, target, of) => return,
        Some((_, Resolution::External | Resolution::Several(_))) => None,
        // The block declares something new, or its own token is a doubt already.
        Some(_) => return,
    };
    // Nothing looks for blocks under the name that an export gives a thing.
    let is_named_alike = |origin: &Declared| {
        let there = generation.facts(origin.file).zip(origin.get(generation));
        there.is_some_and(|(facts, decl)| facts.name(decl.name) == name)
    };
    let Some((origin, there)) =
        origin.filter(is_named_alike).and_then(|origin| Some((origin, generation.facts(origin.file)?)))
    else {
        return found.doubts.push(linked(generation, target));
    };
    let own: Vec<_> = there.namesakes(origin.decl).into_iter().map(|decl| Declared { decl, ..origin }).collect();
    let mut files: Vec<_> = generation.reader().adding(name).map(|(_, written)| written.file()).collect();
    files.dedup();
    let blocks = files.into_iter().flat_map(|file| parts_in(generation, file, name, &own));
    for part in own.iter().copied().chain(blocks).collect::<Vec<_>>() {
        if part != target && !found.members.contains(&part) {
            found.members.push(part);
        }
    }
}

/// The declarations of a name in the blocks of a file that add to one of `own`.
fn parts_in(generation: &Generation, file: FileId, name: Name, own: &[Declared]) -> Vec<Declared> {
    let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { return Vec::new() };
    count(Work::PartsCompared, facts.bases.len());
    let parts = facts.bases.iter().filter(|base| base.kind == BaseKind::Adds).filter_map(|base| {
        let Term::Name(also) = facts.terms[base.term] else { return None };
        let Resolution::Target(symbol) = results.uses[also.index()] else { return None };
        let is_meant = facts.name(facts.uses[also].name) == name && own.contains(&Declared::of_symbol(generation, symbol)?);
        facts.declared_with(also).filter(|_| is_meant)
    });
    parts.map(|decl| Declared { file, decl }).collect()
}

/// Whether some file imports the module to which a block adds. `of` holds there what the target adds to.
fn is_imported(generation: &Generation, facts: &FileFacts, target: Declared, of: TermId) -> bool {
    let around = |term: &TermId| match facts.terms[*term] {
        Term::Name(outer) => match facts.uses[outer].place {
            Place::Also(of) => Some(of),
            _ => None,
        },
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
    let Some((target, facts)) = targets.first().and_then(|first| Some((*first, generation.facts(first.file)?))) else {
        return found;
    };
    // No build has both a declaration and its variant, so none proves an edit of the two.
    let reader = generation.reader();
    let side = |each: &Declared| Some((each.file, each.get(generation)?.flags));
    let is_variant = |other: &&Declared| {
        let both = side(&target).zip(side(other));
        both.is_some_and(|(one, other)| Tie::of(facts.rules(), &reader, one, other) == Tie::Variant)
    };
    found.obstacles.extend(targets[1..].iter().find(is_variant).map(|variant| linked(generation, *variant)));
    let mut known: HashSet<_> = targets.iter().copied().collect();
    // `const Shape` and `type Shape` have uses of their own, and take a new name together.
    let alike = if makes_one(facts) { facts.same_name(target.decl) } else { Vec::new() };
    for other in alike.into_iter().map(|decl| Declared { decl, ..target }) {
        if !known.contains(&other) {
            let mut others = same(generation, other);
            others.members.insert(0, other);
            found.add(others, &mut known);
        }
    }
    if let Some(related) = facts.rules().related {
        let all: Vec<_> = targets.iter().chain(&found.members).copied().collect();
        found.add(related(generation, &all, new_name, threads), &mut known);
    }
    found
}
