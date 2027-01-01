//! The shared half of every lowering: names, scopes, declarations, uses and terms are created here, so a language
//! module only decides which syntax means which fact.

use std::cell::LazyCell;
use std::collections::HashSet;

use tree_sitter::Node;

use super::docs::Docs;
use super::flow::Flow;
use super::lower::Beside;
use super::lexical::{self, Bindings, Chain};
use super::spelling::canonical;
use super::tokens::Tokens;
use super::*;
use crate::engine::name::{hash_of, HashedMap, HashedSet};
use crate::engine::rules::{At, Reach, Sharing};
use crate::engine::text::Utf16Offsets;

/// The path of everything declared directly in a file or package.
pub(crate) const ROOT_PATH: TypePath = 0;

/// The path of what a file declares for every other one: `declare global {}`, and the top of a script.
pub(crate) const GLOBAL_PATH: TypePath = 4;

/// The path of the exports that no other declaration of a module gives a name. They stand behind the name of
/// what the module exports, like static members.
pub(crate) const EXPORTS_PATH: TypePath = 8 | 1;

/// The name under which a module exports one value in place of names: `export = value`.
pub(crate) const WHOLE: &str = "export=";

/// A named declaration or a block around the current place.
#[derive(Clone, Copy)]
struct Container {
    path: TypePath,
    /// In a block that adds to something elsewhere: the term for what holds there what stands here. Nobody knows that of
    /// `declare global`.
    adds_to: Option<TermId>,
}

const UNSHARED: &str = "nobody has the names of a file that is still being read";

pub(crate) struct Builder<'s> {
    pub(super) source: &'s str,
    pub(super) path: &'s str,
    offsets: Utf16Offsets<'s>,
    pub facts: FileFacts,
    pub(super) names: HashedMap<Name, NameId>,
    pub(super) docs: Docs,
    /// The names in parts of the text that the rules have parsed by themselves: the body of a function between quotes.
    pub(super) inner: Vec<Tokens>,
    /// What another reader has found, for the rules that take it ([`Rules::takes_found`]).
    pub(super) given: Vec<Beside>,
    pub(super) bindings: Bindings,
    pub(crate) flow: Flow,
    path_counts: HashedMap<TypePath, u32>,
    /// The roles that a name does not have although the syntax allows them, by its start.
    pub(super) lacking: HashedMap<usize, Roles>,
    pub(super) scope: ScopeId,
    /// See [`Script::part`].
    pub(super) part: Option<ScopeId>,
    /// The names of variables that start their own value behind a `$`: `state` in `const state = $state(0)`.
    pub(super) made: HashedSet<Name>,
    /// Where the node starts that was read last.
    at: usize,
    containers: Vec<Container>,
}

impl<'s> Builder<'s> {
    pub(crate) fn new(language: Language, source: &'s str) -> Self {
        let offsets = Utf16Offsets::new(source);
        let lines = LineStarts::new(source, &offsets);
        let mut scopes = Arena::default();
        let scope = scopes.push(Scope {
            parent: None,
            span: Span { start: 0, end: lines.len() },
            kind: ScopeKind::Module,
            container: ROOT_PATH,
            unnamed: Unnamed::Function,
            is_discarded: false,
            body: 0,
            decl: None,
            opening: None,
        });
        let mut terms = Arena::default();
        terms.push(Term::Unknown);
        Self {
            source,
            path: "",
            offsets,
            facts: FileFacts {
                language,
                lines,
                names: Arc::default(),
                bases: Vec::new(),
                imports: Arena::default(),
                exports: Arena::default(),
                public_api: PublicApi::Implicit,
                errors: Vec::new(),
                package: None,
                build_tag: None,
                is_module: language.rules().sharing != Sharing::Scripts,
                is_opaque: false,
                passes_on: false,
                shares: false,
                is_untyped: false,
                note: None,
                details: Later::from(Details { scopes, terms, ..Details::default() }),
            },
            names: HashedMap::default(),
            docs: Docs::default(),
            bindings: Bindings::default(),
            flow: Flow::default(),
            path_counts: HashedMap::default(),
            lacking: HashedMap::default(),
            inner: Vec::new(),
            given: Vec::new(),
            scope,
            part: None,
            made: HashedSet::default(),
            at: 0,
            containers: Vec::new(),
        }
    }

