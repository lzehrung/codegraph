//! The edges of the detailed symbol graph. Its nodes are the declarations and imports of the modules themselves.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use super::definition::data_behind;
use super::{is_type, name_in, named_by, qualifier, Declared, Through};
use crate::engine::facts::{
    BaseKind, Builder, Decl, DeclId, DeclKind, FileFacts, Flags, Manner, Meaning, Place, ScopeId, ScopeKind, Term, Typing, Unnamed,
    Usage, UseId, EXPORTS_PATH,
};
use crate::engine::generation::Generation;
use crate::engine::name::{HashedMap, HashedSet};
use crate::engine::parallel;
use crate::engine::resolve::{FileResults, Resolution};
use crate::engine::rules::{DeclRole, MemberEdges, Sharing};
use crate::engine::tables::FileId;
use crate::engine::text::Span;
use crate::engine::work::{count, Work};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum EdgeLabel {
    Calls,
    Uses,
    Instantiates,
    MemberOf,
    Extends,
    Implements,
    Decorates,
    Mixin,
    Trait,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Edge {
    pub from: Declared,
    pub to: Declared,
    pub label: EdgeLabel,
    /// Where the file of `from` writes it.
    pub site: Option<Span>,
    /// Whether others are meant to replace `from`.
    pub is_overridable: bool,
    pub field_is_callable: bool,
}

/// Where a call stands that no named function contains.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Origin {
    Module,
    Anonymous(Span, Unnamed),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct OuterCall {
    pub file: FileId,
    pub origin: Origin,
    pub to: Declared,
    pub at: Span,
}

#[derive(Debug, Default)]
pub(crate) struct Graph {
    pub edges: Vec<Edge>,
    pub outer_calls: Vec<OuterCall>,
    /// Declarations that only announce something, each with the one that stands for it.
    pub joined: Vec<(Declared, Declared)>,
}

/// Which edges a caller wants.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Extent {
    All,
    /// Without the bare names that a function takes from its imports, and without calls outside any named function.
    Members,
}

/// The edges that start in `files`, file by file. What members of related types mean to each other is left to the
/// pass over the finished graph, which also sees the files of other engines.
pub(crate) fn graph(generation: &Generation, files: &[FileId], extent: Extent, threads: usize) -> Graph {
    let parts = in_turn(generation, files, threads, |generation, file| {
        let mut part = FileGraph { generation, file, extent, graph: Graph::default(), seen: HashedSet::default(), made_of: HashedMap::default() };
        part.collect();
        part.graph
    });
    let mut whole = Graph::default();
    for part in parts {
        whole.edges.extend(part.edges);
        whole.outer_calls.extend(part.outer_calls);
        whole.joined.extend(part.joined);
    }
    whole
}

/// Asks the same of many files side by side. The answers come in the order of the files.
pub(super) fn in_turn<T: Send>(
    generation: &Generation,
    files: &[FileId],
    threads: usize,
    ask: impl Fn(&Generation, FileId) -> T + Sync,
) -> impl Iterator<Item = T> {
    let view = Mutex::new(Arc::new(generation.aside()));
    let latest = || view.lock().unwrap_or_else(PoisonError::into_inner);
    // Whoever starts the largest file last keeps all other threads waiting, so it goes first.
    let mut order: Vec<_> = files.iter().copied().enumerate().collect();
    order.sort_by_key(|(_, file)| Reverse(generation.head(*file).map_or(0, FileFacts::bytes_at_rest)));
    let mut parts = parallel::map(&order, parallel::threads_for(files.len(), threads), |&(place, file)| {
        let generation = latest().clone();
        let part = ask(&generation, file);
        // Nobody waits for the others. A view that has opened much goes with the last file that still reads it.
        let mut latest = latest();
        if let Some(next) = generation.settled_after(file).filter(|_| Arc::ptr_eq(&latest, &generation)) {
            *latest = Arc::new(next);
        }
        (place, part)
    });
    parts.sort_unstable_by_key(|(place, _)| *place);
    parts.into_iter().map(|(_, part)| part)
}

