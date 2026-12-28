//! C# syntax to facts: files, namespaces and what `using` brings. The sibling modules read everything else.
//!
//! All files of a project share one table of names. So a file binds nothing itself but locals, parameters and aliases, and
//! every scope with names that other files can add to says what stands open in it ([`Opening::MembersOf`]): a type, or the
//! block of a namespace. Such a block has the names of its namespace first and then what each `using` in it brings, which
//! are its bases.

mod comments;
mod declarations;
mod expressions;
mod patterns;
mod statements;
mod types;

use tree_sitter::Node;

use super::builder::{first_part, parts, Builder, ROOT_PATH};
use super::lowering::Lowering;
use super::*;

/// Forms that only stand around others, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 49] = [
    "accessor_list",
    "argument_list",
    "array_rank_specifier",
    "attribute_list",
    "bracketed_argument_list",
    "calling_convention",
    "catch_filter_clause",
    "checked_statement",
    "compilation_unit",
    "constructor_constraint",
    "constructor_initializer",
    "declaration_list",
    "element_binding_expression",
    "enum_member_declaration_list",
    "expression_statement",
    "finally_clause",
    "function_pointer_parameter",
    "global_attribute",
    "global_statement",
    "group_clause",
    "interpolated_string_expression",
    "interpolation",
    "interpolation_alignment_clause",
    "local_declaration_statement",
    "makeref_expression",
    "order_by_clause",
    "positional_pattern_clause",
    "preproc_else",
    "preproc_elif",
    "preproc_if",
    "preproc_if_in_attribute_list",
    "property_pattern_clause",
    "range_expression",
    "reftype_expression",
    "relational_pattern",
    "return_statement",
    "select_clause",
    "string_literal",
    "switch_statement",
    "throw_expression",
    "throw_statement",
    "try_statement",
    "tuple_type",
    "type_parameter_constraint",
    "unary_expression",
    "unsafe_statement",
    "when_clause",
    "where_clause",
    "yield_statement",
];

/// Tokens with a kind of their own that spell no name. A form without parts is a token as well.
pub(crate) const NOT_NAMES: [&str; 48] = [
    "accessor_declaration",
    "argument",
    "attribute_target_specifier",
    "boolean_literal",
    "break_statement",
    "calling_convention",
    "character_literal",
    "character_literal_content",
    "comment",
    "constructor_constraint",
    "continue_statement",
    "default_expression",
    "discard",
    "empty_statement",
    "escape_sequence",
    "goto_statement",
    "implicit_type",
    "integer_literal",
    "interpolated_string_expression",
    "interpolation_brace",
    "interpolation_format_clause",
    "interpolation_quote",
    "interpolation_start",
    "modifier",
    "null_literal",
    "predefined_type",
    "preproc_arg",
    "preproc_endregion",
    "preproc_line",
    "preproc_nullable",
    "preproc_pragma",
    "preproc_region",
    "raw_string_content",
    "raw_string_end",
    "raw_string_literal",
    "raw_string_start",
    "real_literal",
    "return_statement",
    "shebang_directive",
    "string_content",
    "string_literal",
    "string_literal_content",
    "string_literal_encoding",
    "throw_statement",
    "type_parameter_constraint",
    "type_parameter_constraints_clause",
    "verbatim_string_literal",
    "yield_statement",
];

/// The namespace around all others, which is the one of a file without any.
pub(crate) const TOP: TypePath = ROOT_PATH | 1;

/// What the constructors of a type are known by. No code writes the name of a type and means one of them without `new`.
pub(crate) const CONSTRUCTOR: &str = ".ctor";

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let (owner, primary, record, program, room) = Default::default();
    let (input, is_type, is_whole) = (Builder::unknown(), false, false);
    let mut csharp = CSharp { b: builder, owner, primary, record, program, room, input, is_type, is_whole };
    let span = csharp.b.span(root);
    let top = csharp.enter_space(TOP, Span { start: 0, end: span.end.max(csharp.b.facts.lines.len()) });
    csharp.space(named(root), TOP, top);
    csharp.leave_space();
}

/// Nothing outside the syntax says where the names of a text belong.
pub(crate) fn skim(_: &str, _: &mut Builder) {}

/// Whether a symbol of `#if` holds in a build for the newest framework, without anything that a project defines itself.
pub(crate) fn has_symbol(symbol: &str) -> bool {
    let Some(rest) = symbol.strip_prefix("NET") else { return false };
    let version = rest.strip_prefix("COREAPP").unwrap_or(rest).trim_end_matches("_OR_GREATER");
    // `NET48` and `NETSTANDARD2_0` are older frameworks.
    version.is_empty()
        || version
            .split_once('_')
            .is_some_and(|(major, minor)| [major, minor].iter().all(|each| each.parse::<u32>().is_ok()))
}