    /// The term for "nothing is known", shared by all of them.
    pub(crate) const fn unknown() -> TermId {
        Id::new(0)
    }

    pub(crate) fn text(&self, node: Node) -> &'s str {
        &self.source[node.byte_range()]
    }

    pub(crate) fn span(&self, node: Node) -> Span {
        self.byte_span(&node.byte_range())
    }

    pub(super) fn byte_span(&self, range: &std::ops::Range<usize>) -> Span {
        Span { start: self.offsets.at(range.start), end: self.offsets.at(range.end) }
    }

    /// Takes note of the place in the text that the rules have come to.
    pub(crate) fn arrive(&mut self, node: Node) {
        self.at = node.start_byte();
    }

    pub(crate) fn name(&mut self, text: &str) -> NameId {
        self.name_as(text, text)
    }

    /// The number of a name that is known by more than its text says: `Box<T>` is another type than `Box`.
    pub(crate) fn name_as(&mut self, known: &str, text: &str) -> NameId {
        let name = Name::new(known);
        let key = if known == text { name } else { Name(hash_of((known, text))) };
        let names = Arc::get_mut(&mut self.facts.names).expect(UNSHARED);
        *self.names.entry(key).or_insert_with(|| names.push(name, text))
    }

    /// The number of a name, if the file has it.
    pub(crate) fn known(&self, text: &str) -> Option<NameId> {
        self.names.get(&Name::new(text)).copied()
    }

    pub(crate) fn scope(&self) -> ScopeId {
        self.scope
    }

    pub(crate) fn module_scope() -> ScopeId {
        Id::new(0)
    }

    /// The scope that a statement of the file stands in: that of the part with one of its own, or the module.
    pub(super) fn scope_of(&self, statement: Node) -> ScopeId {
        let is_inside = |part: &ScopeId| self.facts.scopes[*part].span.contains(self.span(statement));
        self.part.filter(is_inside).unwrap_or(Self::module_scope())
    }

    /// Whether no function, block or namespace holds what stands directly in a scope.
    pub(super) fn is_top(&self, scope: ScopeId) -> bool {
        scope == Self::module_scope() || self.part == Some(scope)
    }

    /// The scope that a hoisted name belongs to: the innermost function, namespace or module.
    pub(crate) fn function_scope(&self) -> ScopeId {
        let is_one = |kind| matches!(kind, ScopeKind::Function | ScopeKind::Namespace);
        let mut scopes = self.facts.scopes_from(self.scope);
        scopes.find(|(id, each)| is_one(each.kind) || self.is_top(*id)).map_or(Self::module_scope(), |(id, _)| id)
    }

    /// Where a bare name can be a member, a function opens some type until the rule says which, or that there is none.
    pub(crate) fn enter(&mut self, kind: ScopeKind, span: Span) -> ScopeId {
        let scope = self.open(kind, span);
        self.step_into(scope);
        scope
    }

    /// Makes a scope inside the current one, for rules that stay outside a little longer: the value of a parameter is worked
    /// out where the function stands.
    pub(crate) fn open(&mut self, kind: ScopeKind, span: Span) -> ScopeId {
        let (parent, container) = (Some(self.scope), self.container());
        let body = span.start;
        let is_open = kind == ScopeKind::Function && self.facts.rules().reaches(At::Bare, Reach::Member);
        let scope = Scope {
            parent,
            span,
            kind,
            container,
            unnamed: Unnamed::Function,
            is_discarded: false,
            decl: None,
            body,
            opening: is_open.then_some(Opening::Unsaid),
        };
        self.facts.scopes.push(scope)
    }

    /// Goes on in a scope around the current one or back in it, and says where the code stood.
    pub(super) fn stand_in(&mut self, scope: ScopeId) -> ScopeId {
        std::mem::replace(&mut self.scope, scope)
    }

    pub(crate) fn step_into(&mut self, scope: ScopeId) {
        self.scope = scope;
        if self.flow.is_on {
            self.flow.enter(self.facts.scopes[scope].kind);
        }
    }

    pub(crate) fn leave(&mut self) {
        if self.flow.is_on {
            self.flow.exit(self.scope);
        }
        self.scope = self.facts.scopes[self.scope].parent.unwrap_or(self.scope);
    }

    pub(crate) fn container(&self) -> TypePath {
        self.containers.last().map_or(ROOT_PATH, |around| around.path)
    }

    /// Everything declared from here on belongs to a path, as a value does to its variable.
    pub(crate) fn enter_value(&mut self, path: TypePath) {
        self.containers.push(Container { path, adds_to: None });
    }

    /// [`Self::enter_value`] for a scope that was just entered and is the body of what has the path. What stands in a
    /// declaration that adds to another one adds to what that one has.
    pub(crate) fn enter_container(&mut self, path: TypePath) {
        let adds_to = self.adds_like(path);
        self.enter_block(path, adds_to);
    }

    /// [`Self::enter_container`] for a block that adds to what `adds_to` stands for.
    pub(crate) fn enter_block(&mut self, path: TypePath, adds_to: Option<TermId>) {
        self.containers.push(Container { path, adds_to });
        let scope = &mut self.facts.scopes[self.scope];
        if matches!(scope.kind, ScopeKind::Type | ScopeKind::Head | ScopeKind::Namespace) {
            scope.container = path;
        }
        // Each part of an enum or a namespace sees the names of the others. A block for a module sees what that exports.
        if path != GLOBAL_PATH && has_parts(&self.facts, &self.facts.scopes[self.scope]) {
            let module = adds_to.filter(|of| is_own_file(path) && matches!(self.facts.terms[*of], Term::Loaded(_)));
            let whole = module.unwrap_or_else(|| self.term(Term::This { class: path, instance: false }));
            self.facts.scopes[self.scope].opening = Some(Opening::MembersOf(whole));
        }
    }

    /// What holds elsewhere what the last declaration holds here, if that one has the path and names something elsewhere.
    fn adds_like(&mut self, path: TypePath) -> Option<TermId> {
        let around = self.containers.last()?;
        let of = around.adds_to?;
        if around.path == path {
            return Some(of);
        }
        let is_last = self.facts.decls.as_slice().last().is_some_and(|decl| decl.path == path);
        let also = self.last_added().filter(|_| is_last)?;
        if of == Self::unknown() {
            return Some(of);
        }
        let name = self.term(Term::Name(also));
        Some(if path == of_name(path) { name } else { self.term(Term::Cast(name)) })
    }

    pub(crate) fn leave_container(&mut self) {
        self.containers.pop();
    }

    /// The path of a declaration, or a new one for a type without a name.
    pub(crate) fn path_or_unnamed(&mut self, decl: Option<DeclId>) -> TypePath {
        match decl {
            Some(decl) => self.facts.decls[decl].path,
            None => self.unnamed_path(),
        }
    }

    /// A path for a type without a name, which only its own file can mention.
    pub(crate) fn unnamed_path(&mut self) -> TypePath {
        let path = hash_of((self.container(), "unnamed"));
        own_file_path(self.numbered(path))
    }

    fn numbered(&mut self, path: TypePath) -> u64 {
        let count = self.path_counts.entry(path).or_default();
        *count += 1;
        numbered_path(path, *count)
    }

    /// Declares the name written at `node` in the current scope and records the token.
    pub(crate) fn declare(&mut self, node: Node, kind: DeclKind, flags: impl Into<Properties>) -> DeclId {
        self.declare_in(node, kind, flags, self.scope, self.container())
    }

    pub(crate) fn declare_in(
        &mut self,
        node: Node,
        kind: DeclKind,
        flags: impl Into<Properties>,
        scope: ScopeId,
        container: TypePath,
    ) -> DeclId {
        let name = self.spelled(node).1;
        self.declare_at(node, name, kind, flags, scope, container)
    }

    /// Declares `name` at a token, which can also spell something else.
    pub(crate) fn declare_at(
        &mut self,
        node: Node,
        name: NameId,
        kind: DeclKind,
        flags: impl Into<Properties>,
        scope: ScopeId,
        container: TypePath,
    ) -> DeclId {
        let mut flags = flags.into();
        let span = self.spelled_range(node);
        if self.source[node.byte_range()].starts_with('@') && !self.facts.text(name).starts_with('@') {
            flags |= Flags::MARKED;
        }
        let decl = self.declare_span(span, name, kind, flags, scope, container);
        self.facts.decls[decl].doc = self.docs.text(node.start_byte(), self.source);
        decl
    }

    /// [`Self::declare_at`] for a name that no node of the tree stands for.
    pub(crate) fn declare_span(
        &mut self,
        span: Span,
        name: NameId,
        kind: DeclKind,
        flags: impl Into<Properties>,
        scope: ScopeId,
        container: TypePath,
    ) -> DeclId {
        let mut flags = flags.into();
        if self.facts.scopes[scope].kind == ScopeKind::Namespace {
            // Whoever reaches the namespace can go on to the name.
            flags |= Flags::EXPORTED;
        }
        // The parts of a type share its parameters.
        let is_own = flags.has(Flags::TYPE_PARAMETER) && !flags.has(Flags::PART);
        if is_own || self.is_inside_code(scope) {
            // Only something that exports it from there can give it to others.
            if !flags.has(Flags::MEMBER) {
                flags.remove(Flags::EXPORTED);
            }
            flags |= Flags::LOCAL;
        }
        let path = kind.side(path_of(container, self.facts.name(name)));
        // Names inside code are counted apart, so that no body changes the identity of what others can name.
        let is_inner = flags.has(Flags::LOCAL) && !flags.has(Flags::MEMBER);
        let stable = self.numbered(if is_inner { hash_of((path, "inner")) } else { path });
        let meaning = kind.meaning(self.facts.rules());
        let decl = self.facts.decls.push(Decl {
            name,
            span,
            doc: None,
            kind,
            meaning,
            flags,
            scope,
            container,
            // Two local types may share a name in different blocks, so each keeps its own members.
            path: if flags.has(Flags::LOCAL) { kind.side(own_file_path(stable)) } else { path },
            stable,
            visible_from: 0,
            typing: Typing::Unknown,
            signature: None,
            narrows: None,
            implementation: None,
        });
        // Where all files share their names, another one can have a nearer declaration than this file has.
        let is_shared =
            self.facts.rules().sharing == Sharing::Program && !flags.has(Flags::LOCAL | Flags::TYPE_PARAMETER);
        if !flags.has(Flags::MEMBER) && kind != DeclKind::Label && !is_shared {
            self.bind(decl);
        }
        self.push_use(name, span, Place::Declaration(decl), Usage::Write);
        if let Some(&Container { path: around, adds_to: Some(of) }) = self.containers.last() {
            let is_inside = of_values(container) == of_values(around) && !flags.has(Flags::LOCAL);
            // Nothing adds to an alias of the platform.
            if is_inside && (of != Self::unknown() || !flags.has(Flags::ALIAS)) {
                self.add_to(decl, of);
            }
        }
        decl
    }

    /// Takes note of what the token of a declaration in a block names elsewhere.
    fn add_to(&mut self, id: DeclId, of: TermId) {
        let Decl { name, span, path, flags, meaning, .. } = self.facts.decls[id];
        let usage = if meaning.overlaps(Meaning::TYPE) { Usage::Type } else { Usage::Read };
        let also = self.push_use(name, span, Place::Also(of), usage);
        if of != Self::unknown() && !flags.has(Flags::MEMBER) {
            let term = self.term(Term::Name(also));
            self.base(of_values(path), BaseKind::Adds, term, Some(span));
        }
    }

    /// What the last declaration names elsewhere besides, if it stands in a block and was the last name to be read.
    pub(crate) fn last_added(&self) -> Option<UseId> {
        let last = Id::new(self.facts.uses.len().checked_sub(1)?);
        self.facts.declared_with(last).map(|_| last)
    }

    /// Makes a declaration visible to bare names of its scope, after the earlier ones of the same name.
    pub(crate) fn bind(&mut self, decl: DeclId) {
        self.bind_in(self.facts.decls[decl].scope, decl);
    }

    pub(crate) fn bind_in(&mut self, scope: ScopeId, decl: DeclId) {
        self.add_binding(scope, self.facts.decls[decl].name, Binder::Decl(decl));
    }

    fn add_binding(&mut self, scope: ScopeId, name: NameId, binder: Binder) {
        let key = (scope, self.facts.name(name));
        self.bindings.entry(key).or_insert_with(|| Chain::new(binder)).add(binder);
        if self.flow.is_on {
            self.follow(key, binder, None);
        }
    }

    /// Takes note of a later write of a variable, which a reader is shown for the uses behind it.
    pub(crate) fn write_again(&mut self, decl: DeclId, node: Node, flags: Properties) {
        let span = self.spelled_range(node);
        let again = Decl { doc: None, span, visible_from: span.start, flags, narrows: Some(decl), ..self.facts.decls[decl] };
        self.facts.decls.push(again);
    }

    /// Declares `decl` again in the current scope with a narrower type. It has no token of its own.
    pub(crate) fn narrow(&mut self, decl: DeclId, typing: Typing, visible_from: u32) {
        let of = &self.facts.decls[decl];
        let again = Decl { doc: None, scope: self.scope, visible_from, typing, narrows: Some(decl), ..*of };
        let id = self.facts.decls.push(again);
        self.bind(id);
    }

    /// The first declaration of `text` directly in the current scope.
    pub(crate) fn bound_here(&self, text: &str) -> Option<DeclId> {
        self.bindings.get(&(self.scope, Name::new(text)))?.decls().next()
    }

    /// A declaration, and those that its scope binds to the same name after it.
    pub(crate) fn bound_from(&self, decl: DeclId) -> Vec<DeclId> {
        let Decl { scope, name, .. } = &self.facts.decls[decl];
        let chain = self.bindings.get(&(*scope, self.facts.name(*name)));
        let later = chain.into_iter().flat_map(Chain::decls).skip_while(|each| *each != decl).skip(1);
        std::iter::once(decl).chain(later).collect()
    }

    /// The innermost scope around the current place that has declared the name so far.
    pub(crate) fn declaring_scope(&self, text: &str) -> Option<ScopeId> {
        let name = Name::new(text);
        self.facts.scopes_from(self.scope).map(|(scope, _)| scope).find(|scope| self.binds(*scope, name))
    }

    /// The first declaration that a name in `scope` means inside this file, and whether only code inside the module knows
    /// the name.
    pub(crate) fn meant(&self, scope: ScopeId, name: NameId) -> (Option<DeclId>, bool) {
        let name = self.facts.name(name);
        let mut scopes = self.facts.scopes_from(scope).map(|(scope, _)| scope);
        let Some(scope) = scopes.find(|scope| self.binds(*scope, name)) else { return (None, false) };
        let first = self.bindings.get(&(scope, name)).and_then(|chain| chain.decls().next());
        (first, scope != Self::module_scope())
    }

    pub(super) fn binds(&self, scope: ScopeId, name: Name) -> bool {
        self.bindings.contains_key(&(scope, name))
    }

    /// Whether what this scope declares stays inside a function or a block.
    fn is_inside_code(&self, scope: ScopeId) -> bool {
        let mut scopes = self.facts.scopes_from(scope);
        scopes.any(|(_, each)| matches!(each.kind, ScopeKind::Function | ScopeKind::Block))
    }

    /// What a name or another value keeps of one that it gets. Nothing written says what code puts into a list or a map later,
    /// so whatever is in there says something only as long as nothing holds it: `[new A()][0]`.
    pub(crate) fn kept(&mut self, value: TermId) -> TermId {
        let unknown = Self::unknown();
        let kept = match self.facts.terms[value] {
            _ if !self.facts.is_untyped => return value,
            Term::Sequence(_) => Term::Sequence(unknown),
            Term::Map(..) => Term::Map(unknown, unknown),
            Term::OneOf(list) => {
                let each = self.facts.list(list).to_vec();
                let each: Vec<_> = each.into_iter().map(|one| self.kept(one)).collect();
                Term::OneOf(self.list(&each))
            }
            _ => return value,
        };
        self.term(kept)
    }

    /// The range and the one spelling of the name at `node`, which can also be written as a string.
    pub(crate) fn spelled(&mut self, node: Node) -> (Span, NameId) {
        let range = (self.facts.rules().quoted)(node, self.source).unwrap_or(node.byte_range());
        let span = self.byte_span(&range);
        let name = self.facts.rules().spelled(canonical(&self.source[range]));
        (span, self.name(&name))
    }

    /// The range of the name at `node`, without the quotes of a string.
    fn spelled_range(&self, node: Node) -> Span {
        self.byte_span(&(self.facts.rules().quoted)(node, self.source).unwrap_or(node.byte_range()))
    }

    pub(crate) fn add_use(&mut self, node: Node, place: Place, usage: Usage) -> UseId {
        let (span, name) = self.spelled(node);
        self.push_use(name, span, place, usage)
    }

    /// [`Self::add_use`] for a name from [`Self::name_as`].
    pub(crate) fn add_use_as(&mut self, node: Node, name: NameId, place: Place, usage: Usage) -> UseId {
        self.push_use(name, self.spelled_range(node), place, usage)
    }

    /// Whether the text up to here declares something with this path.
    pub(super) fn has_declared(&self, path: TypePath) -> bool {
        [of_values(path), of_name(path)].iter().any(|side| self.path_counts.contains_key(side))
    }

    /// [`Self::add_use`] for a name that a form can leave out.
    pub(crate) fn add_name(&mut self, node: Option<Node>, place: Place, usage: Usage) {
        if let Some(node) = node {
            self.add_use(node, place, usage);
        }
    }

    /// Says that the name at `node` has none of the roles here, although the syntax allows them: a string that is only a
    /// value, or a key where no type is expected.
    pub(crate) fn lacks(&mut self, node: Node, roles: Roles) {
        let range = (self.facts.rules().quoted)(node, self.source).unwrap_or(node.byte_range());
        self.lacking.insert(range.start, roles);
    }

    pub(super) fn push_use(&mut self, name: NameId, span: Span, place: Place, usage: Usage) -> UseId {
        let (scope, lexical, opened) = (self.scope, Lexical::Free, None);
        if self.flow.is_on && matches!(place, Place::Bare | Place::KeyOrName(_)) {
            self.flow.read(span.start, self.facts.name(name), scope, &self.facts);
        }
        self.facts.uses.push(Use {
            name, span, scope, place, usage, lexical, opened, is_spaced: false, tentative: false,
        })
    }

    /// Records the use and gives the term that stands for whatever it resolves to.
    pub(crate) fn name_term(&mut self, node: Node, place: Place, usage: Usage) -> TermId {
        let id = self.add_use(node, place, usage);
        self.term(Term::Name(id))
    }

    pub(crate) fn term(&mut self, term: Term) -> TermId {
        self.facts.terms.push(term)
    }

    pub(crate) fn list(&mut self, items: &[TermId]) -> List {
        let start = self.facts.lists.len() as u32;
        self.facts.lists.extend_from_slice(items);
        List { start, len: items.len() as u32 }
    }

    /// [`Self::list`] for items that can say more than their term.
    pub(crate) fn tagged(&mut self, items: &[(TermId, Tag)]) -> List {
        let list = self.list(&items.iter().map(|(term, _)| *term).collect::<Vec<_>>());
        let said = (list.start..).zip(items).filter(|(_, (_, tag))| *tag != Tag::default());
        self.facts.tags.extend(said.map(|(item, (_, tag))| (item, *tag)));
        list
    }

    /// Records how a type gets members from the type that is the term.
    pub(crate) fn base(&mut self, of: TypePath, kind: BaseKind, term: TermId, at: Option<Span>) {
        let place = at.map_or(self.offsets.at(self.at), |at| at.start);
        self.facts.bases.push(Base { of, kind, term, at, scope: self.scope, place });
    }

    /// Changes what the name under `term` is used for, once the syntax around it is known.
    pub(crate) fn set_usage(&mut self, term: TermId, usage: Usage) {
        if let Term::Name(id) = self.facts.terms[term] {
            self.facts.uses[id].usage = usage;
        }
    }

    pub(crate) fn import(&mut self, mut import: Import) -> ImportId {
        import.place = self.offsets.at(self.at);
        let Import { scope, local, .. } = import;
        let id = self.facts.imports.push(import);
        if let Some(name) = local {
            self.add_binding(scope, name, Binder::Import(id));
        }
        id
    }

    pub(crate) fn finish(mut self) -> FileFacts {
        if self.flow.is_on {
            self.flow.finish(&mut self.facts, &self.bindings);
        }
        lexical::link(&mut self.facts, self.bindings, self.flow.is_on.then_some(&self.flow));
        self.flow.refine_reads(&mut self.facts);
        own_parameters(&mut self.facts);
        // A set names its declarations as other files do, and so does a call the parameters.
        let in_sets = self.facts.among.iter().flat_map(|(_, among)| among.each.iter().copied());
        let in_calls = self.facts.tags.iter().filter_map(|(_, tag)| tag.parameter).map(Binder::Decl);
        // A scope between a captured local and a use can hide it. Even without
        // a second lexical binding, the open candidate set uses its stable ID.
        // The same goes for a name that only counts if no other file has one, and for one that is only likely meant.
        let is_open = |each: &Use| match each.place {
            Place::Key(_) | Place::KeyOrName(_) => true,
            Place::Bare => each.opened.is_some() || each.usage == Usage::Perhaps,
            _ => each.opened.is_some(),
        };
        let captures = self.facts.uses.iter().filter_map(|(_, each)| match each.lexical {
            Lexical::Local(id) if is_open(each) => Some(Binder::Decl(id)),
            _ => None,
        });
        let named: HashSet<_> = in_sets.chain(in_calls).chain(captures).collect();
        let in_tables = |id: DeclId, decl: &Decl| {
            let variable = matches!(decl.kind, DeclKind::Variable | DeclKind::Label);
            // The text around a script can name what a part of it declares.
            !(variable && is_inner(decl)) || self.part == Some(decl.scope) || named.contains(&Binder::Decl(id))
        };
        let nameable = self.facts.decls.iter().filter(|(id, decl)| in_tables(*id, decl) && decl.narrows.is_none());
        self.facts.by_stable = nameable.map(|(id, decl)| (decl.stable, id)).collect();
        self.facts.by_stable.sort_unstable_by_key(|(stable, _)| *stable);
        find_implementations(&mut self.facts);
        self.facts.passes_on = passes_on(&self.facts);
        Arc::get_mut(&mut self.facts.names).expect(UNSHARED).shrink();
        self.facts.scopes.shrink();
        self.facts.decls.shrink();
        self.facts.uses.shrink();
        self.facts.terms.shrink();
        self.facts.lists.shrink_to_fit();
        self.facts.tags.shrink_to_fit();
        self.facts.signatures.shrink();
        self.facts
    }
}

