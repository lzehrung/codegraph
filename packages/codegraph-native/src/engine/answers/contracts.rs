//! Members that share a name because their types are related, although no use connects them.

use std::collections::{HashMap, HashSet};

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
    let (mut above, mut below) = (HashMap::<_, Vec<_>>::new(), HashMap::<_, Vec<_>>::new());
    for (of, base) in written_bases(generation) {
        above.entry(of).or_default().push(base);
        below.entry(base).or_default().push(of);
    }
    let mut found = Contract::default();
    let members_of = |(file, path): Node| {
        let decls = generation.facts(file).into_iter().flat_map(move |facts| {
            let named = facts.declared_in(path | side, name);
            named.filter(|decl| facts.decls[*decl].flags.has(Flags::MEMBER))
        });
        decls.map(move |decl| Declared { file, decl })
    };
    let mut related = reachable(vec![start], |node| above.get(node).into_iter().flatten().copied().flatten());
    found.is_open = related.iter().any(|node| above.get(node).is_some_and(|bases| bases.contains(&None)));
    related.retain(|node| *node == start || members_of(*node).next().is_some());
    let related = reachable(related, |node| below.get(&Some(*node)).into_iter().flatten().copied());
    found.members = related.into_iter().filter(|node| *node != start).flat_map(members_of).collect();
    found
}

/// The nodes that `next` leads to, step by step, after those it starts from.
fn reachable<I: Iterator<Item = Node>>(start: Vec<Node>, mut next: impl FnMut(&Node) -> I) -> Vec<Node> {
    let mut known: HashSet<_> = start.iter().copied().collect();
    let mut nodes = start;
    let mut at = 0;
    while let Some(node) = nodes.get(at) {
        at += 1;
        let more: Vec<_> = next(node).filter(|node| known.insert(*node)).collect();
        nodes.extend(more);
    }
    nodes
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
