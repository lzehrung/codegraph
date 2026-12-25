//! Members that share a name because their types are related, although no use connects them.

use super::graph::named;
use super::Declared;
use crate::engine::facts::{of_values, BaseKind, Flags, Term, TypePath};
use crate::engine::generation::Generation;
use crate::engine::tables::FileId;

/// A type, whichever of its declarations in the file is meant.
type Node = (FileId, TypePath);

/// The members that must be renamed together with a member of an ECMAScript type: those it fulfils or replaces, and
/// those that do so with it.
#[derive(Debug, Default)]
pub(super) struct Contract {
    pub members: Vec<Declared>,
    /// A type above it is declared outside the project, and nobody knows its members.
    pub is_open: bool,
}

pub(super) fn contract(generation: &Generation, target: Declared) -> Contract {
    let Some(facts) = generation.facts(target.file) else { return Contract::default() };
    let member = &facts.decls[target.decl];
    // Static members have contracts among themselves.
    let side = member.container & 1;
    let (name, start) = (facts.name(member.name), (target.file, of_values(member.container)));
    let bases = written_bases(generation);
    let mut found = Contract::default();
    let members_of = |(file, path): Node| {
        let decls = generation.facts(file).into_iter().flat_map(move |facts| {
            facts.decls.iter().filter(move |(_, decl)| {
                decl.container == path | side && decl.flags.has(Flags::MEMBER) && facts.name(decl.name) == name
            })
        });
        decls.map(move |(decl, _)| Declared { file, decl })
    };
    let mut above = vec![start];
    let mut at = 0;
    while let Some(&node) = above.get(at) {
        at += 1;
        for (_, base) in bases.iter().filter(|(of, _)| *of == node) {
            match base {
                None => found.is_open = true,
                Some(base) if !above.contains(base) => above.push(*base),
                Some(_) => {}
            }
        }
    }
    let mut related = above;
    related.retain(|node| *node == start || members_of(*node).next().is_some());
    at = 0;
    while let Some(&node) = related.get(at) {
        at += 1;
        let below = bases.iter().filter(|(_, base)| *base == Some(node)).map(|(of, _)| *of);
        for of in below.collect::<Vec<_>>() {
            if !related.contains(&of) {
                related.push(of);
            }
        }
    }
    found.members = related.into_iter().filter(|node| *node != start).flat_map(members_of).collect();
    found
}

/// Every type with each base it names, which is nothing for one outside the project.
fn written_bases(generation: &Generation) -> Vec<(Node, Option<Node>)> {
    let mut written = Vec::new();
    for &file in generation.listed() {
        let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { continue };
        let is_contract = |kind| matches!(kind, BaseKind::Extends | BaseKind::Implements);
        for base in facts.bases.iter().filter(|base| is_contract(base.kind) && base.at.is_some()) {
            let known = match named(facts, base.term) {
                Term::Name(id) => Declared::all(generation, file, results, *id).next(),
                _ => None,
            };
            let node = known.and_then(|known| Some((known.file, known.get(generation)?.path)));
            written.push(((file, base.of), node));
        }
    }
    written
}