/// Gives each parameter that a call can name an identity that hangs on its function alone. Other code of the file can declare
/// the same name before it.
fn own_parameters(facts: &mut FileFacts) {
    let (names, Details { decls, tags, signatures, .. }) = (&facts.names, &mut *facts.details);
    for function in decls.ids() {
        let Decl { signature: Some(signature), stable, .. } = decls[function] else { continue };
        let own = tags_in(tags, signatures[signature].params).iter().filter_map(|(_, tag)| tag.parameter);
        // A call of a class can name a member by its label, which keeps its own.
        for parameter in own.filter(|own| decls[*own].flags.has(Flags::PARAMETER)).collect::<Vec<_>>() {
            decls[parameter].stable = hash_of((stable, names.name(decls[parameter].name)));
        }
    }
}

/// Whether others can take something from the file that comes from elsewhere.
fn passes_on(facts: &FileFacts) -> bool {
    let imported =
        LazyCell::new(|| facts.imports.iter().filter_map(|(_, import)| import.local).collect::<HashSet<_>>());
    let mut exports = facts.exports.iter().map(|(_, export)| &export.target);
    facts.bases.iter().any(|base| base.of == EXPORTS_PATH)
        || exports.any(|target| match target {
            ExportTarget::Star { .. } | ExportTarget::From { .. } => true,
            ExportTarget::Local(name) => imported.contains(name),
            _ => false,
        })
}