struct FileGraph<'g> {
    generation: &'g Generation,
    file: FileId,
    extent: Extent,
    graph: Graph,
    /// Relations that are recorded once per pair, wherever and how often they are written.
    seen: HashedSet<(Declared, Declared, EdgeLabel)>,
    /// The names in the types of what stands outside of every function, each with what has the type.
    made_of: HashedMap<UseId, DeclId>,
}

impl<'g> FileGraph<'g> {
    fn collect(&mut self) {
        let Some(facts) = self.generation.facts(self.file) else { return };
        let Some(results) = self.generation.results(self.file) else { return };
        self.memberships(facts, results);
        self.bases(facts, results);
        if facts.rules().member_edges == MemberEdges::Every {
            self.types(facts);
        }
        let announcements = facts.rules().announcements;
        self.graph.joined = announcements.map_or(Vec::new(), |announcements| announcements(self.generation, self.file));
        for (id, each) in facts.uses.iter() {
            // What looks like a call in a place that nobody read hardly is anything else.
            if each.manner == Manner::Tentative && !matches!(each.usage, Usage::Call(_)) { continue; }
            let resolved = results.of(id);
            let is_from_here = match resolved {
                Resolution::Local(_) => true,
                Resolution::Target(symbol) => symbol.file == self.file,
                _ => false,
            };
            let one = self.standing(facts, results, id);
            let targets = || one.into_iter().chain(Declared::all(self.generation, self.file, results, id).filter(|_| one.is_none()));
            // An alias stands for something else, mostly from another file.
            let is_alias = |target: Declared| {
                if target.file != self.file { return false; }
                let decl = &facts.decls[target.decl];
                facts.stands_for(decl).is_some() || each.usage == Usage::Read && facts.has_decl_role(decl, DeclRole::CallAlias)
            };
            let policy = facts.rules().member_edges;
            let attribute = matches!(policy, MemberEdges::Accesses | MemberEdges::InlineUnits | MemberEdges::Every)
                && matches!(each.usage, Usage::Read | Usage::Write)
                && (matches!(each.place, Place::Member(_)) || policy == MemberEdges::Every && matches!(each.place, Place::Key(_)));
            let chained = attribute
                && matches!(each.place, Place::Member(receiver)
                if matches!(facts.terms[receiver], Term::Name(base) if matches!(facts.uses[base].place, Place::Member(_))));
            // Most names are neither called nor taken from another file, and leave no edge.
            let is_call = matches!(each.usage, Usage::Call(_) | Usage::Construct(_) | Usage::Literal | Usage::Decorator);
            let is_type_here = policy == MemberEdges::InlineUnits && each.usage == Usage::Type;
            let is_every = policy == MemberEdges::Every;
            // A macro can have the name of what looks like a declaration.
            let is_own = |decl| targets().next() == Some(Declared { file: self.file, decl });
            let is_shown = is_every
                && match resolved {
                    // A struct inside of a function has fields as well.
                    Resolution::Local(decl) => facts.decls[decl].flags.has(Flags::MEMBER),
                    _ => matches!(resolved, Resolution::Target(_)),
                }
                && match each.place {
                    Place::Declaration(decl) => !is_own(decl),
                    _ => true,
                };
            // A word such as `method(:size)` names the function and does not run it.
            let is_named = each.usage == Usage::Named;
            if is_from_here && !is_named && !is_type_here && !is_shown && !chained && !is_call && !targets().next().is_some_and(is_alias) {
                continue;
            }
            // A pattern names a case of a type like a type: `Kind::Pair { id }`.
            let is_case = |target: &Declared| {
                is_type_here && target.get(self.generation).is_some_and(|decl| decl.kind == DeclKind::Class)
            };
            for target in targets() {
                let is_read = attribute && (each.usage == Usage::Read || is_every) || is_case(&target);
                let member_access = chained || is_named || is_read && (target.file != self.file || is_every);
                self.usage(facts, results, id, target, member_access);
            }
            let is_wanted = self.extent == Extent::All && each.place == Place::Bare;
            let data = is_wanted.then(|| data_behind(self.generation, self.file, facts, id)).flatten();
            if let Some((data, caller)) = data.and_then(|data| Some((data, self.caller(facts, each.scope, true)?))) {
                self.push(caller, data, EdgeLabel::Uses, None, false);
            }
        }
    }

