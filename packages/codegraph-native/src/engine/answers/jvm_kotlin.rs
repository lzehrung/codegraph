//! A contract, its implementations and their parameter/property twins change together.
//! Lookup of old and new call sites after the edit is shared with the other languages.
use crate::engine::facts::flags::jvm as marks;
use super::members::Related;
use super::new_names::uses_of;
use super::references::{Doubt, DoubtKind, Site};
use super::{is_type, Declared};
use crate::engine::facts::{Decl, DeclId, DeclKind, FileFacts, Flags, Lexical, Place, ScopeKind, Term, Typing};
use crate::engine::generation::Generation;
use crate::engine::name::Name;
use crate::engine::resolve::jvm_kotlin::{inherited, source_set};
use crate::engine::resolve::Reason;
use crate::engine::tables::ThingKey;
use std::collections::HashSet;

fn fixed(text: &str) -> bool {
    "main equals hashCode toString values valueOf entries serializer readResolve writeReplace serialVersionUID"
        .split_ascii_whitespace()
        .any(|word| word == text)
}

pub(crate) fn unproven(_: &Generation, facts: &FileFacts, d: &Decl) -> Option<DoubtKind> {
    if d.flags.has(Flags::LOCAL) {
        // Platform signatures must agree on parameter names, even without named calls.
        // An unnamed constructor belongs to the type around its parameter scope.
        if d.flags.has(Flags::PARAMETER) {
            let owner = facts.scopes_from(d.scope).find_map(|(_, scope)| scope.decl);
            let linked = |id: DeclId| {
                let method = &facts.decls[id];
                if method.flags.has(Flags::VARIANT) {
                    return true;
                }
                if method.kind != DeclKind::Function || !method.flags.has(Flags::MEMBER) {
                    return false;
                }
                let container = facts.scopes[method.scope].decl;
                (marks::overrides(method.flags) || method.flags.has(Flags::OVERRIDABLE))
                    || container.is_some_and(|owner| facts.decls[owner].kind == DeclKind::Interface)
            };
            if owner.is_some_and(linked) {
                return Some(DoubtKind::Linked);
            }
        }
        return marks::mapped(d.flags).then_some(DoubtKind::Framework);
    }
    let text = facts.text(d.name);
    // A value can call its operator under any spelling. Its labels cannot be
    // ruled out merely because the call does not spell the operator's name.
    if text == "invoke" && (d.flags.has(Flags::OPEN_USES) || marks::overrides(d.flags)) {
        return Some(DoubtKind::Fixed);
    }
    if fixed(text) || text == "field" || facts.name(d.name) == Name::new(crate::engine::facts::jvm::CONSTRUCTOR) {
        return Some(DoubtKind::Fixed);
    }
    if is_type(d.kind) && marks::mapped(d.flags) {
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

pub(super) fn finish(g: &Generation, targets: &[Declared], found: &mut Related) {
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
        contract(g, &all, found);
    }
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
        protocol && facts.scopes[d.scope].decl.is_some_and(|owner| marks::generated(facts.decls[owner].flags))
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
