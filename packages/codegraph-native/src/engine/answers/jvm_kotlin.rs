//! A contract, its implementations and their parameter/property twins change together.
//! Lookup of old and new call sites after the edit is shared with the other languages.
use super::members::{Kin, Related};
use super::new_names::uses_of;
use super::references::{Doubt, DoubtKind, Site};
use super::things::same;
use super::{is_type, Declared};
use crate::engine::facts::{
    of_values, Decl, DeclKind, Family, FileFacts, Flags, Lexical, Place, ScopeKind, Term, Typing,
};
use crate::engine::generation::Generation;
use crate::engine::name::Name;
use crate::engine::resolve::jvm_kotlin::{inherited, source_set};
use crate::engine::resolve::jvm_slots::Contracts;
use crate::engine::resolve::Reason;
use crate::engine::tables::{Symbol, ThingKey};
use std::collections::{HashMap, HashSet};

fn fixed(text: &str) -> bool {
    matches!(
        text,
        "main"
            | "equals"
            | "hashCode"
            | "toString"
            | "values"
            | "valueOf"
            | "entries"
            | "serializer"
            | "readResolve"
            | "writeReplace"
            | "serialVersionUID"
    )
}

pub(crate) fn unproven(_: &Generation, facts: &FileFacts, d: &Decl) -> Option<DoubtKind> {
    if d.flags.has(Flags::LOCAL) {
        return d.flags.has(Flags::MAPPED).then_some(DoubtKind::Framework);
    }
    let text = facts.text(d.name);
    if fixed(text) || text == "field" {
        return Some(DoubtKind::Fixed);
    }
    if is_type(d.kind) && d.flags.has(Flags::MAPPED) {
        return Some(DoubtKind::Framework);
    }
    None
}

fn contract(g: &Generation, targets: &[Declared], found: &mut Related) {
    let mut sets = HashSet::new();
    let mut common = 0;
    let mut module = None;
    let mut test = None;
    for at in targets {
        let Some(d) = at.get(g).filter(|d| d.flags.has(Flags::VARIANT)) else { continue };
        let path = &g.file(at.file).path;
        let set = source_set(path);
        let valid = set.is_some_and(|(root, side)| {
            common += usize::from(d.flags.has(Flags::SIGNATURE));
            module.get_or_insert(root) == &root
                && sets.insert(side)
                && (side.ends_with("Main") || side.ends_with("Test"))
                && *test.get_or_insert(side.ends_with("Test")) == side.ends_with("Test")
                && (side.starts_with("common") == d.flags.has(Flags::SIGNATURE))
        });
        if !valid {
            found.obstacles.push(Doubt { kind: DoubtKind::Linked, file: at.file, at: None });
            return;
        }
    }
    if !sets.is_empty() && (common != 1 || sets.len() < 2) {
        found.obstacles.push(Doubt { kind: DoubtKind::Linked, file: targets[0].file, at: None });
    }
}

pub(crate) fn related(g: &Generation, targets: &[Declared], new: Option<Name>, threads: usize) -> Related {
    let mut found = Related::default();
    let mut kin = Kin::new(g, Family::Jvm).with(threads);
    let mut contracts = Contracts::default();
    let mut open = targets.to_vec();
    let mut seen = HashSet::new();
    let mut ties: HashMap<Symbol, Vec<Symbol>> = HashMap::new();
    let mut outside = HashSet::new();
    // Starting at an actual must reach sibling platforms through the common declaration.
    while let Some(at) = open.pop() {
        if !seen.insert(at) {
            continue;
        }
        let Some((facts, d)) = g.facts(at.file).zip(at.get(g)) else { continue };
        if !targets.contains(&at) {
            found.members.push(at);
            // An operator obligation can come from an overridden contract.
            if d.flags.has(Flags::OPEN_USES) {
                found.obstacles.push(Doubt { kind: DoubtKind::Fixed, file: at.file, at: facts.declaring_use(at.decl) });
            }
        }
        // An ordinary override is already linked by its slot. Only platform
        // variants and constructor parameters can have another declaration.
        if d.flags.has(Flags::VARIANT | Flags::PARAMETER) {
            let others = same(g, at);
            open.extend(others.members);
            found.doubts.extend(others.doubts);
        }
        if !d.flags.has(Flags::MEMBER) || is_type(d.kind) {
            continue;
        }
        let obstacle = |kind| Doubt { kind, file: at.file, at: facts.declaring_use(at.decl) };
        if d.kind == DeclKind::Variable && !d.flags.has(Flags::MAPPED) {
            let owner = g.unit(at.file).map(|unit| ThingKey::new(unit, at.file, of_values(d.container)));
            if let Some(&(file, site)) = owner.and_then(|k| g.exposed(threads).get(&k)) {
                found.obstacles.push(Doubt { kind: DoubtKind::Framework, file, at: Some(site) });
            }
        }
        if d.flags.has(Flags::PRIVATE | Flags::STATIC | Flags::EXTENSION) {
            continue;
        }
        // A Java implementation spells a Kotlin property as one or two methods.
        // Editing either spelling alone would break the contract.
        let mut accessors = Vec::new();
        if d.kind == DeclKind::Variable && new.is_some() {
            accessors.extend(
                facts
                    .projections
                    .iter()
                    .filter(|view| view.decl == at.decl && matches!(view.usage, crate::engine::facts::Usage::Call(_)))
                    .map(|view| facts.name(view.name)),
            );
        }
        kin.enter((at.file, d.container), true);
        while let Some((file, path)) = kin.next_below(&mut found.doubts) {
            let Some(f) = g.facts(file) else { continue };
            if f.language == crate::engine::facts::Language::Java
                && accessors
                    .iter()
                    .any(|&word| f.declared_in(path, word).any(|id| f.decls[id].kind == DeclKind::Function))
            {
                found.obstacles.push(obstacle(DoubtKind::Fixed));
            }
            let part = contracts.slots(file, f, g.reader(), path, facts.name(d.name), new);
            outside.extend(part.outside);
            for (one, other) in part.unknown {
                outside.extend([one, other]);
            }
            for (one, other) in part.tied {
                ties.entry(one).or_default().push(other);
                ties.entry(other).or_default().push(one);
            }
        }
        let symbol = Symbol { file: at.file, stable: d.stable };
        open.extend(ties.get(&symbol).into_iter().flatten().filter_map(|&s| Declared::of_symbol(g, s)));
        if outside.contains(&symbol) {
            found.obstacles.push(obstacle(DoubtKind::Outside));
        }
    }
    // Kin follows references to each holder to discover its subclasses.
    // Generated uses such as copy() can leave that list open, but they
    // cannot be a superclass clause. Keep every doubt at an actual use.
    found.doubts.retain(|doubt| {
        if doubt.kind != DoubtKind::OpenUse(Reason::Unsupported) {
            return true;
        }
        let owner = g.facts(doubt.file).zip(doubt.at).and_then(|(facts, at)| {
            let Place::Declaration(id) = facts.uses[at].place else { return None };
            Some(&facts.decls[id])
        });
        !owner.is_some_and(|d| is_type(d.kind))
    });
    if targets.iter().any(|t| t.get(g).is_some_and(|d| d.flags.has(Flags::VARIANT))) {
        let all = targets.iter().chain(&found.members).copied().collect::<Vec<_>>();
        contract(g, &all, &mut found);
    }
    found.members.sort_unstable_by_key(|m| (m.file, m.decl.index()));
    found
}