    /// The declaration that stands for a thing with several. Its others have no node.
    fn standing(&self, facts: &FileFacts, results: &FileResults, id: UseId) -> Option<Declared> {
        facts.rules().announcements?;
        results.set(id).filter(|set| set.is_one)?;
        Declared::all(self.generation, self.file, results, id).next()
    }

    fn types(&mut self, facts: &FileFacts) {
        for (id, decl) in facts.decls.iter().filter(|(_, decl)| !decl.flags.has(Flags::LOCAL)) {
            let results = decl.signature.map(|signature| facts.list(facts.signatures[signature].results));
            let mut open = results.unwrap_or_default().to_vec();
            open.extend(if let Typing::Written(term) = decl.typing { Some(term) } else { None });
            while let Some(term) = open.pop() {
                match facts.terms[term] {
                    Term::Name(name) if self.made_of.contains_key(&name) => {}
                    Term::Name(name) => {
                        self.made_of.insert(name, id);
                        open.extend(if let Place::Member(of) = facts.uses[name].place { Some(of) } else { None });
                    }
                    Term::Applied { base, args } => open.extend(facts.list(args).iter().copied().chain([base])),
                    Term::Pointer(of) | Term::Sequence(of) => open.push(of),
                    _ => {}
                }
            }
        }
    }

    fn push(&mut self, from: Declared, to: Declared, label: EdgeLabel, site: Option<Span>, field_is_callable: bool) {
        if site.is_some() || self.seen.insert((from, to, label)) {
            let is_overridable = from.get(self.generation).is_some_and(|decl| decl.flags.has(Flags::OVERRIDABLE));
            let edge = Edge { from, to, label, site, is_overridable, field_is_callable };
            if self.graph.edges.last() != Some(&edge) {
                self.graph.edges.push(edge);
            }
        }
    }

    fn memberships(&mut self, facts: &FileFacts, results: &FileResults) {
        let owners = |id: DeclId| {
            let first = results.owners.partition_point(|(owned, _)| owned.index() < id.index());
            results.owners[first..].iter().take_while(move |(owned, _)| *owned == id).map(|(_, owner)| *owner)
        };
        let is_member = |decl: &Decl| {
            let is_function = decl.kind == DeclKind::Function && decl.flags.has(Flags::MEMBER);
            is_function || decl.flags.has(Flags::METHOD | Flags::STRUCTURAL | Flags::CALLABLE)
        };
        // A member that only gives another one a second name is no node.
        let is_node = |decl: &Decl| !is_hidden_function(decl) && !(is_member(decl) && is_hidden_alias(decl));
        for (id, decl) in facts.decls.iter().filter(|(_, decl)| is_node(decl)) {
            let from = Declared { file: self.file, decl: id };
            // Structural properties already have membership. Check their callability only when invoked.
            let callable = decl.flags.has(Flags::CHECK_CALLABLE)
                && !decl.flags.has(Flags::STRUCTURAL)
                && self.generation.field_is_callable(self.file, id);
            let around = self.enclosing_type(facts, decl.scope).filter(|_| is_member(decl) || callable);
            // A member also belongs to the other parts of its type. A receiver method can have a separate owner.
            let of = around.map_or(Some(id).filter(|_| !is_type(decl.kind)), |around| Some(around.decl));
            for owner in of.into_iter().flat_map(owners) {
                // `int kit::size() {}` is a function of a namespace.
                let is_type = |owner: &Declared| owner.get(self.generation).is_none_or(|decl| decl.kind != DeclKind::Namespace);
                if let Some(owner) = Declared::of_symbol(self.generation, owner).filter(is_type) {
                    self.push(from, owner, EdgeLabel::MemberOf, None, callable);
                }
            }
            if let Some(around) = around {
                self.push(from, around, EdgeLabel::MemberOf, None, callable);
            }
        }
    }

