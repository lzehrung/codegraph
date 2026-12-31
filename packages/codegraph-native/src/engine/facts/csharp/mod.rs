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

pub(crate) use comments::names_in_comment;
use tree_sitter::Node;

use super::builder::{first_part, parts, Builder, ROOT_PATH};
use super::lowering::Lowering;
use super::*;
use crate::engine::name::HashedMap;

/// Forms that only stand around others, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 36] = [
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
    "declaration_list",
    "enum_member_declaration_list",
    "expression_statement",
    "finally_clause",
    "function_pointer_parameter",
    "global_attribute",
    "global_statement",
    "group_clause",
    "interpolation",
    "interpolation_alignment_clause",
    "local_declaration_statement",
    "order_by_clause",
    "positional_pattern_clause",
    "property_pattern_clause",
    "relational_pattern",
    "select_clause",
    "switch_statement",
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
/// The same for the destructor.
pub(crate) const DESTRUCTOR: &str = "~";
/// What `implicit operator` is known by, wherever it stands: some value of the project can then stand for one of another type.
pub(crate) const CONVERSION: &str = "implicit";
/// The same for `box[0]`.
pub(crate) const INDEXER: &str = "this[]";

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let (owner, primary, record, program, declaring_scope, receiver, words) = Default::default();
    let (before, split, lost_from, tested) = Default::default();
    let [input, base, wanted, result] = [Builder::unknown(); 4];
    let [is_interface, is_type, is_from_top] = [false; 3];
    let aliases = Vec::new();
    let mut csharp = CSharp {
        b: builder,
        owner,
        is_interface,
        primary,
        record,
        program,
        declaring_scope,
        receiver,
        input,
        base,
        wanted,
        result,
        words,
        before,
        split,
        lost_from,
        tested,
        aliases,
        is_type,
        is_from_top,
    };
    // The grammar does not know `extension<T>(T it) { .. }` and ends the class behind it. No type can have this name.
    let mut typed = csharp.b.source.match_indices("extension<").map(|(at, _)| at);
    let word = |at: usize| root.descendant_for_byte_range(at, at + "extension".len());
    if let Some(word) = typed.find_map(|at| word(at).filter(|word| csharp.b.text(*word) == "extension")) {
        csharp.lose_from(word);
    }
    let span = csharp.b.span(root);
    let top = csharp.enter_space(TOP, Span { start: 0, end: span.end.max(csharp.b.facts.lines.len()) });
    csharp.space(named(root), TOP, top);
    csharp.leave_space();
    if let Some(start) = csharp.lost_from {
        let facts = &mut csharp.b.facts;
        let behind = facts.decls.iter().filter(|(_, decl)| decl.span.start > start && !is_inner(decl));
        let names: Vec<_> = behind.map(|(_, decl)| decl.name).collect();
        facts.given.extend(names);
    }
}

/// Nothing outside the syntax says where the names of a text belong.
pub(crate) fn skim(_: &str, _: &mut Builder) {}

/// The names of the members that stand in the body of a type.
fn written_members<'t, 's>(ty: Node<'t>, source: &'s str) -> impl Iterator<Item = &'s str> + use<'t, 's> {
    let members = ty.child_by_field_name("body").into_iter().flat_map(parts);
    let each = members.flat_map(|member| {
        let fields = parts(member).filter(|part| part.kind() == "variable_declaration").flat_map(parts);
        std::iter::once(member).chain(fields.filter(|field| field.kind() == "variable_declarator"))
    });
    each.filter_map(|member| member.child_by_field_name("name")).map(|name| &source[name.byte_range()])
}

/// What a name has to be accounted for as. The parameter of a record is a property too, unless the record writes that one
/// itself. `new { box.Name }` and `(box.Name, 1)` declare what they read.
pub(crate) fn roles<'t>(node: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>, source: &str) -> Option<Roles> {
    let mut of = around.next()?;
    if of.kind() == "parameter" && of.child_by_field_name("name") == Some(node) {
        let is_written = |of| written_members(of, source).any(|name| name == &source[node.byte_range()]);
        let record = around.nth(1).filter(|of| of.kind() == "record_declaration" && !is_written(*of));
        return Some(record.map_or(Roles::ANY, |_| Roles::VALUE | Roles::DECLARES));
    }
    let (mut value, mut own) = (node, Roles::VALUE);
    let is_path = |of: Node, value| {
        let kinds = ["conditional_access_expression", "member_access_expression", "member_binding_expression"];
        kinds.contains(&of.kind()) && parts(of).last() == Some(value)
    };
    while is_path(of, value) {
        (value, own, of) = (of, Roles::KEY, around.next()?);
    }
    let is_set = |other: Option<Node>| other.is_some_and(|other| other.kind() == "=");
    let is_part = match of.kind() {
        "anonymous_object_creation_expression" => !is_set(value.prev_sibling()) && !is_set(value.next_sibling()),
        "argument" if source[node.byte_range()] != *"_" => {
            let is_named = of.child_by_field_name("name").is_some();
            !is_named && around.next().is_some_and(|of| of.kind() == "tuple_expression")
        }
        _ => false,
    };
    Some(if is_part { own | Roles::DECLARES } else { Roles::ANY })
}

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

