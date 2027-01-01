//! Reading a requirement does not read a witness. Renaming it must reach
//! the default, every witness and every override, including extension bodies.
use std::collections::HashMap;

use super::new_names::{name_reader, uses_of};
use super::{Declared, Doubt, DoubtKind, Related, Site};
use crate::engine::facts::{
    flags::swift as marks, name_in, tags_in, BaseKind, Decl, DeclId, Family, FileFacts, Flags, List,
    Opening, Place, ScopeKind, Term, TermId, TypePath, Typing,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

fn fixed(name: &str) -> bool {
    matches!(name,
        "init" | "deinit" | "subscript" | "main" | "callAsFunction" | "dynamicallyCall" |
        "wrappedValue" | "projectedValue" | "buildBlock" | "buildPartialBlock" | "buildExpression" |
        "buildOptional" | "buildEither" | "buildArray" | "buildLimitedAvailability" | "buildFinalResult" |
        "buildIf" | "encode" | "decode" | "CodingKeys" | "hash" | "hashValue" | "rawValue" | "allCases" |
        "makeIterator" | "makeAsyncIterator" | "next" | "Iterator" | "Element" | "Index" |
        "description" | "debugDescription" | "customMirror" | "appendInterpolation" | "appendLiteral" |
        "stringLiteral" | "arrayLiteral" | "dictionaryLiteral" | "integerLiteral" | "floatLiteral" |
        "booleanLiteral" | "nilLiteral" | "unicodeScalarLiteral" | "extendedGraphemeClusterLiteral" |
        "stringInterpolation" | "dynamicMember" | "dynamicCallable")
}

pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    if marks::generated(decl.flags) && wrapper(facts, decl).is_none() { return Some(DoubtKind::Generated); }
    if decl.flags.has(Flags::EXPORTED) { return Some(DoubtKind::Outside); }
    if decl.flags.has(Flags::OPEN_USES) || marks::constrained(decl.flags) { return Some(DoubtKind::Linked); }
    if facts.rules().confines(decl) { return None; }
    let name = facts.text(decl.name);
    if decl.flags.has(Flags::MEMBER) && fixed(name) || name.starts_with(|ch: char| !ch.is_alphabetic() && ch != '_') {
        return Some(DoubtKind::Fixed);
    }
    None
}

fn wrapper(facts: &FileFacts, decl: &Decl) -> Option<TermId> {
    let Typing::Written(term) = decl.typing else { return None };
    let Term::WithTarget { target, .. } = facts.terms[term] else { return None };
    Some(target)
}

fn doubt(facts: &FileFacts, at: Declared, kind: DoubtKind) -> Doubt {
    Doubt { file: at.file, kind, at: facts.declaring_use(at.decl) }
}

/// Labels are slots of the function even when an external spelling has a
/// declaration of its own. A separate internal name never enters this walk.
fn callable(facts: &FileFacts, id: DeclId) -> Option<(DeclId, Option<usize>)> {
    let decl = &facts.decls[id];
    if !decl.flags.has(Flags::PARAMETER) { return Some((id, None)); }
    let (_, scope) = facts.scopes_from(decl.scope).find(|(_, scope)| scope.kind == ScopeKind::Function)?;
    let function = scope.decl?;
    let params = facts.signatures[facts.decls[function].signature?].params;
    let (pos, _) = tags_in(&facts.tags, params).iter().find(|(_, tag)| tag.parameter == Some(id))?;
    Some((function, Some(*pos as usize - params.range().start)))
}

fn label(facts: &FileFacts, params: List, index: usize) -> Option<DeclId> {
    let pos = (params.range().start + index) as u32;
    tags_in(&facts.tags, params).iter().find(|(at, _)| *at == pos)?.1.parameter
}

fn behind(g: &Generation, file: FileId, term: TermId) -> Option<Declared> {
    let id = name_in(g.facts(file)?, term)?;
    Declared::one(g, file, g.results(file)?.of(id))
}

