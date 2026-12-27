//! Answers bare names from the scopes of their own file, once, for every language.
//!
//! Runs after the whole file is read, because in most languages a use can stand before its declaration.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use super::flow::Flow;
use super::*;
use crate::engine::name::HashedMap;
use crate::engine::rules::Sharing;
use crate::engine::work::{count, Work};

/// What binds one name in one scope, in source order.
pub(super) struct Chain {
    first: Binder,
    /// Few names have more than one, and an empty list costs no allocation.
    others: Vec<Binder>,
}

impl Chain {
    pub(super) fn new(first: Binder) -> Self {
        Self { first, others: Vec::new() }
    }

    /// Adds what binds the name next, unless the chain ends with it already.
    pub(super) fn add(&mut self, binder: Binder) {
        if *self.others.last().unwrap_or(&self.first) != binder {
            self.others.push(binder);
        }
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = Binder> + '_ {
        std::iter::once(self.first).chain(self.others.iter().copied())
    }

    pub(super) fn decls(&self) -> impl Iterator<Item = DeclId> + '_ {
        self.iter().filter_map(|binder| if let Binder::Decl(id) = binder { Some(id) } else { None })
    }

    fn import(&self) -> Option<ImportId> {
        self.iter().find_map(|binder| if let Binder::Import(id) = binder { Some(id) } else { None })
    }
}

pub(super) type Bindings = HashedMap<(ScopeId, Name), Chain>;

/// `flow` says what a name is at a place if the language can bind it again.
pub(super) fn link(facts: &mut FileFacts, mut bindings: Bindings, flow: Option<&Flow>) {
    for chain in bindings.values_mut().filter(|chain| flow.is_none() && !chain.others.is_empty()) {
        shorten(facts, chain);
    }
    let (open, labels, parts) = (open_names(facts), labels(facts), parts(facts));
    let linker = Linker { facts, bindings, flow, sets: RefCell::default(), open, labels, parts };
    let found: Vec<_> = facts.uses.iter().map(|(_, each)| linker.answer(each)).collect();
    facts.among = linker.sets.into_inner();
    let (imports, details) = (&mut facts.imports, &mut *facts.details);
    for ((lexical, opened), each) in found.into_iter().zip(details.uses.as_mut_slice()) {
        if let (Lexical::Import(import), Usage::Write) = (lexical, each.usage) {
            // The name of an `import` is fixed, whatever a program tries.
            imports[import].is_rebound = imports[import].by_require;
        }
        each.lexical = lexical;
        each.opened = opened;
    }
}

/// Leaves out of a chain what no lookup can end at, because an earlier declaration always answers first. Otherwise each
/// use of a name would walk over all of its declarations, and a generated file can have thousands.
fn shorten(facts: &FileFacts, chain: &mut Chain) {
    // By meaning, from where on a declaration with a body answers a lookup, and from where on any does.
    let mut answered = [[u32::MAX; 2]; Meaning::COUNT];
    let mut is_reached = |binder: Binder| {
        let Binder::Decl(id) = binder else { return true };
        let decl = &facts.decls[id];
        let has_body = !decl.flags.has(Flags::SIGNATURE);
        let mut is_reached = false;
        for meaning in decl.meaning.each() {
            let [whole, any] = &mut answered[meaning.index()];
            is_reached |= decl.visible_from < if has_body { *whole } else { *any };
            *any = decl.visible_from.min(*any);
            if has_body {
                *whole = decl.visible_from.min(*whole);
            }
        }
        is_reached
    };
    is_reached(chain.first);
    chain.others.retain(|binder| is_reached(*binder));
}

struct Linker<'f> {
    facts: &'f FileFacts,
    bindings: Bindings,
    flow: Option<&'f Flow>,
    sets: RefCell<Arena<Among>>,
    /// The names that no rule took, under each scope that they could be declared in: from the one around them up to
    /// the one that a hoisted declaration would go to.
    open: HashSet<(ScopeId, Name)>,
    /// Labels have a namespace of their own that spans the whole function, also before the label.
    labels: HashMap<(ScopeId, NameId), DeclId>,
    /// What a bare name in any block of an enum or a namespace can reach, by the path of both and the name.
    parts: HashMap<(TypePath, Name), Vec<DeclId>>,
}

fn open_names(facts: &FileFacts) -> HashSet<(ScopeId, Name)> {
    let unplaced = facts.uses.iter().filter(|(_, each)| each.place == Place::Unplaced);
    let around =
        |each: &Use| facts.scopes_from(each.scope).map(|(id, _)| (id, facts.name(each.name))).collect::<Vec<_>>();
    unplaced.flat_map(|(_, each)| around(each)).collect()
}

fn labels(facts: &FileFacts) -> HashMap<(ScopeId, NameId), DeclId> {
    let mut labels = HashMap::new();
    for (id, decl) in facts.decls.iter().filter(|(_, decl)| decl.kind == DeclKind::Label) {
        labels.entry((function_scope(facts, decl.scope), decl.name)).or_insert(id);
    }
    labels
}

fn parts(facts: &FileFacts) -> HashMap<(TypePath, Name), Vec<DeclId>> {
    let mut parts = HashMap::<_, Vec<_>>::new();
    for (id, decl) in facts.decls.iter() {
        if has_parts(facts, &facts.scopes[decl.scope]) {
            parts.entry((decl.container, facts.name(decl.name))).or_default().push(id);
        }
    }
    parts
}

/// Whether all parts of a body see each other's names: an enum or a namespace.
pub(crate) fn has_parts(facts: &FileFacts, scope: &Scope) -> bool {
    scope.kind == ScopeKind::Namespace || scope.decl.is_some_and(|decl| facts.decls[decl].kind == DeclKind::Enum)
}