    /// The type whose body is this scope.
    fn enclosing_type(&self, facts: &FileFacts, scope: ScopeId) -> Option<Declared> {
        let decl = facts.scopes[scope].decl.filter(|_| facts.scopes[scope].kind == ScopeKind::Type)?;
        Some(Declared { file: self.file, decl })
    }

    fn bases(&mut self, facts: &FileFacts, results: &FileResults) {
        let mut owners = HashMap::new();
        if !facts.bases.is_empty() {
            for (id, decl) in facts.decls.iter().filter(|(_, decl)| is_type(decl.kind)) {
                owners.entry(decl.path).or_insert_with(Vec::new).push((id, decl));
            }
        }
        for base in &facts.bases {
            if base.kind == BaseKind::Adds {
                continue;
            }
            let (Some(parts), Some(at)) = (owners.get(&base.of), base.at) else { continue };
            // A type can have several parts, and the clause belongs to the one that it stands in.
            let before = parts.partition_point(|(_, decl)| {
                count(Work::PartsCompared, 1);
                decl.span.start < at.start
            });
            let Some(&(owner, decl)) = parts.get(before.saturating_sub(1)) else { continue };
            let Some(name) = name_in(facts, base.term) else { continue };
            let target = Declared::all(self.generation, self.file, results, name).next();
            // `class Row : KIT_BASE {}`, where the macro stands for the type.
            let can_be = |target: &Declared| {
                facts.rules().type_names.is_none() || target.get(self.generation).is_some_and(|decl| decl.meaning.overlaps(Meaning::TYPE))
            };
            let target = target.filter(can_be);
            // What a block declares for the first time is all that its own name leads to.
            let is_itself = |target: &Declared| target.file == self.file && facts.decls[target.decl].path == decl.path;
            let Some(target) = target.filter(|target| !is_itself(target)) else { continue };
            let is_interface = |decl: &Decl| decl.kind == DeclKind::Interface;
            let label = match base.kind {
                BaseKind::Embeds | BaseKind::Prepends | BaseKind::Singleton if !is_interface(decl) => facts.rules().embeds,
                BaseKind::Implements => EdgeLabel::Implements,
                // Where the clause does not say it, the interface itself does.
                _ if !is_interface(decl) && target.get(self.generation).is_some_and(is_interface) => {
                    EdgeLabel::Implements
                }
                _ => EdgeLabel::Extends,
            };
            self.push(Declared { file: self.file, decl: owner }, target, label, Some(at), false);
        }
    }

    /// An overload belongs to its implementation; a hidden constructor belongs to its type.
    fn caller(&self, facts: &FileFacts, scope: ScopeId, include_key: bool) -> Option<Declared> {
        let decl = facts.meant(facts.enclosing_function(scope, include_key)?);
        let own = Declared { file: self.file, decl };
        let of = Some(&facts.decls[decl]).filter(|decl| is_hidden_function(decl));
        of.and_then(|of| self.enclosing_type(facts, of.scope)).or(Some(own))
    }

    /// What is a node for something that is none: the type of a constructor, and what another name stands for.
    fn listed(&self, target: Declared, usage: Usage) -> Declared {
        let next = |at: &Declared| {
            let (facts, decl) = self.generation.facts(at.file).zip(at.get(self.generation))?;
            if is_hidden_function(decl) {
                let around =
                    facts.scopes[decl.scope].decl.filter(|_| facts.scopes[decl.scope].kind == ScopeKind::Type)?;
                return Some(Declared { decl: around, ..*at });
            }
            if matches!(usage, Usage::Call(_) | Usage::Literal | Usage::Read) && facts.has_decl_role(decl, DeclRole::CallAlias) {
                let Typing::Value(term) = decl.typing else { return None };
                let results = self.generation.results(at.file)?;
                let mut targets = Declared::all(self.generation, at.file, results, name_in(facts, term)?);
                return targets.next().filter(|_| targets.next().is_none());
            }
            named_by(self.generation, *at)
        };
        std::iter::successors(Some(target), next).take(16).last().unwrap_or(target)
    }