/// Equal labels alone are not enough to join overloads. For simple written
/// types require the same declaration, or identical unqualified outside names.
fn matches_slot(g: &Generation, one: Declared, other: Declared) -> Result<bool, DoubtKind> {
    let a = g.facts(one.file).unwrap();
    let b = g.facts(other.file).unwrap();
    let (left, right) = (&a.decls[one.decl], &b.decls[other.decl]);
    if left.kind != right.kind || left.flags.has(Flags::STATIC) != right.flags.has(Flags::STATIC) { return Ok(false); }
    let (Some(x), Some(y)) = (left.signature, right.signature) else { return Ok(true) };
    let (x, y) = (a.signatures[x].params, b.signatures[y].params);
    if x.range().len() != y.range().len() { return Ok(false); }
    for i in 0..x.range().len() {
        let first = label(a, x, i).map(|id| a.text(a.decls[id].name));
        let second = label(b, y, i).map(|id| b.text(b.decls[id].name));
        if first == Some("") || second == Some("") { return Err(DoubtKind::Linked); }
        if first != second { return Ok(false); }
    }
    for (&l, &r) in a.list(x).iter().zip(b.list(y)) {
        let (Term::Name(i), Term::Name(j)) = (a.terms[l], b.terms[r]) else { return Err(DoubtKind::Linked) };
        if a.name(a.uses[i].name) != b.name(b.uses[j].name) || behind(g, one.file, l) != behind(g, other.file, r) {
            return Err(DoubtKind::Linked);
        }
    }
    Ok(true)
}

type Holder = (FileId, TypePath);

struct Contract<'g> {
    g: &'g Generation,
    callable: Declared,
    slot: Option<usize>,
    name: Name,
    open: Vec<Holder>,
    // On the way up, a common ancestor alone does not link peers.
    // Only descend through a matching contract or along its refinements.
    descend: HashMap<Holder, bool>,
    result: Related,
}

impl Contract<'_> {
    fn enter(&mut self, holder: Holder, descend: bool) {
        if let Some(known) = self.descend.get(&holder) {
            if *known || !descend { return; }
        }
        self.descend.insert(holder, descend);
        self.open.push(holder);
    }

    fn obstacle(&mut self, file: FileId, term: TermId, kind: DoubtKind) {
        let at = self.g.facts(file).and_then(|facts| name_in(facts, term));
        self.result.obstacles.push(Doubt { file, at, kind });
    }

    // The reverse walk is keyed by the type's spelling, but an edge needs
    // an exact target. Two nested or imported names may end in the same word.
    fn below(&mut self, owner: Declared, name: Name, descend: bool) {
        let g = self.g;
        // A missing base clause can hide an override even if every use
        // of the member itself is accounted for.
        for file in g.mentions().of([About::Lost(name)]) {
            let Some(f) = g.facts(file).filter(|f| f.language.family() == Family::Swift) else { continue };
            if let Some(at) = uses_of(f, name).find(|&id| f.uses[id].is_unplaced()) {
                self.result.obstacles.push(Doubt { file, at: Some(at), kind: DoubtKind::Linked });
            }
        }
        for file in g.mentions().of([About::Name(name)]) {
            let Some(f) = g.facts(file).filter(|f| f.language.family() == Family::Swift) else { continue };
            let refers = |term| name_in(f, term).is_some_and(|id| f.name(f.uses[id].name) == name);
            count(Work::PartsCompared, f.bases.len());
            for base in &f.bases {
                let follows = base.kind == BaseKind::Adds || descend && base.kind == BaseKind::Extends;
                if !follows || !refers(base.term) { continue; }
                match behind(g, file, base.term) {
                    Some(target) if target == owner => self.enter((file, base.of), descend),
                    None => self.obstacle(file, base.term, DoubtKind::Linked),
                    _ => {}
                }
            }
            count(Work::PartsCompared, f.decls.len());
            for (_, decl) in f.decls.iter().filter(|(_, d)| d.flags.has(Flags::ALIAS)) {
                if let Typing::Written(term) = decl.typing {
                    if refers(term) && behind(g, file, term) == Some(owner) { self.enter((file, decl.path), descend); }
                }
            }
        }
    }

    fn link(&mut self, holder: Holder) {
        let (file, path) = holder;
        let g = self.g;
        let Some(f) = g.facts(file) else { return };
        let mut matched = false;
        for decl in f.declared_in(path, self.name) {
            let other = Declared { file, decl };
            if !f.decls[decl].flags.has(Flags::MEMBER) { continue; }
            if other != self.callable {
                match matches_slot(g, self.callable, other) {
                    Ok(false) => continue,
                    Err(kind) => { self.result.obstacles.push(doubt(f, other, kind)); continue; }
                    Ok(true) => {}
                }
            }
            if matched { self.result.obstacles.push(doubt(f, other, DoubtKind::Linked)); }
            matched = true;
            if other == self.callable { continue; }
            let member = &f.decls[decl];
            if let Some(index) = self.slot {
                let param = member.signature.and_then(|sig| label(f, f.signatures[sig].params, index));
                if let Some(decl) = param { self.result.members.push(Declared { file, decl }); }
                else { self.result.obstacles.push(doubt(f, other, DoubtKind::Linked)); }
            } else {
                self.result.members.push(other);
            }
        }
        let descend = self.descend.get_mut(&holder).unwrap();
        *descend |= matched;
        let descend = *descend;
        if let Some(decl) = f.first_with_path(path) {
            let owner = Declared { file, decl };
            let ty = &f.decls[decl];
            if marks::generated(ty.flags) { self.result.obstacles.push(doubt(f, owner, DoubtKind::Generated)); }
            self.below(owner, f.name(ty.name), descend);
            if ty.flags.has(Flags::ALIAS) {
                if let Typing::Written(term) = ty.typing { self.above(file, term, descend); }
            }
        }
        count(Work::PartsCompared, f.bases.len());
        for base in f.bases.iter().filter(|b| b.of == path) {
            match base.kind {
                BaseKind::Adds => self.above(file, base.term, descend),
                BaseKind::Extends => self.above(file, base.term, false),
                BaseKind::Implements => self.obstacle(file, base.term, DoubtKind::Linked),
                _ => {}
            }
        }
    }

    fn above(&mut self, file: FileId, term: TermId, descend: bool) {
        if let Some(target) = behind(self.g, file, term) {
            if let Some(decl) = target.get(self.g) {
                self.enter((target.file, decl.path), descend);
                return;
            }
        }
        self.obstacle(file, term, DoubtKind::Outside);
    }
}