pub(crate) fn new_name_obstacle(
    g: &Generation,
    at: Declared,
    targets: &HashSet<Declared>,
    sites: &[Site],
    next: &str,
) -> Option<Doubt> {
    let facts = g.facts(at.file)?;
    let d = at.get(g)?;
    let key = Name::new(next);
    // The editor quotes keywords. These names can also denote implicit bindings.
    let reserved = matches!(next, "field" | "it" | "_");
    let protocol = next == "copy" || next.strip_prefix("component").is_some_and(|n| n.parse::<u32>().is_ok());
    let collision = targets.iter().any(|t| {
        let Some((facts, d)) = g.facts(t.file).zip(t.get(g)) else { return false };
        if d.flags.has(Flags::LOCAL) {
            return false;
        }
        if facts.scopes[d.scope].kind == ScopeKind::Namespace {
            return !g
                .reader()
                .members(ThingKey::new(g.unit(t.file).unwrap(), t.file, d.container), d.meaning, key)
                .found
                .is_empty();
        }
        if d.flags.has(Flags::PRIVATE)
            && d.flags.has(Flags::MEMBER)
            && inherited(t.file, facts, g.reader(), d.container, key)
        {
            return true;
        }
        protocol && facts.scopes[d.scope].decl.is_some_and(|owner| facts.decls[owner].flags.has(Flags::GENERATED))
    });
    if reserved || collision || !d.flags.has(Flags::LOCAL) && fixed(next) {
        return Some(Doubt { kind: DoubtKind::Taken, file: at.file, at: facts.declaring_use(at.decl) });
    }
    for file in sites.chunk_by(|a, b| a.file == b.file) {
        let facts = g.facts(file[0].file)?;
        let locals: HashSet<_> = uses_of(facts, key)
            .filter_map(|id| match facts.uses[id].place {
                Place::Declaration(id) if facts.decls[id].flags.has(Flags::LOCAL) => Some(facts.decls[id].scope),
                _ => None,
            })
            .collect();
        // A callable reference is an object. Its name can be read immediately,
        // or through an immutable local. Ordinary item.name does not expose item.
        let observed: HashSet<_> = uses_of(facts, Name::new("name"))
            .filter_map(|id| {
                let Place::Member(receiver) = facts.uses[id].place else { return None };
                let Term::Name(mut target) = facts.terms[receiver] else { return None };
                if let Lexical::Local(local) = facts.uses[target].lexical {
                    if let Typing::Value(term) = facts.decls[local].typing {
                        if let Term::Name(alias) = facts.terms[term] {
                            target = alias;
                        }
                    }
                }
                let Place::Member(base) = facts.uses[target].place else { return None };
                matches!(facts.terms[base], Term::Cast(_)).then_some(target)
            })
            .collect();
        for site in file {
            let each = &facts.uses[site.at];
            let hidden = each.place == Place::Bare && facts.scopes_from(each.scope).any(|(id, _)| locals.contains(&id));
            if hidden || observed.contains(&site.at) {
                return Some(Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) });
            }
        }
    }
    None
}