/// Words that can stand in front of a name and are not its type.
const NO_TYPES: &str = "and as await by case class delegate do else enum equals extern goto in interface internal is namespace new \
    not on operator or out private protected public record ref return select static struct throw unsafe using when where yield";

/// Words that start a statement which declares nothing.
const STATEMENTS: [&str; 18] = [
    "await", "case", "catch", "do", "else", "fixed", "for", "foreach", "goto", "if", "lock", "return", "switch",
    "throw", "using", "when", "while", "yield",
];

/// Whether a part that only another build reads declares a name that a call can run there: a method, or a value of a type that
/// can be one of functions. `before` is its statement up to the name, and `after` the rest of the line.
pub(crate) fn declares_callable(before: &str, after: &str) -> bool {
    let (before, after) = (before.trim_end(), after.trim_start());
    let is_sign = |each: char| !each.is_alphanumeric() && each != '_';
    let word = before.rsplit(is_sign).next().unwrap_or_default();
    let is_type = if word.is_empty() {
        // `List<int> Fill(`, `(int, int) Fill(` and `string? Fill(`, but not `size > Fill(` or `is ? Fill(`.
        before.strip_suffix(['>', ']', ')', '?', '*']).is_some_and(|rest| !rest.ends_with(char::is_whitespace))
    } else {
        !NO_TYPES.split(' ').any(|each| each == word)
    };
    let is_basic = || before.ends_with(']') || word != "dynamic" && comments::KEYWORDS.contains(&word);
    let is_like = is_type && (after.starts_with(['(', '<']) || after.starts_with([';', '=', '{', ',']) && !is_basic());
    is_like && before.split(is_sign).find(|word| !word.is_empty()).is_none_or(|first| !STATEMENTS.contains(&first))
}