    /// What a property only repeats that a module publishes. `module.exports = { run: go }` hands out the function `go`,
    /// like `exports.run = go`, so whoever calls `run` is a caller of `go`. Two modules can take it from each other.
    fn behind_property(&self, target: Declared) -> Declared {
        let repeated = |at: &Declared| {
            let decl = at.get(self.generation).filter(|decl| decl.container == EXPORTS_PATH)?;
            let Typing::Value(value) = decl.typing else { return None };
            let Term::Name(name) = self.generation.facts(at.file)?.terms[value] else { return None };
            let mut found = Declared::all(self.generation, at.file, self.generation.results(at.file)?, name);
            found.next().filter(|found| found.get(self.generation).is_some_and(|it| !it.flags.has(Flags::PARAMETER)))
        };
        std::iter::successors(Some(target), repeated).take(16).last().unwrap_or(target)
    }

    fn usage(&mut self, facts: &FileFacts, results: &FileResults, id: UseId, target: Declared, member_access: bool) {
        let each = &facts.uses[id];
        let Some(named) = target.get(self.generation) else { return };
        let at_module = named.scope == Builder::module_scope();
        let is_receiver_method = at_module && named.flags.has(Flags::METHOD);
        let is_public = at_module && named.flags.has(Flags::EXPORTED);
        let target = self.listed(self.behind_property(target).fitting(self.generation, each.usage), each.usage);
        let Some(decl) = target.get(self.generation) else { return };
        if decl.flags.has(Flags::UNLISTED) {
            return;
        }
        let qualifier = qualifier(facts, results, id).map(|module| &facts.uses[module]);
        // `(await import("./module")).name` needs no import that binds the module.
        let is_behind_module = qualifier.is_some() || is_public && matches!(each.place, Place::Member(_));
        let is_sole = each.place == Place::Bare
            || is_behind_module && !is_receiver_method
            || facts.rules().member_edges == MemberEdges::Calls;
        let instance_super =
            matches!(each.place, Place::Member(of) if matches!(facts.terms[of], Term::InstanceSuper(_)));
        let callable = matches!(each.usage, Usage::Call(_))
            && (decl.kind == DeclKind::Function
                || decl.flags.has(Flags::CALLABLE)
                || decl.flags.has(Flags::CHECK_CALLABLE)
                    && self.generation.field_is_callable(target.file, target.decl)
                || is_type(decl.kind) && facts.rules().member_edges == MemberEdges::Every);
        let label = match each.usage {
            // What is called by the name of a type only converts to it, and no function runs, unless a member says what does.
            Usage::Call(_) if is_type(decl.kind) && !callable => facts.rules().constructor.map(|_| EdgeLabel::Instantiates),
            Usage::Call(_) if results.unfit.binary_search_by_key(&id.index(), |unfit| unfit.index()).is_ok() => None,
            // A bare name or the one of a module's export that is called is a function or holds one.
            Usage::Call(_) if (callable || is_sole) && !(instance_super && decl.kind == DeclKind::Variable) => {
                Some(EdgeLabel::Calls)
            }
            // What stands behind `new` is a class or holds one.
            Usage::Construct(_) | Usage::Literal => Some(EdgeLabel::Instantiates),
            _ => None,
        };
        // `package.Name` is one site.
        let mut method_call = false;
        let qualifier = qualifier.filter(|_| facts.rules().member_edges != MemberEdges::InlineUnits);
        let at = Span { start: qualifier.map_or(each.span.start, |package| package.span.start), end: each.span.end };
        if each.usage == Usage::Decorator {
            let behind = facts.decls.as_slice().partition_point(|decl| decl.span.start < each.span.start);
            let is_it = |id: &DeclId| facts.decls[*id].scope == each.scope;
            if let Some(decl) = facts.decls.ids().skip(behind).find(is_it) {
                self.push(Declared { file: self.file, decl }, target, EdgeLabel::Decorates, Some(at), false);
            }
            return;
        }
        if let Some(label) = label {
            if let Some(caller) = self.caller(facts, each.scope, false) {
                self.push(caller, target, label, Some(at), callable && decl.kind == DeclKind::Variable);
                method_call = is_receiver_method && label == EdgeLabel::Calls;
            } else if label == EdgeLabel::Calls && callable && self.extent == Extent::All {
                if is_unrun(facts, each.scope) {
                    return;
                }
                let function = facts.unnamed_function(each.scope);
                let origin = function.map_or(Origin::Module, |each| Origin::Anonymous(each.span, each.unnamed));
                self.graph.outer_calls.push(OuterCall { file: self.file, origin, to: target, at });
            }
        }
        // What a function takes from another module is a relation of its own; names of its own file are not. A type in an
        // inline module can be consumed from another module of the same file. There a bare name of another file always came
        // through an import, also through one of all names.
        let is_brought = facts.rules().member_edges == MemberEdges::InlineUnits || Through::of(facts, results, id).is_some();
        // A constant can name an imported type even when the export is itself a file alias.
        let through_alias = each.usage == Usage::Read && facts.has_decl_role(named, DeclRole::CallAlias);
        let is_alias = each.place == Place::Bare && (is_brought || through_alias);
        // Where files share their names, nobody writes where a type comes from. A full name says it for everything.
        let is_full = facts.rules().known_as.is_some() && matches!(decl.kind, DeclKind::Function | DeclKind::Variable);
        let shared = is_type(decl.kind)
            || is_full && !decl.flags.has(Flags::MEMBER)
            || decl.kind == DeclKind::Variable && decl.flags.has(Flags::MEMBER) && decl.flags.has(Flags::EXPORTED);
        let is_shared = facts.rules().sharing == Sharing::Program && shared && !is_unrun(facts, each.scope);
        let is_wanted = is_behind_module || (is_alias || is_shared) && self.extent == Extent::All;
        let is_every = facts.rules().member_edges == MemberEdges::Every && label.is_none() && self.extent == Extent::All;
        // The type of a field is something that the class around it needs.
        let class = || self.enclosing_type(facts, each.scope).filter(|_| is_every);
        let typed = || self.made_of.get(&id).filter(|_| is_every).map(|decl| Declared { file: self.file, decl: *decl });
        if let Some(caller) = self.caller(facts, each.scope, true).or_else(class).or_else(typed).filter(|caller| *caller != target) {
            let unit = |scope| facts.scopes_from(scope).find(|(_, s)| s.kind == ScopeKind::Namespace).map(|(id, _)| id);
            let crosses = target.file == self.file && matches!(each.usage, Usage::Type | Usage::Qualifier)
                && facts.rules().member_edges == MemberEdges::InlineUnits && unit(each.scope) != unit(decl.scope);
            // `row->apply(3)` runs what a field holds.
            let is_held = is_every && decl.kind == DeclKind::Variable && matches!(each.place, Place::Member(_)) && matches!(each.usage, Usage::Call(_));
            if (member_access || is_held) && named.flags.has(Flags::MEMBER) {
                self.push(caller, target, EdgeLabel::Uses, Some(at), false);
            } else if crosses || is_wanted && !method_call && target.file != self.file || is_every {
                self.push(caller, target, EdgeLabel::Uses, None, false);
            }
        }
    }
}

/// Whether nothing in a scope ever runs.
pub(super) fn is_unrun(facts: &FileFacts, scope: ScopeId) -> bool {
    facts.scopes_from(scope).any(|(_, scope)| scope.is_discarded)
}

/// Whether a function is no node of its own.
fn is_hidden_alias(decl: &Decl) -> bool {
    decl.flags.has(Flags::ALIAS) && decl.flags.has(Flags::UNLISTED)
}

fn is_hidden_function(decl: &Decl) -> bool {
    decl.kind == DeclKind::Function && decl.flags.has(Flags::UNLISTED) && !is_hidden_alias(decl)
}
