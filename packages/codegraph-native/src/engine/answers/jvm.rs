//! Names that must change together, and names that the compiler alone cannot make safe.
use crate::engine::facts::flags::jvm as marks;
use super::members::{of_token, Kin, Related};
use super::references::{Doubt, DoubtKind, Site};
use super::{is_type, Declared};
use crate::engine::facts::{
    jvm::{property, CONSTRUCTOR},
    name_in, of_name, tags_in, Decl, DeclKind, Family, FileFacts, Flags, Language, Marks, ScopeKind, Term, Unnamed,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::jvm_slots::Contracts;
use crate::engine::tables::Symbol;
use std::collections::{HashMap, HashSet};

/// The same libraries can read a Java bean and a Kotlin property in one program.
fn looked_up(generation: &Generation, at: Declared, facts: &FileFacts, member: &Decl) -> Option<Doubt> {
    if let Some(owner) = facts.scopes[member.scope].decl.filter(|&id| marks::mapped(facts.decls[id].flags)) {
        return Some(Doubt { kind: DoubtKind::Framework, file: at.file, at: facts.declaring_use(owner) });
    }
    const READERS: &str = "Gson Moshi JsonClass ObjectMapper serializer mapper toJson fromJson adapter writeValue \
        writeValueAsString writeValueAsBytes readValue convertValue encodeToString decodeFromString \
        encodeToJsonElement decodeFromJsonElement Serializable Entity MappedSuperclass JpaRepository \
        CrudRepository Repository ConfigurationProperties RequestBody ModelAttribute getField getFields \
        getDeclaredField getDeclaredFields declaredFields memberProperties declaredMemberProperties \
        declaredMembers";
    super::new_names::name_reader(generation, Family::Jvm, READERS.split_ascii_whitespace().map(Name::new))
}

fn fixed(name: &str) -> bool {
    let reserved="main serialVersionUID serialPersistentFields readObject readObjectNoData writeObject readResolve writeReplace readExternal writeExternal equals hashCode toString wait notify notifyAll finalize clone getClass values valueOf";
    reserved.split_ascii_whitespace().any(|word| word == name)
}
pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let text = facts.text(decl.name);
    let owner = facts.scopes[decl.scope].decl.map(|d| &facts.decls[d]);
    if is_type(decl.kind) && facts.scopes[decl.scope].kind == ScopeKind::Namespace && !decl.flags.has(Flags::INTERNAL) {
        return Some(DoubtKind::FileName);
    }
    if marks::generated(decl.flags) || owner.is_some_and(|ty| marks::generated(ty.flags)) {
        return Some(DoubtKind::Generated);
    }
    if marks::mapped(decl.flags) {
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
    let canonical = |d: &Decl| {
        let ctor = &facts.decls[facts.scopes[d.scope].decl?];
        let params = facts.signatures[ctor.signature?].params;
        tags_in(&facts.tags, params).first()?.1.marks.has(Marks::REPEATS).then_some(ctor.container)
    };
    let owner = if decl.flags.has(Flags::CALLABLE) {
        decl.container
    } else if let Some(owner) = canonical(decl).filter(|_| decl.flags.has(Flags::PARAMETER)) {
        owner
    } else {
        return;
    };
    for (id, other) in facts.decls.iter().filter(|(_, d)| facts.name(d.name) == name) {
        if other.flags.has(Flags::CALLABLE) && other.container == owner {
            open.extend(of_token(facts, id).map(|decl| Declared { decl, ..target }));
        } else if other.flags.has(Flags::PARAMETER) && canonical(other) == Some(owner) {
            open.push(Declared { decl: id, ..target });
        }
    }
}

/// Renaming a bean accessor also changes the spelling looked up as a property.
fn bean(g: &Generation, at: Declared, facts: &FileFacts, d: &Decl, found: &mut Related) {
    let text = facts.text(d.name);
    let arity = d.signature.and_then(|id| facts.signatures[id].max_args);
    let accessor = arity == Some(if text.starts_with("set") { 1 } else { 0 });
    let property = property(text, &["get", "set", "is"]).filter(|_| accessor);
    if let Some(key) = property.as_deref().map(Name::new) {
        // A Java setter can pair with getReady (ready) or isReady (isReady).
        let boolean = text.strip_prefix("set").map(|suffix| Name::new(&format!("is{suffix}")));
        let names = std::iter::once(key).chain(boolean).map(About::Name);
        let quoted = g.mentions().of(names).into_iter().find(|&file| {
            g.facts(file).is_some_and(|f| {
                let setter = text.starts_with("set") && f.language == crate::engine::facts::Language::Kotlin;
                let assigned = setter
                    && f.uses.iter().any(|(_, u)| {
                        u.usage == crate::engine::facts::Usage::Write
                            && (f.name(u.name) == key || Some(f.name(u.name)) == boolean)
                    });
                assigned || f.language.family() == Family::Jvm && f.quotes.iter().any(|(id, _)| f.name(*id) == key)
            })
        });
        found.obstacles.extend(quoted.map(|file| Doubt { kind: DoubtKind::Framework, file, at: None }));
    }
    if !d.flags.has(Flags::STATIC) && (property.is_some() || d.kind == DeclKind::Variable) {
        found.obstacles.extend(looked_up(g, at, facts, d));
    }
}

/// A name read back from text is different from a printed name. Only visit
/// files that actually contain a computed lookup, never all users of the enum.
fn enum_lookup(g: &Generation, facts: &FileFacts, d: &Decl) -> Option<Doubt> {
    let owner = facts.scopes[d.scope].decl?;
    let ty = &facts.decls[owner];
    if ty.kind != DeclKind::Enum {
        return None;
    }
    g.mentions().of([About::Derives(Family::Jvm)]).into_iter().find_map(|file| {
        let f = g.facts(file)?;
        for &term in &f.derived {
            let at = name_in(f, term);
            let matches = match f.terms[term] {
                Term::Space(path) => path == ty.path,
                _ => {
                    let Some(id) = at else { continue };
                    Declared::all(g, file, g.results(file)?, id)
                        .any(|t| t.get(g).is_some_and(|d| d.kind == DeclKind::Enum && d.path == ty.path))
                }
            };
            if matches {
                return Some(Doubt { kind: DoubtKind::Exposed, file, at });
            }
        }
        None
    })
}

pub(crate) fn related(g: &Generation, targets: &[Declared], new: Option<Name>, threads: usize) -> Related {
    let mut found = Related::default();
    let kotlin = g.facts(targets[0].file).is_some_and(|f| f.language == Language::Kotlin);
    let mut open = targets.to_vec();
    let mut known = HashSet::new();
    let mut ties: HashMap<Symbol, Vec<Symbol>> = HashMap::new();
    let mut outside = HashSet::new();
    let mut contracts = Contracts::default();
    let mut kin = Kin::new(g, Family::Jvm).with(threads);
    while let Some(at) = open.pop() {
        if !known.insert(at) {
            continue;
        }
        let Some((facts, d)) = g.facts(at.file).zip(at.get(g)) else { continue };
        let name = facts.name(d.name);
        let obstacle = |kind| Doubt { kind, file: at.file, at: facts.declaring_use(at.decl) };
        if !targets.contains(&at) {
            found.members.push(at);
            if kotlin && d.flags.has(Flags::OPEN_USES) {
                found.obstacles.push(obstacle(DoubtKind::Fixed));
            }
        }
        let is_static = d.flags.has(Flags::STATIC);
        if new.is_some() && is_static && d.kind == DeclKind::Variable {
            found.obstacles.extend(enum_lookup(g, facts, d));
        }
        if kotlin {
            // An ordinary override is already linked by its slot. Only platform
            // variants and constructor parameters can have another declaration.
            if d.flags.has(Flags::VARIANT | Flags::PARAMETER) {
                let others = super::things::same(g, at);
                open.extend(others.members);
                found.doubts.extend(others.doubts);
            }
            if !d.flags.has(Flags::MEMBER) || is_type(d.kind) {
                continue;
            }

            if d.kind == DeclKind::Variable && !marks::mapped(d.flags) {
                found.obstacles.extend(looked_up(g, at, facts, d));
            }
            if d.flags.has(Flags::PRIVATE | Flags::STATIC | Flags::EXTENSION) {
                continue;
            }
        } else {
            if is_type(d.kind) {
                found
                    .members
                    .extend(facts.declared_in(d.path, Name::new(CONSTRUCTOR)).map(|decl| Declared { decl, ..at }));
                continue;
            }
            component(g, at, d, name, &mut open);
            if !d.flags.has(Flags::MEMBER) {
                continue;
            }
            bean(g, at, facts, d, &mut found);
            let skipped = d.flags.has(Flags::PRIVATE) || is_static && new.is_none();
            if !d.flags.has(Flags::CALLABLE) && (d.kind != DeclKind::Function || skipped) {
                continue;
            }
        }
        // A Java implementation spells a Kotlin property as one or two methods.
        // Editing either spelling alone would break the contract.
        let mut accessors = Vec::new();
        if kotlin && d.kind == DeclKind::Variable && new.is_some() {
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
            // Descendants arrive on the value side. An enum holds its members behind its name.
            let is_enum = f.first_with_path(of_name(path)).is_some_and(|decl| f.decls[decl].kind == DeclKind::Enum);
            let path = if is_enum { of_name(path) } else { path };
            // Static methods have no overrides, but their new name can collide in a subclass.
            if is_static {
                if let Some(other) = new.and_then(|next| f.declared_in(path, next).next()) {
                    found.obstacles.push(Doubt { kind: DoubtKind::Taken, file, at: f.declaring_use(other) });
                }
                continue;
            }
            if f.language == Language::Java
                && accessors
                    .iter()
                    .any(|&word| f.declared_in(path, word).any(|id| f.decls[id].kind == DeclKind::Function))
            {
                found.obstacles.push(obstacle(DoubtKind::Fixed));
            }
            // A constant body extends its enum without writing the name of its base.
            if is_enum {
                for base in &f.bases {
                    if matches!(f.terms[base.term], Term::This{class,..} if class == path) {
                        kin.enter((file, base.of), true);
                    }
                }
            }
            let part = contracts.slots(file, f, g.reader(), path, name, new);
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
    if kotlin {
        super::jvm_kotlin::finish(g, targets, &mut found);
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
    let hidden = member
        && d.kind == DeclKind::Function
        && d.flags.has(Flags::STATIC | Flags::PRIVATE)
        && super::super::resolve::jvm_slots::inherited(at.file, facts, g.reader(), d.container, Name::new(next));
    let taken = member && (fixed(next) || enum_method || hidden);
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
