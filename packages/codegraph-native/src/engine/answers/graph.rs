//! The edges of the detailed symbol graph. Its nodes are the declarations and imports of the modules themselves.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use super::definition::data_behind;
use super::{is_type, name_in, qualifier, Declared, Through};
use crate::engine::facts::{
    BaseKind, Builder, DeclId, DeclKind, FileFacts, Flags, Place, ScopeId, ScopeKind, Term, Typing, Unnamed, Usage,
    UseId, EXPORTS_PATH,
};
use crate::engine::generation::Generation;
use crate::engine::name::HashedSet;
use crate::engine::parallel;
use crate::engine::resolve::{FileResults, Resolution};
use crate::engine::rules::MemberEdges;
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
    let view = Mutex::new(Arc::new(generation.aside()));
    let latest = || view.lock().unwrap_or_else(PoisonError::into_inner);
    // Whoever starts the largest file last keeps all other threads waiting, so it goes first.
    let mut order: Vec<_> = files.iter().copied().enumerate().collect();
    order.sort_by_key(|(_, file)| Reverse(generation.head(*file).map_or(0, FileFacts::bytes_at_rest)));
    let mut parts = parallel::map(&order, parallel::threads_for(files.len(), threads), |&(place, file)| {
        let generation = latest().clone();
        let mut part =
            FileGraph { generation: &generation, file, extent, graph: Graph::default(), seen: HashedSet::default() };
        part.collect();
        // Nobody waits for the others. A view that has opened much goes with the last file that still reads it.
        let mut latest = latest();
        if let Some(next) = generation.settled().filter(|_| Arc::ptr_eq(&latest, &generation)) {
            *latest = Arc::new(next);
        }
        (place, part.graph)
    });
    parts.sort_unstable_by_key(|(place, _)| *place);
    let mut whole = Graph::default();
    for (_, part) in parts {
        whole.edges.extend(part.edges);
        whole.outer_calls.extend(part.outer_calls);
    }
    whole
}

struct FileGraph<'g> {
    generation: &'g Generation,
    file: FileId,
    extent: Extent,
    graph: Graph,
    /// Relations that are recorded once per pair, wherever and how often they are written.
    seen: HashedSet<(Declared, Declared, EdgeLabel)>,
}

impl<'g> FileGraph<'g> {
    fn collect(&mut self) {
        let Some(facts) = self.generation.facts(self.file) else { return };
        let Some(results) = self.generation.results(self.file) else { return };
        self.memberships(facts, results);
        self.bases(facts, results);
        for (id, each) in facts.uses.iter() {
            // What looks like a call in a place that nobody read hardly is anything else.
            if each.tentative && !matches!(each.usage, Usage::Call(_)) { continue; }
            let resolved = results.of(id);
            let is_from_here = match resolved {
                Resolution::Local(_) => true,
                Resolution::Target(symbol) => symbol.file == self.file,
                _ => false,
            };
            let policy = facts.rules().member_edges;
            let attribute = matches!(policy, MemberEdges::Accesses | MemberEdges::InlineUnits)
                && matches!(each.usage, Usage::Read | Usage::Write)
                && matches!(each.place, Place::Member(_));
            let chained = attribute
                && matches!(each.place, Place::Member(receiver)
                if matches!(facts.terms[receiver], Term::Name(base) if matches!(facts.uses[base].place, Place::Member(_))));
            // Most names are neither called nor taken from another file, and leave no edge.
            if is_from_here
                && !(policy == MemberEdges::InlineUnits && each.usage == Usage::Type)
                && !chained
                && !matches!(each.usage, Usage::Call(_) | Usage::Construct(_) | Usage::Literal | Usage::Decorator)
            {
                continue;
            }
            // A pattern names a case of a type like a type: `Kind::Pair { id }`.
            let is_case = |target: &Declared| {
                policy == MemberEdges::InlineUnits
                    && each.usage == Usage::Type
                    && target.get(self.generation).is_some_and(|decl| decl.kind == DeclKind::Class)
            };
            for target in Declared::all(self.generation, self.file, results, id) {
                let is_read = attribute && each.usage == Usage::Read || is_case(&target);
                let member_access = chained || is_read && target.file != self.file;
                self.usage(facts, results, id, target, member_access);
            }
            let is_wanted = self.extent == Extent::All && each.place == Place::Bare;
            let data = is_wanted.then(|| data_behind(self.generation, self.file, facts, id)).flatten();
            if let Some((data, caller)) = data.and_then(|data| Some((data, self.caller(facts, each.scope, true)?))) {
                self.push(caller, data, EdgeLabel::Uses, None, false);
            }
        }
    }