pub(crate) fn related(g: &Generation, targets: &[Declared], _: Option<Name>, _: usize) -> Related {
    let mut result = Related::default();
    let target = targets[0];
    let Some(f) = g.facts(target.file) else { return result };
    let d = &f.decls[target.decl];
    if let Some(attr) = wrapper(f, d) {
        let owner = behind(g, target.file, attr).and_then(|ty| ty.get(g));
        if !owner.is_some_and(|ty| marks::wrapper(ty.flags)) {
            result.obstacles.push(doubt(f, target, DoubtKind::Generated));
        }
    }
    if f.rules().confines(d) { return result; }
    let readers = ["Mirror", "NSClassFromString", "NSSelectorFromString", "Selector", "selector", "keyPath"];
    result.obstacles.extend(name_reader(g, Family::Swift, readers.into_iter().map(Name::new)));
    let Some((id, slot)) = callable(f, target.decl) else {
        result.obstacles.push(doubt(f, target, DoubtKind::Linked));
        return result;
    };
    let function = &f.decls[id];
    let at = Declared { file: target.file, decl: id };
    if slot.is_some() {
        if let Some(kind) = unproven(g, f, function) { result.obstacles.push(doubt(f, at, kind)); }
    }
    if !function.flags.has(Flags::MEMBER) { return result; }
    let mut walk = Contract {
        g, callable: at, slot, name: f.name(function.name), open: Vec::new(), descend: HashMap::new(), result,
    };
    walk.enter((target.file, function.container), true);
    while let Some(holder) = walk.open.pop() { walk.link(holder); }
    walk.result
}

pub(crate) fn new_name(g: &Generation, target: Declared, sites: &[Site], proposed: &str) -> Option<Doubt> {
    let f = g.facts(target.file)?;
    let name = Name::new(proposed);
    for site in sites {
        let facts = g.facts(site.file)?;
        if facts.uses[site.at].place != Place::Bare { continue; }
        if facts.openings(site.at).any(|(_, o)| matches!(o, Opening::Implicit(id) if facts.name(id) == name)) {
            return Some(Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) });
        }
    }
    let d = &f.decls[target.decl];
    if f.rules().confines(d) { return None; }
    if fixed(proposed) { return Some(doubt(f, target, DoubtKind::Reserved)); }
    if wrapper(f, d).is_some() {
        let names = ["_", "$"].map(|prefix| Name::new(&format!("{prefix}{proposed}")));
        if let Some(at) = name_reader(g, Family::Swift, names.into_iter()) { return Some(at); }
    }
    // A label may hide a different overload and a member may capture a
    // previously bare name in a separate extension. A collision needs proof.
    let mut files = g.mentions().of([About::Name(name)]);
    files.push(target.file);
    for file in files {
        let Some(facts) = g.facts(file).filter(|facts| facts.language == f.language) else { continue };
        if let Some(at) = uses_of(facts, name).next() {
            return Some(Doubt { kind: DoubtKind::Taken, file, at: Some(at) });
        }
    }
    None
}
