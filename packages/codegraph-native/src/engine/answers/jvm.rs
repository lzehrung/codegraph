//! Names that must change together, and names that the compiler alone cannot make safe.
use super::members::{of_token, Kin, Related};
use super::references::{Doubt, DoubtKind, Site};
use super::{is_type, Declared};
use crate::engine::facts::{
    jvm::{property, CONSTRUCTOR, QUERIES},
    of_values, Decl, DeclKind, Family, FileFacts, Flags, ScopeKind, Term, Unnamed,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::jvm_slots::slots;
use crate::engine::tables::{Symbol, ThingKey};
use std::collections::{HashMap, HashSet};

fn fixed(name: &str) -> bool {
    matches!(
        name,
        "main"
            | "serialVersionUID"
            | "serialPersistentFields"
            | "readObject"
            | "readObjectNoData"
            | "writeObject"
            | "readResolve"
            | "writeReplace"
            | "readExternal"
            | "writeExternal"
            | "equals"
            | "hashCode"
            | "toString"
            | "wait"
            | "notify"
            | "notifyAll"
            | "finalize"
            | "clone"
            | "getClass"
            | "setUp"
            | "tearDown"
            | "suite"
            | "values"
            | "valueOf"
    ) || name.starts_with("test")
}
pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let text = facts.text(decl.name);
    let owner = facts.scopes[decl.scope].decl.map(|d| &facts.decls[d]);
    if is_type(decl.kind) && facts.scopes[decl.scope].kind == ScopeKind::Namespace && !decl.flags.has(Flags::INTERNAL) {
        return Some(DoubtKind::FileName);
    }
    if decl.flags.has(Flags::GENERATED) || owner.is_some_and(|ty| ty.flags.has(Flags::GENERATED)) {
        return Some(DoubtKind::Generated);
    }
    if decl.flags.has(Flags::MAPPED) {
        return Some(DoubtKind::Framework);
    }
    if decl.flags.has(Flags::MEMBER) && fixed(text) {
        return Some(DoubtKind::Fixed);
    }
    None
}

/// An explicit canonical constructor must repeat the names, unlike an unrelated overload.
fn component(g: &Generation, target: Declared, decl: &Decl, name: Name, open: &mut Vec<Declared>) {
    let Some(facts) = g.facts(target.file) else { return };
    let method = |decl: &Decl| facts.scopes[decl.scope].decl.map(|d| &facts.decls[d]);
    let owner = if decl.flags.has(Flags::PARAMETER) {
        let Some(ctor) = method(decl).filter(|m| facts.name(m.name) == Name::new(CONSTRUCTOR)) else { return };
        ctor.container
    } else if decl.flags.has(Flags::CALLABLE) {
        decl.container
    } else {
        return;
    };
    let parts = |d: &Decl| d.container == owner && d.flags.has(Flags::CALLABLE);
    let fields = || facts.decls.iter().filter(|(_, d)| parts(d));
    let Some((field, _)) = fields().find(|(_, d)| facts.name(d.name) == name) else { return };
    let count = fields().count();
    open.extend(of_token(facts, field).map(|decl| Declared { decl, ..target }));
    for (id, param) in facts.decls.iter().filter(|(_, d)| d.flags.has(Flags::PARAMETER) && facts.name(d.name) == name) {
        if let Some(ctor) =
            method(param).filter(|m| m.container == owner && facts.name(m.name) == Name::new(CONSTRUCTOR))
        {
            if ctor.signature.is_some_and(|sig| facts.signatures[sig].params.range().len() == count) {
                open.push(Declared { decl: id, ..target });
            }
        }
    }
}