/// The one spelling of a name, which stands behind an `@` where it is a word of the language.
pub(crate) fn normal(name: std::borrow::Cow<'_, str>) -> std::borrow::Cow<'_, str> {
    match name.strip_prefix('@') {
        Some(rest) => rest.to_string().into(),
        None => name,
    }
}

struct CSharp<'b, 's> {
    b: &'b mut Builder<'s>,
    /// The type around the current place.
    owner: Option<TypePath>,
    /// The parameters behind the name of that type.
    primary: Vec<DeclId>,
    /// The body and the path of the record whose parameters are being read.
    record: Option<(ScopeId, TypePath)>,
    /// The scope of the statements at the top of the file.
    program: Option<ScopeId>,
    /// The scope for the variables of the next statement, where that is not the one around it: the sections of a `switch`
    /// share theirs.
    room: Option<ScopeId>,
    /// What the pattern that is being read is held against.
    input: TermId,
    /// Whether the next node stands where only a type can.
    is_type: bool,
    /// Whether a name is looked for in the whole project from the top and nowhere else, as in a `using` before everything.
    is_whole: bool,
}

/// The named children, comments included.
fn named(node: Node) -> Vec<Node> {
    (0..node.named_child_count() as u32).filter_map(|at| node.named_child(at)).collect()
}

/// The named children that carry meaning, each with the field that it fills.
fn fields<'t>(node: Node<'t>) -> Vec<(&'t str, Node<'t>)> {
    let own = |at: u32| Some((node.field_name_for_child(at).unwrap_or_default(), node.child(at)?));
    (0..node.child_count() as u32).filter_map(own).filter(|(_, each)| each.is_named() && !each.is_extra()).collect()
}

/// Whether one of the tokens directly in the node is this word.
fn has_word(node: Node, word: &str) -> bool {
    (0..node.child_count() as u32).filter_map(|at| node.child(at)).any(|each| each.kind() == word)
}

