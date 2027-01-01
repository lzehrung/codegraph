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
        if self.last() != binder {
            self.others.push(binder);
        }
    }

    pub(super) fn last(&self) -> Binder {
        *self.others.last().unwrap_or(&self.first)
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = Binder> + '_ {
        std::iter::once(self.first).chain(self.others.iter().copied())
    }

    pub(super) fn decls(&self) -> impl Iterator<Item = DeclId> + '_ {
        self.iter().filter_map(|binder| if let Binder::Decl(id) = binder { Some(id) } else { None })
    }

    fn imports(&self) -> impl Iterator<Item = ImportId> + '_ {
        self.iter().filter_map(|binder| if let Binder::Import(id) = binder { Some(id) } else { None })
    }
}

pub(super) type Bindings = HashedMap<(ScopeId, Name), Chain>;

/// `flow` says what a name is at a place if the language can bind it again.
pub(super) fn link(facts: &mut FileFacts, mut bindings: Bindings, flow: Option<&Flow>) {
    for chain in bindings.values_mut().filter(|chain| flow.is_none() && !chain.others.is_empty()) {
        shorten(facts, chain);
    }
    let (open, labels) = (open_names(facts), labels(facts));
    let globs = facts.imports.as_slice().iter().filter(|import| import.kind == ImportKind::Star && flow.is_none());
    let globs = globs.map(|import| import.scope).collect();
    let linker = Linker { facts, bindings, flow, sets: RefCell::default(), open, labels, globs };
    let found: Vec<_> = facts.uses.iter().map(|(_, each)| linker.answer(each)).collect();
    facts.among = linker.sets.into_inner();
    let (imports, details) = (&mut facts.imports, &mut *facts.details);
    for ((lexical, opened), each) in found.into_iter().zip(details.uses.as_mut_slice()) {
        if let (Lexical::Import(import), Usage::Write) = (lexical, each.usage) {
            // The name of an `import` is fixed, whatever a program tries.
            imports[import].is_rebound = imports[import].by_require();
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
        if decl.flags.has(Flags::VARIANT) {
            return true;
        }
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
    /// The scopes that import all names of something.
    globs: HashSet<ScopeId>,
}

fn open_names(facts: &FileFacts) -> HashSet<(ScopeId, Name)> {
    let unplaced = facts.uses.iter().filter(|(_, each)| each.can_declare());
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
            // An explicit binding for a write, or a local suggestion for what other files can have as well.
            (Place::Bare | Place::Member(_) | Place::Key(_) | Place::KeyOrName(_), _) if wanted.lexical != Lexical::Free => {
                (wanted.lexical, None)
            }
            (Place::Bare | Place::KeyOrName(_), Some(flow)) => (self.in_force(flow, wanted), None),
            (Place::Bare | Place::KeyOrName(_) | Place::Hint(None), None) => self.look_up(wanted),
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
        let (mut opened, mut others) = (None, Vec::new());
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
            let (mut found, before) = (None, others.len());
            for id in candidates.filter(|id| binds(facts, *id, wanted, meaning)) {
                let flags = facts.decls[id].flags;
                // A build without this one means whatever comes next. In `let size = grow(size)` for one build, that is
                // no variant of the other builds.
                if flags.has(Flags::VARIANT) {
                    let is_around = |other: &Decl| {
                        other.flags.has(Flags::VARIANT)
                            && (other.span.end..other.visible_from).contains(&wanted.span.start)
                    };
                    let is_hidden =
                        chain.is_some_and(|chain| chain.decls().any(|other| is_around(&facts.decls[other])));
                    if !is_hidden && self.adds(&mut others, before, Binder::Decl(id)) {
                        return (self.beside(others, Lexical::Free), opened);
                    }
                    continue;
                }
                // Overloads stand before the implementation they belong to.
                if !flags.has(Flags::SIGNATURE) {
                    return (self.beside(others, Lexical::Local(id)), opened);
                }
                found = found.or(Some(id));
            }
            if let Some(id) = found {
                return (self.beside(others, Lexical::Local(id)), opened);
            }
            if facts.scopes[scope].opening.is_some() {
                opened = opened.or(Some(scope));
            }
            at = facts.scopes[scope].parent;
            for import in chain.into_iter().flat_map(Chain::imports) {
                if facts.imports[import].standing == Standing::Sole {
                    return (self.beside(others, Lexical::Import(import)), opened);
                }
                if self.adds(&mut others, before, Binder::Import(import)) {
                    return (self.beside(others, Lexical::Free), opened);
                }
            }
            if !self.open.is_empty() && self.open.contains(&(scope, name)) {
                return (self.beside(others, Lexical::Unsure), opened);
            }
        }
        (self.beside(others, Lexical::Free), opened)
    }

    /// Adds a binding that other builds lack to those of its scope from `before` on. Says whether every build has either this
    /// one or the last, so that none goes on to what stands behind them.
    fn adds(&self, others: &mut Vec<Binder>, before: usize, next: Binder) -> bool {
        let condition = |binder: Binder| self.facts.condition_at(self.facts.place_of(binder).1);
        let both = (others[before..].last().and_then(|last| condition(*last)), condition(next));
        others.push(next);
        matches!(both, (Some(last), Some(next)) if last.is_opposite(next))
    }

    /// What a name is that some builds bind to one of `each`, and the others to `last`. The nearest binding comes first.
    fn beside(&self, mut each: Vec<Binder>, last: Lexical) -> Lexical {
        match last {
            _ if each.is_empty() => return last,
            Lexical::Local(id) => each.push(Binder::Decl(id)),
            Lexical::Import(id) => each.push(Binder::Import(id)),
            _ => {}
        }
        // A build without the only one has what a glob of the same scope brings.
        let is_alone = each.iter().all(|one| !self.globs.contains(&self.facts.place_of(*one).0));
        match (last, &each[..]) {
            (Lexical::Free, [Binder::Decl(id)]) if is_alone => Lexical::Local(*id),
            (Lexical::Free, [Binder::Import(id)]) if is_alone => Lexical::Import(*id),
            _ => Lexical::Among(self.sets.borrow_mut().push(Among { each, is_open: last == Lexical::Unsure })),
        }
    }
}