pub(crate) fn related(g: &Generation, targets: &[Declared], new: Option<Name>, threads: usize) -> Related {
    let mut found = Related::default();
    let mut open = targets.to_vec();
    let mut known = HashSet::new();
    let mut ties: HashMap<Symbol, Vec<Symbol>> = HashMap::new();
    let mut outside = HashSet::new();
    let mut kin = Kin::new(g, Family::Jvm).with(threads);
    while let Some(at) = open.pop() {
        if !known.insert(at) {
            continue;
        }
        if !targets.contains(&at) {
            found.members.push(at);
        }
        let Some((facts, d)) = g.facts(at.file).zip(at.get(g)) else { continue };
        let name = facts.name(d.name);
        if is_type(d.kind) {
            found.members.extend(facts.declared_in(d.path, Name::new(CONSTRUCTOR)).map(|decl| Declared { decl, ..at }));
            continue;
        }
        component(g, at, d, name, &mut open);
        if !d.flags.has(Flags::MEMBER) {
            continue;
        }
        let text = facts.text(d.name);
        let property = property(text, &["get", "set", "is"]);
        if let Some(key) = property.as_deref().map(Name::new) {
            let quoted = g.mentions().of([About::Name(key)]).into_iter().find(|&file| {
                g.facts(file).is_some_and(|f| {
                    f.language.family() == Family::Jvm && f.quotes.iter().any(|(id, _)| f.name(*id) == key)
                })
            });
            found.obstacles.extend(quoted.map(|file| Doubt { kind: DoubtKind::Framework, file, at: None }));
        }
        if property.is_some() || d.kind == DeclKind::Variable {
            let holder = g.unit(at.file).map(|unit| ThingKey::new(unit, at.file, of_values(d.container)));
            if let Some(&(file, site)) = holder.and_then(|k| g.exposed(threads).get(&k)) {
                found.obstacles.push(Doubt { kind: DoubtKind::Framework, file, at: Some(site) });
            }
        }
        if !d.flags.has(Flags::CALLABLE)
            && (d.kind != DeclKind::Function || d.flags.has(Flags::PRIVATE | Flags::STATIC))
        {
            continue;
        }
        kin.enter((at.file, d.container), true);
        while let Some((file, path)) = kin.next_below(&mut found.doubts) {
            let Some(f) = g.facts(file) else { continue };
            // A constant body extends its enum without writing the name of its base.
            if f.first_with_path(path).is_some_and(|decl| f.decls[decl].kind == DeclKind::Enum) {
                for base in &f.bases {
                    if matches!(f.terms[base.term], Term::This{class,..} if class == path) {
                        kin.enter((file, base.of), true);
                    }
                }
            }
            let part = slots(file, f, g.reader(), path, name, new);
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
            found.obstacles.push(Doubt { kind: DoubtKind::Outside, file: at.file, at: facts.declaring_use(at.decl) });
        }
    }
    found.members.sort_unstable_by_key(|m| (m.file, m.decl.index()));
    found
}

pub(crate) fn new_name_obstacle(
    g: &Generation,
    at: Declared,
    _: &HashSet<Declared>,
    _: &[Site],
    next: &str,
) -> Option<Doubt> {
    let (facts, d) = g.facts(at.file).zip(at.get(g))?;
    let words="_ abstract assert boolean break byte case catch char class const continue default do double else enum extends false final finally float for goto if implements import instanceof int interface long native new null package private protected public return short static strictfp super switch synchronized this throw throws transient true try void volatile while var yield record sealed permits";
    let invalid = words.split_ascii_whitespace().any(|word| next == word);
    let member = d.flags.has(Flags::MEMBER);
    let enumeration = || facts.scopes[d.scope].decl.is_some_and(|id| facts.decls[id].kind == DeclKind::Enum);
    let enum_method =
        matches!(next, "ordinal" | "name" | "compareTo" | "getDeclaringClass" | "describeConstable") && enumeration();
    let taken = member && (fixed(next) || enum_method || property(next, QUERIES).is_some());
    let local = || {
        let function = |d: &Decl| {
            facts
                .scopes_from(d.scope)
                .find(|(_, s)| s.kind == ScopeKind::Function && s.unnamed != Unnamed::Lambda)
                .map(|(id, _)| id)
        };
        d.flags.has(Flags::LOCAL)
            && facts.decls.iter().any(|(_, other)| {
                other.flags.has(Flags::LOCAL)
                    && facts.name(other.name) == Name::new(next)
                    && function(d) == function(other)
            })
    };
    (invalid || taken || local()).then(|| Doubt {
        kind: DoubtKind::Taken,
        file: at.file,
        at: facts.declaring_use(at.decl),
    })
}