    fn push(&mut self, from: Declared, to: Declared, label: EdgeLabel, site: Option<Span>, field_is_callable: bool) {
        if site.is_some() || self.seen.insert((from, to, label)) {
            let is_overridable = from.get(self.generation).is_some_and(|decl| decl.flags.has(Flags::OVERRIDABLE));
            self.graph.edges.push(Edge { from, to, label, site, is_overridable, field_is_callable });
        }
    }

    fn memberships(&mut self, facts: &FileFacts, results: &FileResults) {
        let owners: HashMap<_, _> = results.owners.iter().map(|(method, owner)| (*method, *owner)).collect();
        for (id, decl) in facts.decls.iter() {
            let from = Declared { file: self.file, decl: id };
            // Structural properties already have membership. Check their callability only when invoked.
            let callable = decl.flags.has(Flags::CHECK_CALLABLE)
                && !decl.flags.has(Flags::STRUCTURAL)
                && self.generation.field_is_callable(self.file, id);
            let owner = match owners.get(&id) {
                Some(owner) => Declared::of_symbol(self.generation, *owner),
                None => {
                    let member_function = decl.kind == DeclKind::Function && decl.flags.has(Flags::MEMBER);
                    let owned = decl.flags.has(Flags::METHOD | Flags::STRUCTURAL | Flags::CALLABLE) || callable;
                    (member_function || owned).then(|| self.enclosing_type(facts, decl.scope)).flatten()
                }
            };
            if let Some(owner) = owner {
                self.push(from, owner, EdgeLabel::MemberOf, None, callable);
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
            // What a block declares for the first time is all that its own name leads to.
            let is_itself = |target: &Declared| target.file == self.file && facts.decls[target.decl].path == decl.path;
            let Some(target) = target.filter(|target| !is_itself(target)) else { continue };
            let label = match base.kind {
                BaseKind::Embeds if decl.kind != DeclKind::Interface => EdgeLabel::Implements,
                BaseKind::Implements => EdgeLabel::Implements,
                _ => EdgeLabel::Extends,
            };
            self.push(Declared { file: self.file, decl: owner }, target, label, Some(at), false);
        }
    }

    /// The function around a scope. The types in the signature of an overload are taken by the one that it belongs to.
    fn caller(&self, facts: &FileFacts, scope: ScopeId, include_key: bool) -> Option<Declared> {
        let decl = facts.enclosing_function(scope, include_key)?;
        Some(Declared { file: self.file, decl: facts.meant(decl) })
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
        let target = self.behind_property(target).fitting(self.generation, each.usage);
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
                    && self.generation.field_is_callable(target.file, target.decl));
        let label = match each.usage {
            // What is called by the name of a type only converts to it, and no function runs, unless a member says what does.
            Usage::Call(_) if is_type(decl.kind) && !callable => facts.rules().constructor.map(|_| EdgeLabel::Instantiates),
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
                if facts.scopes_from(each.scope).any(|(_, scope)| scope.is_discarded) {
                    return;
                }
                let function = facts.unnamed_function(each.scope);
                let origin = function.map_or(Origin::Module, |each| Origin::Anonymous(each.span, each.unnamed));
                self.graph.outer_calls.push(OuterCall { file: self.file, origin, to: target, at });
            }
        }
        // A type in an inline module can be consumed from another module of the same file.
        // There a bare name of another file always came through an import, also through one of all names.
        let is_brought = facts.rules().member_edges == MemberEdges::InlineUnits || Through::of(facts, results, id).is_some();
        let is_alias = each.place == Place::Bare && is_brought;
        let is_wanted = is_behind_module || is_alias && self.extent == Extent::All;
        if let Some(caller) = self.caller(facts, each.scope, true) {
            let unit = |scope| facts.scopes_from(scope).find(|(_, s)| s.kind == ScopeKind::Namespace).map(|(id, _)| id);
            let crosses = target.file == self.file && each.usage == Usage::Type
                && facts.rules().member_edges == MemberEdges::InlineUnits && unit(each.scope) != unit(decl.scope);
            if member_access && named.flags.has(Flags::MEMBER) {
                self.push(caller, target, EdgeLabel::Uses, Some(at), false);
            } else if crosses || is_wanted && !method_call && target.file != self.file {
                self.push(caller, target, EdgeLabel::Uses, None, false);
            }
        }
    }
}