impl Linker<'_> {
    /// What a bare name is where a name can be bound again. Nothing inside the body of a class sees the names of the class.
    fn in_force(&self, flow: &Flow, wanted: &Use) -> Lexical {
        let name = self.facts.name(wanted.name);
        let (mut function, mut asks_file) = (None, false);
        // The head of a declaration belongs to what is around it.
        let mut is_head = true;
        for (id, scope) in self.facts.scopes_from(wanted.scope) {
            let (spot, is_class) = ((id, name), scope.kind == ScopeKind::Type);
            asks_file |= flow.globals.contains(&spot);
            let is_hidden = is_class && id != wanted.scope && !is_head;
            is_head &= scope.kind == ScopeKind::Head;
            if !(is_hidden || asks_file && scope.parent.is_some()) {
                if self.open.contains(&spot) {
                    return Lexical::Unsure;
                }
                // A written type can name a class that the body declares later. A variable of the name is not in force yet.
                let is_type = |binder: &Binder| matches!(binder, Binder::Decl(id) if self.facts.decls[*id].kind == DeclKind::Class);
                let late = flow.ends.get(&spot).filter(|_| is_class && wanted.usage == Usage::Type);
                let late = late.filter(|set| set.each.iter().all(is_type));
                let set = flow.seen(&spot, scope.kind, wanted.span.start, function);
                if let Some(set) = set.or_else(|| late.cloned()) {
                    // A name with one binding is that or nothing, whatever leads here. Only a class asks further out.
                    let stars = set.stars();
                    let is_sole = |chain: &&Chain| chain.others.is_empty() && !is_class && stars.is_none();
                    let only = self.bindings.get(&spot).filter(is_sole);
                    let each = only.map_or(&*set.each, |chain| std::slice::from_ref(&chain.first));
                    return self.one_of(each, stars, only.is_none() && set.is_open);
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

    fn one_of(&self, each: &[Binder], stars: Option<Binder>, is_open: bool) -> Lexical {
        match (each, stars) {
            ([Binder::Decl(id)], None) if !is_open => Lexical::Local(*id),
            ([Binder::Import(id)], None) if !is_open => Lexical::Import(*id),
            ([], None) => Lexical::Unsure,
            _ => {
                let each = each.iter().copied().chain(stars).collect();
                Lexical::Among(self.sets.borrow_mut().push(Among { each, is_open }))
            }
        }
    }
}

/// The nearest declaration of the file that a bare name can mean, whatever else could be one.
pub(crate) fn bound_around(facts: &FileFacts, id: UseId) -> Option<DeclId> {
    let wanted = &facts.uses[id];
    let (name, meaning) = (facts.name(wanted.name), wanted.usage.meaning(facts.rules()));
    let is_it = |id, decl: &Decl| facts.name(decl.name) == name && binds(facts, id, wanted, meaning);
    let own = |scope| facts.decls.iter().find(|(id, decl)| decl.scope == scope && is_it(*id, decl));
    facts.scopes_from(wanted.scope).find_map(|(scope, _)| own(scope)).map(|(id, _)| id)
}

/// Whether a use that asks for the meaning sees a declaration of its name.
fn binds(facts: &FileFacts, id: DeclId, wanted: &Use, meaning: Meaning) -> bool {
    let decl = &facts.decls[id];
    let is_apart = || {
        let is_run = matches!(wanted.usage, Usage::Call(_)) && decl.kind == DeclKind::Variable;
        is_run && !facts.rules().runs_variables
    };
    decl.visible_from <= wanted.span.start && decl.meaning.overlaps(meaning) && !is_apart()
}
