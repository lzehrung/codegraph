//! Rename one meaning of a spelling. In particular an implementation takes
//! its name from an exact trait item, not from every method of that name.

use crate::engine::answers::{Declared, Doubt, DoubtKind, Related};
use crate::engine::facts::{is_inner, BaseKind, Decl, DeclKind, FileFacts, Flags, Meaning, Term};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::Resolution;
use crate::engine::tables::{FileId, Symbol};

// Same two link sets as inheritance::Slots: a proven pair, or a name
// constrained by a trait we cannot see. Rust has no overload ranking.
#[derive(Default)]
struct Slots {
    tied: Vec<(Symbol, Symbol)>,
    outside: Vec<Symbol>,
}

fn slots(g: &Generation, file: FileId, name: Name, links: &mut Slots) {
    let Some(facts) = g.facts(file) else { return };
    for base in facts.bases.iter().filter(|base| base.kind == BaseKind::Implements) {
        for decl in facts.declared_in(base.of, name) {
            let flags = facts.decls[decl].flags;
            if !flags.has(Flags::OVERRIDABLE) { continue; }
            let implementation = Symbol { file, stable: facts.decls[decl].stable };
            let contract = || {
                if flags.has(Flags::CONDITIONAL | Flags::OPEN_USES) { return None; }
                let Term::Name(id) = facts.terms[base.term] else { return None };
                let owner = match g.results(file)?.of(id) {
                    Resolution::Local(decl) => Declared { file, decl },
                    Resolution::Target(symbol) => Declared::of_symbol(g, symbol)?,
                    _ => return None,
                };
                let interface = owner.get(g)?;
                if interface.kind != DeclKind::Interface { return None; }
                let other = g.facts(owner.file)?;
                let mut choices = other.declared_in(interface.path, name);
                let stable = other.decls[choices.next()?].stable;
                choices.next().is_none().then_some(Symbol { file: owner.file, stable })
            };
            if let Some(requested) = contract() {
                links.tied.push((implementation, requested));
            } else {
                links.outside.push(implementation);
            }
        }
    }
}

pub(super) fn related(g: &Generation, targets: &[Declared], _: Option<Name>, _: usize) -> Related {
    let mut related = Related::default();
    for &target in targets {
        let file = target.file;
        let Some((decl, facts)) = target.get(g).zip(g.facts(file)) else { continue };
        if is_inner(decl) { continue; }
        let doubt = |kind| Doubt { kind, file, at: facts.declaring_use(target.decl) };
        if !decl.flags.has(Flags::OVERRIDABLE) { continue; }
        let own = Symbol { file, stable: decl.stable };
        let name = facts.name(decl.name);
        let mut links = Slots::default();
        for other in g.mentions().of([About::Name(name)]) {
            slots(g, other, name, &mut links);
        }
        let in_trait = facts.scopes[decl.scope].decl.is_some_and(|id| facts.decls[id].kind == DeclKind::Interface);
        let parent = links.tied.iter().find(|(member, _)| *member == own).map(|(_, parent)| *parent);
        if (!in_trait && parent.is_none()) || !links.outside.is_empty() {
            related.obstacles.push(doubt(DoubtKind::Linked));
            continue;
        }
        let parent = parent.unwrap_or(own);
        let members = links.tied.into_iter().filter(|(_, of)| *of == parent).map(|(member, _)| member);
        for symbol in std::iter::once(parent).chain(members).filter(|symbol| *symbol != own) {
            if let Some(other) = Declared::of_symbol(g, symbol) {
                related.members.push(other);
            }
        }
    }
    related
}

pub(super) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    let fixed = decl.flags.has(Flags::UNLISTED) || name.starts_with('\'') || decl.meaning == Meaning::NAMESPACE;
    if fixed || name == "main" && decl.kind == DeclKind::Function {
        return Some(DoubtKind::Fixed);
    }
    if decl.flags.has(Flags::PREFIXED) {
        return Some(DoubtKind::SharedToken);
    }
    if decl.flags.has(Flags::OBSERVABLE) {
        return Some(DoubtKind::Derived);
    }
    None
}