/// The one spelling of a name, which stands behind an `@` where it is a word of the language. The compiler passes over
/// characters that only say how others are written.
pub(crate) fn normal(name: std::borrow::Cow<'_, str>) -> std::borrow::Cow<'_, str> {
    const UNSEEN: [char; 5] = ['\u{ad}', '\u{200c}', '\u{200d}', '\u{200e}', '\u{200f}'];
    let has_unseen = !name.is_ascii() && name.contains(UNSEEN);
    match name.strip_prefix('@') {
        _ if has_unseen => name.trim_start_matches('@').replace(UNSEEN, "").into(),
        Some(rest) => rest.to_string().into(),
        None => name,
    }
}

struct CSharp<'b, 's> {
    b: &'b mut Builder<'s>,
    /// The type around the current place.
    owner: Option<TypePath>,
    /// Whether its members are visible unless they say otherwise.
    is_interface: bool,
    /// The parameters behind the name of that type.
    primary: Vec<DeclId>,
    /// The body and the path of the record whose parameters are being read, and the properties that it writes itself.
    record: Option<(ScopeId, TypePath, Vec<&'s str>)>,
    /// The scope of the statements at the top of the file.
    program: Option<ScopeId>,
    /// The scope for the variables of the next statement, where that is not the one around it: the sections of a `switch`
    /// share theirs.
    declaring_scope: Option<ScopeId>,
    /// The value that the next function takes from before the dot, because it stands in a block for such values.
    receiver: Option<(TermId, Tag)>,
    /// What the pattern that is being read is held against.
    input: TermId,
    /// What the type around the current place extends.
    base: TermId,
    /// The type, or a value of it, that the place of the next node asks for: `Box box = new();`
    wanted: TermId,
    /// The same for what the function around the current place gives back.
    result: TermId,
    /// The terms for words of the language, by name and by whether they stand for a value of the type.
    words: HashedMap<(Name, bool), TermId>,
    /// What stands in front of the value before the next `?.`: an operator and the value on its other side.
    before: Vec<(String, TermId)>,
    /// Where the arguments of a call start that the grammar takes for a value of their own, and the call.
    split: Option<(usize, TermId)>,
    /// Where the first block of `extension(Box box) { }` starts that the grammar cannot read, because it holds more than
    /// functions or has type parameters. It can end the types and namespaces around one too early, so nobody knows where
    /// anything behind it stands.
    lost_from: Option<u32>,
    /// Where the pattern starts that is being read. A name there without a dot is a type or a constant, which `TypeOf` says.
    tested: Option<usize>,
    /// What the `using` directives read so far call by another name.
    aliases: Vec<DeclId>,
    /// Whether the next node stands where only a type can.
    is_type: bool,
    /// Whether a name is looked for in the whole project from the top and nowhere else, as in a `using` before everything.
    is_from_top: bool,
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

    /// The type that is a word of the language.
    fn built_in(&mut self, word: &str) -> TermId {
        let known = (Name::new(word), false);
        if let Some(term) = self.words.get(&known) {
            return *term;
        }
        let name = self.b.name(word);
        let term = self.b.term(Term::BuiltIn(name));
        self.words.insert(known, term);
        term
    }

    /// A value of such a type.
    fn value_of(&mut self, word: &str) -> TermId {
        let known = (Name::new(word), true);
        if let Some(term) = self.words.get(&known) {
            return *term;
        }
        let ty = self.built_in(word);
        let term = self.b.term(Term::Cast(ty));
        self.words.insert(known, term);
        term
    }

    /// A type of the platform for types of the project: `Task<Box>`.
    fn holding(&mut self, word: &str, types: &[TermId]) -> TermId {
        if types.contains(&Builder::unknown()) {
            return Builder::unknown();
        }
        let (base, args) = (self.built_in(word), self.b.list(types));
        self.b.term(Term::Applied { base, args })
    }

    /// Reads a node where something of this type is wanted.
    fn wanting(&mut self, wanted: TermId, node: Node) -> TermId {
        self.wanted = wanted;
        let term = self.node(node);
        self.wanted = Builder::unknown();
        term
    }

    /// What a collection holds, of which the term is the type or a value.
    fn part_of_all(&mut self, all: TermId, part: Part) -> TermId {
        if all == Builder::unknown() {
            return all;
        }
        let of = self.b.term(Term::Cast(all));
        self.b.term(Term::Element { of, part })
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
        let is_using = |item: &&Node| item.kind() == "using_directive";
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
            let decl = self.b.declare(*name, DeclKind::Namespace, Flags::PART | Flags::UNLISTED);
            let path = self.b.facts.decls[decl].path;
            // The next name in `A.B` already stands in `A`.
            let scope = self.enter_space(path, Span { start: self.b.span(*name).end, ..span });
            self.b.facts.scopes[scope].decl = Some(decl);
            innermost = Some((path, scope));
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
        let was_from_top = std::mem::replace(&mut self.is_from_top, self.b.container() == TOP);
        let alias = node.child_by_field_name("name").filter(|name| *name != target);
        let alias = alias.map(|name| self.alias(name, is_global, Builder::unknown()));
        let term = self.within(names, |csharp| match target.kind() {
            // It can be a namespace or a type.
            "identifier" | "qualified_name" | "alias_qualified_name" => csharp.path(target, Usage::Qualifier),
            _ => csharp.ty(target),
        });
        self.is_from_top = was_from_top;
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
        let alias = self.b.declare(name, DeclKind::Type, Flags::ALIAS | Flags::UNLISTED | hidden);
        self.b.facts.decls[alias].meaning = Meaning::ANY;
        if !is_global {
            self.b.bind(alias);
        }
        self.typing(alias, Typing::Written(of));
        self.aliases.push(alias);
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
        let wanted = std::mem::replace(&mut self.wanted, Builder::unknown());
        if std::mem::take(&mut self.is_type) {
            return self.written(node);
        }
        match node.kind() {
            kind if TRANSPARENT.contains(&kind) => self.children(node),
            "preproc_define" | "preproc_line" | "preproc_pragma" | "preproc_undef" => self.describe(node),
            _ if self.is_declaration(node) => self.member(node, &[]),
            _ if self.statement(node) || self.pattern(node) => {}
            _ => return self.expression(node, wanted),
        }
        Builder::unknown()
    }
}