impl<'s> CSharp<'_, 's> {
    /// Runs `work` in another scope.
    fn within<T>(&mut self, scope: ScopeId, work: impl FnOnce(&mut Self) -> T) -> T {
        let before = std::mem::replace(&mut self.b.scope, scope);
        let result = work(self);
        self.b.scope = before;
        result
    }

    /// Reads nodes whose terms nobody needs.
    fn all<'t>(&mut self, nodes: impl IntoIterator<Item = Node<'t>>) {
        for node in nodes {
            self.node(node);
        }
    }

    /// Runs `work` in a new block, as if nothing in it were visible outside.
    fn in_block(&mut self, node: Node, work: impl FnOnce(&mut Self)) {
        let scope = self.b.open(ScopeKind::Block, self.b.span(node));
        self.within(scope, work);
    }

    /// Makes the scope of a function. A bare name in it is what it is around the function.
    fn function(&mut self, node: Node) -> ScopeId {
        let scope = self.b.open(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        scope
    }

    fn typing(&mut self, decl: DeclId, typing: Typing) {
        self.b.facts.decls[decl].typing = typing;
    }

    /// Says that the names in a node are no references.
    fn describe(&mut self, node: Node) {
        if node.kind() == "identifier" {
            self.b.add_use(node, Place::Excluded(Exclusion::Description), Usage::Read);
        }
        parts(node).for_each(|part| self.describe(part));
    }

    /// Enters the scope of a namespace, whose names stand open in it.
    fn enter_space(&mut self, path: TypePath, span: Span) -> ScopeId {
        let scope = self.b.enter(ScopeKind::Namespace, span);
        self.b.enter_value(path);
        let own = self.b.term(Term::Space(path));
        let scope_facts = &mut self.b.facts.scopes[scope];
        (scope_facts.container, scope_facts.opening) = (path, Some(Opening::MembersOf(own)));
        scope
    }

    fn leave_space(&mut self) {
        self.b.leave_container();
        self.b.leave();
    }

    /// Reads what stands directly in a file or in a namespace, of which `scope` is the block.
    fn space(&mut self, items: Vec<Node>, path: TypePath, scope: ScopeId) {
        let is_using = |item: &&Node| matches!(item.kind(), "using_directive" | "extern_alias_directive");
        let last = items.iter().filter(is_using).next_back().map(|item| self.b.span(*item).end);
        // A file also has what a `global using` anywhere brings.
        let block = (path == TOP || last.is_some()).then(|| {
            let (block, own) = (self.b.unnamed_path(), self.b.term(Term::Space(path)));
            self.b.base(block, BaseKind::Embeds, own, None);
            let brought = self.b.term(Term::Space(block));
            self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(brought));
            block
        });
        // A `using` does not see the others beside it.
        let names = last.filter(|_| path != TOP).map(|end| {
            let span = Span { start: self.b.facts.scopes[scope].span.start, end };
            let names = self.b.open(ScopeKind::Namespace, span);
            let (parent, own) = (self.b.facts.scopes[scope].parent, self.b.term(Term::Space(path)));
            let facts = &mut self.b.facts.scopes[names];
            (facts.parent, facts.container, facts.opening) = (parent, path, Some(Opening::MembersOf(own)));
            names
        });
        let mut docs = Vec::new();
        let mut items = items.into_iter();
        while let Some(item) = items.next() {
            self.b.arrive(item);
            match item.kind() {
                "comment" => {
                    docs.push(item);
                    continue;
                }
                "using_directive" => self.using(item, block.unwrap_or(path), names.unwrap_or(scope)),
                "extern_alias_directive" => {
                    if let Some(name) = item.child_by_field_name("name") {
                        let outside = self.b.term(Term::Literal(Literal::Other));
                        self.alias(name, false, outside);
                    }
                }
                "namespace_declaration" => {
                    let body = item.child_by_field_name("body");
                    let span = self.b.span(body.unwrap_or(item));
                    self.namespace(item, span, body.map(named).unwrap_or_default());
                }
                "file_scoped_namespace_declaration" => {
                    let span = Span { start: self.b.span(item).start, end: self.b.facts.lines.len() };
                    self.namespace(item, span, items.by_ref().collect());
                }
                "global_statement" => {
                    let program = *self.program.get_or_insert_with(|| {
                        let span = Span { end: self.b.facts.lines.len(), ..self.b.span(item) };
                        let program = self.b.open(ScopeKind::Function, span);
                        self.b.facts.scopes[program].opening = None;
                        program
                    });
                    self.within(program, |csharp| csharp.children(item));
                }
                _ => self.member(item, &std::mem::take(&mut docs)),
            }
            docs.clear();
        }
    }

    fn namespace(&mut self, node: Node, span: Span, items: Vec<Node>) {
        let mut names = Vec::new();
        let mut rest = node.child_by_field_name("name");
        while let Some(name) = rest {
            rest = name.child_by_field_name("qualifier");
            names.push(name.child_by_field_name("name").unwrap_or(name));
        }
        let mut innermost = None;
        for name in names.iter().rev() {
            let decl = self.b.declare(*name, DeclKind::Namespace, Flags::PART);
            let path = self.b.facts.decls[decl].path;
            // The next name in `A.B` already stands in `A`.
            innermost = Some((path, self.enter_space(path, Span { start: self.b.span(*name).end, ..span })));
        }
        if let Some((path, scope)) = innermost {
            self.space(items, path, scope);
        }
        names.iter().for_each(|_| self.leave_space());
    }

    /// Reads a `using`, which makes names known in a block or gives something another name there. The names in it are
    /// looked for in a scope without what stands beside it.
    fn using(&mut self, node: Node, block: TypePath, names: ScopeId) {
        let Some(target) = parts(node).last() else { return };
        let is_global = has_word(node, "global");
        // Before every namespace, only a whole path leads anywhere.
        let is_whole = std::mem::replace(&mut self.is_whole, self.b.container() == TOP);
        let alias = node.child_by_field_name("name").filter(|name| *name != target);
        let alias = alias.map(|name| self.alias(name, is_global, Builder::unknown()));
        let term = self.within(names, |csharp| match target.kind() {
            // It can be a namespace or a type.
            "identifier" | "qualified_name" | "alias_qualified_name" => csharp.path(target, Usage::Qualifier),
            _ => csharp.ty(target),
        });
        self.is_whole = is_whole;
        if let Some(alias) = alias {
            return self.typing(alias, Typing::Written(term));
        }
        let kind = if has_word(node, "static") { BaseKind::Extends } else { BaseKind::Embeds };
        let at = self.b.span(target);
        self.b.base(if is_global { TOP } else { block }, kind, term, Some(at));
    }

    /// Declares another name for a type or a namespace, which only its own file knows unless it is `global`.
    fn alias(&mut self, name: Node, is_global: bool, of: TermId) -> DeclId {
        let hidden = if is_global { Flags::default() } else { Flags::REPLACED };
        let alias = self.b.declare(name, DeclKind::Type, Flags::ALIAS | hidden);
        self.b.facts.decls[alias].meaning = Meaning::ANY;
        if !is_global {
            self.b.bind(alias);
        }
        self.typing(alias, Typing::Written(of));
        alias
    }
}

impl<'s> Lowering<'s> for CSharp<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn type_argument(&mut self, node: Node) -> TermId {
        self.ty(node)
    }

    fn read(&mut self, node: Node) -> TermId {
        if std::mem::take(&mut self.is_type) {
            return self.written(node);
        }
        match node.kind() {
            kind if TRANSPARENT.contains(&kind) => self.children(node),
            "preproc_define" | "preproc_line" | "preproc_pragma" | "preproc_undef" => self.describe(node),
            // A file or a namespace reads these itself, unless the parser lost its way.
            "using_directive" => self.using(node, TOP, self.b.scope()),
            _ if self.is_declaration(node) => self.member(node, &[]),
            _ if self.statement(node) || self.pattern(node) => {}
            _ => return self.expression(node),
        }
        Builder::unknown()
    }
}