fn function_scope(facts: &FileFacts, mut scope: ScopeId) -> ScopeId {
    while let (true, Some(parent)) = (facts.scopes[scope].kind != ScopeKind::Function, facts.scopes[scope].parent) {
        scope = parent;
    }
    scope
}

impl Linker<'_> {
    /// What the file itself says about a use, and the innermost open scope on the way to it.
    fn answer(&self, wanted: &Use) -> (Lexical, Option<ScopeId>) {
        match (wanted.place, self.flow) {
            // A rule has said which variable a plain write belongs to.
            (Place::Bare, Some(_)) if wanted.lexical != Lexical::Free => (wanted.lexical, None),
            (Place::Bare | Place::KeyOrName(_), Some(flow)) => (self.in_force(flow, wanted), None),
            (Place::Bare | Place::KeyOrName(_), None) => self.look_up(wanted),
            (Place::Label, _) => {
                let label = self.labels.get(&(function_scope(self.facts, wanted.scope), wanted.name));
                (label.map_or(Lexical::Free, |label| Lexical::Local(*label)), None)
            }
            _ => (Lexical::Free, None),
        }
    }

    fn look_up(&self, wanted: &Use) -> (Lexical, Option<ScopeId>) {
        let facts = self.facts;
        let name = facts.name(wanted.name);
        let meaning = wanted.usage.meaning(facts.rules());
        let mut opened = None;
        let mut at = Some(wanted.scope);
        while let Some(scope) = at {
            if wanted.usage == Usage::Qualifier
                && facts.rules().sharing == Sharing::Package
                && facts.scopes[scope].parent.is_none()
            {
                // A Go package qualifier is file-scoped, unlike the types and values declared at the top level.
                return (Lexical::Free, opened);
            }
            // Whatever the scope declares comes before what it imports.
            let chain = self.bindings.get(&(scope, name));
            let candidates = chain.into_iter().flat_map(Chain::decls).inspect(|_| count(Work::PartsCompared, 1));
            let mut found = None;
            for id in candidates.filter(|id| binds(&facts.decls[*id], wanted, meaning)) {
                // Overloads stand before the implementation they belong to.
                if !facts.decls[id].flags.has(Flags::SIGNATURE) {
                    return (Lexical::Local(id), opened);
                }
                found = found.or(Some(id));
            }
            let elsewhere = || self.in_other_part(&facts.scopes[scope], name, wanted, meaning);
            if let Some(id) = found.or_else(elsewhere) {
                return (Lexical::Local(id), opened);
            }
            if facts.scopes[scope].opening.is_some() {
                opened = opened.or(Some(scope));
            }
            at = facts.scopes[scope].parent;
            match chain.and_then(Chain::import) {
                Some(import) => return (Lexical::Import(import), opened),
                None if !self.open.is_empty() && self.open.contains(&(scope, name)) => {
                    return (Lexical::Unsure, opened);
                }
                None => {}
            }
        }
        (Lexical::Free, opened)
    }
}

impl Linker<'_> {
    /// What a bare name is where a name can be bound again. Nothing inside the body of a class sees the names of the class.
    fn in_force(&self, flow: &Flow, wanted: &Use) -> Lexical {
        let name = self.facts.name(wanted.name);
        let (mut function, mut asks_file) = (None, false);
        for (id, scope) in self.facts.scopes_from(wanted.scope) {
            let (spot, is_class) = ((id, name), scope.kind == ScopeKind::Type);
            asks_file |= flow.globals.contains(&spot);
            if !(is_class && id != wanted.scope || asks_file && scope.parent.is_some()) {
                let is_unsure = self.open.contains(&spot);
                if let Some(set) = flow.seen(&spot, scope.kind, wanted.span.start, function) {
                    // A name with one binding is that or nothing, whatever leads here. Only a class asks further out.
                    let only = self.bindings.get(&spot).filter(|chain| chain.others.is_empty() && !is_class);
                    let each = only.map_or(&*set.each, |chain| std::slice::from_ref(&chain.first));
                    return self.one_of(each, is_unsure || only.is_none() && set.is_open);
                }
                if is_unsure {
                    return Lexical::Unsure;
                }
                // For a name that it binds only later, the body of a class asks the file and never a function around it.
                asks_file |= is_class && flow.ends.contains_key(&spot);
            }
            if scope.kind == ScopeKind::Function {
                function = Some(id);
            }
        }
        Lexical::Free
    }

    fn one_of(&self, each: &[Binder], is_open: bool) -> Lexical {
        match each {
            [Binder::Decl(id)] if !is_open => Lexical::Local(*id),
            [Binder::Import(id)] if !is_open => Lexical::Import(*id),
            [] => Lexical::Unsure,
            _ => Lexical::Among(self.sets.borrow_mut().push(Among { each: each.to_vec(), is_open })),
        }
    }

    fn in_other_part(&self, scope: &Scope, name: Name, wanted: &Use, meaning: Meaning) -> Option<DeclId> {
        if self.parts.is_empty() || !has_parts(self.facts, scope) {
            return None;
        }
        let candidates = self.parts.get(&(scope.container, name)).into_iter().flatten().copied();
        candidates.map(|id| self.facts.meant(id)).find(|id| binds(&self.facts.decls[*id], wanted, meaning))
    }
}

/// Whether a use that asks for the meaning sees a declaration of its name.
fn binds(decl: &Decl, wanted: &Use, meaning: Meaning) -> bool {
    decl.visible_from <= wanted.span.start && decl.meaning.overlaps(meaning)
}