/// Leads every overload that other files can name to the implementation it belongs to, once, because a generated file
/// can have thousands of them under one name.
fn find_implementations(facts: &mut FileFacts) {
    let is_shared = |decl: &Decl| decl.narrows.is_none() && !is_inner(decl);
    let key = |decl: &Decl| (path_of(decl.container, facts.name(decl.name)), decl.kind);
    let shared = || facts.decls.iter().filter(|(_, decl)| is_shared(decl));
    let overloads: Vec<_> = shared().filter(|(_, decl)| is_overload(decl)).collect();
    let mut found: HashMap<_, Option<DeclId>> = overloads.iter().map(|(_, decl)| (key(decl), None)).collect();
    if found.is_empty() {
        return;
    }
    for (id, decl) in shared().filter(|(_, decl)| !is_overload(decl)) {
        if let Some(implementation) = found.get_mut(&key(decl)) {
            implementation.get_or_insert(id);
        }
    }
    let known: Vec<_> = overloads.iter().map(|(id, decl)| (*id, found[&key(decl)])).collect();
    for (id, implementation) in known {
        facts.decls[id].implementation = implementation;
    }
}

/// The first named child that carries meaning, such as the content of brackets.
pub(crate) fn first_part(node: Node) -> Option<Node> {
    parts(node).next()
}

/// The named children that carry meaning. Most nodes have few, so asking for each costs less than a cursor and a list.
pub(crate) fn parts<'t>(node: Node<'t>) -> impl Iterator<Item = Node<'t>> {
    (0..node.named_child_count() as u32).filter_map(move |at| node.named_child(at)).filter(|child| !child.is_extra())
}

/// The children behind one field that may repeat.
pub(crate) fn parts_of<'t>(node: Node<'t>, field: &str) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.children_by_field_name(field, &mut cursor).filter(|child| child.is_named()).collect()
}
