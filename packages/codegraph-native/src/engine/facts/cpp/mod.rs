//! The syntax of C and C++ to facts: files, namespaces and what the preprocessor reads. The sibling modules read the rest.
//!
//! All files share one table of names, and what a file includes decides which of them its code sees. So a file only binds
//! what stands inside its functions. A class, a namespace and the head of a function that stands outside of both say what is
//! open in them ([`Opening::MembersOf`]).

mod declarations;
mod declarators;
mod expressions;
mod types;

use std::collections::HashMap;

use tree_sitter::Node;

use super::builder::{first_part, parts, Builder, ROOT_PATH};
use super::lowering::Lowering;
use super::spelling::words;
use super::*;
use crate::engine::facts::flags::cpp as marks;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// What holds the macros of all files. No code can write its path.
pub(crate) const MACROS: TypePath = 16;
/// The scope that only a name behind `struct`, `union` or `enum` stands in, where C looks for a tag before anything else.
pub(crate) const TAGS: TypePath = 32;

/// Tokens with a kind of their own that spell no name, in both grammars.
pub(crate) const NOT_NAMES: &[&str] = &[
    "access_specifier",
    "auto",
    "break_statement",
    "character",
    "continue_statement",
    "default_method_clause",
    "delete_method_clause",
    "escape_sequence",
    "false",
    "gnu_asm_qualifier",
    "lambda_default_capture",
    "lambda_specifier",
    "ms_call_modifier",
    "ms_restrict_modifier",
    "ms_signed_ptr_modifier",
    "ms_unaligned_ptr_modifier",
    "ms_unsigned_ptr_modifier",
    "null",
    "number_literal",
    "preproc_directive",
    "primitive_type",
    "pure_virtual_clause",
    "raw_string_delimiter",
    "ref_qualifier",
    "seh_leave_statement",
    "storage_class_specifier",
    "this",
    "true",
    "variadic_parameter",
    "virtual_specifier",
];

/// Words of C++ that the grammar of C takes for the name of a type, as in `namespace kit { int size(void); }`.
const WORDS: [&str; 6] = ["class", "constexpr", "namespace", "template", "typename", "using"];

/// What only C++ has. A text full of macros can look better to that grammar by chance.
const ONLY_CPP: [&str; 10] = [
    "access_specifier",
    "alias_declaration",
    "class_specifier",
    "namespace_alias_definition",
    "namespace_definition",
    "operator_name",
    "qualified_identifier",
    "reference_declarator",
    "template_declaration",
    "using_declaration",
];

/// A `.h` is C++ if the grammar of C fails on it, and that of C++ fails less and finds what C has not. Its text alone
/// decides, and not the files that include it.
pub(crate) fn of_header(source: &str) -> Language {
    let Some((in_c, _)) = defects(Language::C, source) else { return Language::C };
    let is_better = |(in_cpp, has_own): (usize, bool)| has_own && in_cpp < in_c;
    if in_c > 0 && defects(Language::Cpp, source).is_some_and(is_better) {
        Language::Cpp
    } else {
        Language::C
    }
}

/// How many places of a text a grammar fails on, and whether it finds what only C++ has.
fn defects(language: Language, source: &str) -> Option<(usize, bool)> {
    let tree = parse_source(source, language.id(), &language_for_id(language.id())?).ok()?;
    let (mut count, mut has_own) = (0, false);
    each_node(tree.root_node(), |node| {
        let is_word = || node.kind() == "type_identifier" && WORDS.contains(&&source[node.byte_range()]);
        count += usize::from(node.is_error() || node.is_missing() || is_word());
        has_own |= ONLY_CPP.contains(&node.kind());
    });
    Some((count, has_own))
}

/// Goes over a tree in the order of the text.
fn each_node<'t>(root: Node<'t>, mut see: impl FnMut(Node<'t>)) {
    let mut cursor = root.walk();
    loop {
        see(cursor.node());
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return;
            }
        }
    }
}

/// Whether a name is written like most macros.
fn is_loud(name: &str) -> bool {
    name.len() > 1 && !name.contains(|each: char| each.is_lowercase()) && name.contains(char::is_alphabetic)
}

/// A macro that stands alone on its line has no `;`, so the grammar takes the next line for more of the same statement. The
/// rules read a text with a `;` in place of the end of such a line, if the grammar fails on less of that.
pub(crate) fn mended(text: &str, root: Node) -> Option<String> {
    if !root.has_error() {
        return None;
    }
    let is_cpp = root.language().id_for_node_kind("namespace_definition", true) != 0;
    let language = if is_cpp { Language::Cpp } else { Language::C };
    let line_of = |at: usize| text[..at].rfind('\n').map_or(0, |end| end + 1);
    let (mut places, mut alone) = (Vec::new(), None);
    // Where the last token ended, and whether a statement can start behind it.
    let (mut last, mut is_free) = (0, true);
    each_node(root, |node| {
        if node.child_count() > 0 || node.kind() == "comment" || node.start_byte() == node.end_byte() {
            return;
        }
        let (start, end, own) = (node.start_byte(), node.end_byte(), &text[node.byte_range()]);
        let is_next = own.starts_with(|each: char| each.is_alphanumeric() || matches!(each, '_' | '#' | '}' | '~' | '['));
        if let Some(place) = alone.take().filter(|place| is_next && line_of(start) > *place) {
            places.push(place);
            is_free = true;
        }
        let is_first = text[line_of(start)..start].trim().is_empty() && line_of(start) >= last.min(start);
        let is_name = node.kind().ends_with("identifier") && is_loud(own);
        if is_free && is_first && is_name && text[end..].starts_with(char::is_whitespace) {
            alone = Some(end);
        }
        is_free = own.ends_with([';', '{', '}', ':']) || text[line_of(start)..].trim_start().starts_with('#');
        last = end;
    });
    places.extend(alone);
    let mut mended = text.as_bytes().to_vec();
    places.iter().for_each(|place| mended[*place] = b';');
    let mended = String::from_utf8(mended).ok().filter(|_| !places.is_empty())?;
    let is_better = defects(language, &mended)?.0 < defects(language, text)?.0;
    is_better.then_some(mended)
}

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let is_c = builder.facts.language == Language::C;
    let [macros, plain] = [Term::Space(MACROS), Term::Literal(Literal::Number)].map(|term| builder.term(term));
    let (this, owner, opened, entered, friend_of) = Default::default();
    let state = State { is_plain: is_c, ..State::default() };
    let mut cpp = Cpp { b: builder, is_c, macros, plain, this, owner, state, opened, entered, friend_of, is_condition: false };
    cpp.children(root);
}

/// What holds for everything in a part of the text.
#[derive(Clone, Copy, Default)]
struct State {
    /// Behind an `#if` that another build decides otherwise, and whether few builds have it.
    is_chosen: bool,
    is_unusual: bool,
    /// In a namespace without a name.
    is_internal: bool,
    /// In C, or in `extern "C"`.
    is_plain: bool,
    /// Where the innermost arm of an `#if` ends, if the current place is in one. Up to there the arm is all there is.
    until: Option<u32>,
}

struct Cpp<'b, 's> {
    b: &'b mut Builder<'s>,
    is_c: bool,
    /// The term for what holds all macros, and the one for the type of a number.
    macros: TermId,
    plain: TermId,
    /// The type whose object `this` is.
    this: Option<TermId>,
    /// The class whose body holds the current place directly, and in C the scope and the path outside of all of them.
    owner: Option<(ScopeId, TypePath)>,
    state: State,
    /// What a `using` in a block opens there.
    opened: HashMap<ScopeId, TypePath>,
    /// How many scopes the head of the function that is being read has entered.
    entered: usize,
    /// Where the function is declared that is being read, if a class only calls it a friend.
    friend_of: Option<(ScopeId, TypePath)>,
    /// Whether the current place is the condition of an `#if`, where every name is a macro.
    is_condition: bool,
}

/// The named children that carry meaning, each with the field that it fills.
fn fields<'t>(node: Node<'t>) -> Vec<(&'t str, Node<'t>)> {
    let mut cursor = node.walk();
    let (mut found, mut is_there) = (Vec::new(), cursor.goto_first_child());
    while is_there {
        let each = cursor.node();
        if each.is_named() && !each.is_extra() {
            found.push((cursor.field_name().unwrap_or_default(), each));
        }
        is_there = cursor.goto_next_sibling();
    }
    found
}

/// Whether one of the tokens directly in the node is this word.
fn has_word(node: Node, word: &str) -> bool {
    (0..node.child_count() as u32).filter_map(|at| node.child(at)).any(|each| each.kind() == word)
}

/// The macros that the usual compilers define themselves.
fn is_predefined(name: &str, is_c: bool) -> bool {
    let known = ["__GNUC__", "__clang__", "__linux__", "__unix__", "__x86_64__", "__STDC__", "__STDC_VERSION__"];
    known.contains(&name) || name == "__cplusplus" && !is_c
}

impl<'s> Lowering<'s> for Cpp<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    /// The parser gave up on what is around the word, so it only proves that it stands there.
    fn loose(&mut self, word: Node) {
        if matches!(word.kind(), "field_identifier" | "identifier" | "namespace_identifier" | "type_identifier") {
            self.b.add_use(word, Place::Hint(None), Usage::Read);
        }
    }

    fn type_argument(&mut self, node: Node) -> TermId {
        // The grammar cannot tell a type from a value here.
        let term = self.node(node);
        self.b.set_usage(term, Usage::Read);
        term
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "preproc_include" => self.include(node),
            "preproc_def" | "preproc_function_def" => self.define(node),
            "preproc_call" => self.directive(node),
            "preproc_if" | "preproc_ifdef" | "preproc_elif" | "preproc_elifdef" => self.arm(node),
            // Behind these stands the name of a macro, and nothing else.
            "attribute_macro" | "macro_statement" | "preproc_defined" => self.of_macro(node),
            "attribute_declaration" | "attribute_specifier" | "gnu_asm_expression" => self.opaque(node),
            "namespace_definition" => self.namespace(node),
            "using_declaration" => self.using(node),
            "linkage_specification" => {
                let around = self.state;
                self.state.is_plain |= node.child_by_field_name("value").is_some_and(|name| self.b.text(name) == "\"C\"");
                self.field(node, "body");
                self.state = around;
            }
            _ if self.declaration(node) || self.statement(node) => {}
            _ => return self.expression(node),
        }
        Builder::unknown()
    }
}

impl Cpp<'_, '_> {
    /// Names that something else than the rules of the language reads.
    fn opaque(&mut self, node: Node) {
        for part in parts(node) {
            if part.named_child_count() > 0 {
                self.opaque(part);
            } else {
                self.loose(part);
            }
        }
    }

    fn include(&mut self, node: Node) {
        let Some(path) = node.child_by_field_name("path") else { return };
        if !matches!(path.kind(), "string_literal" | "system_lib_string") {
            self.is_condition = true;
            self.node(path);
            self.is_condition = false;
            return;
        }
        let from = self.b.text(path).trim_matches('"').into();
        let span = Some(self.b.spelled(path).0);
        let import = Import { imported_span: span, ..Import::new(from, ImportKind::Effect, Builder::module_scope()) };
        let id = self.b.import(import);
        self.b.add_use(path, Place::Address(Some(id)), Usage::Read);
    }

    /// `#define`. The body can mean something else at each place that uses the macro, so its names are only likely.
    fn define(&mut self, node: Node) {
        // A comment in the body ends the directive for the grammar, which then takes a later word for the name.
        let first = first_part(node).filter(|first| first.is_error()).and_then(first_part);
        let Some(name) = first.or(node.child_by_field_name("name")) else { return };
        let around = self.b.stand_in(Builder::module_scope());
        let holder = self.b.enter(ScopeKind::Namespace, self.b.span(node));
        self.b.facts.scopes[holder].opening = None;
        let parameters = node.child_by_field_name("parameters");
        let kind = if parameters.is_some() { DeclKind::Function } else { DeclKind::Variable };
        let decl = self.b.declare_in(name, kind, self.marks(), holder, MACROS);
        // No scope binds a macro, so this place is free to say how far it certainly counts.
        self.b.facts.decls[decl].visible_from = self.state.until.unwrap_or(u32::MAX);
        let inside = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[inside].opening = None;
        for parameter in parameters.into_iter().flat_map(parts).filter(|part| part.kind() == "identifier") {
            self.b.declare(parameter, DeclKind::Variable, Flags::PARAMETER);
        }
        for part in parts(node).filter(|part| *part != name && Some(*part) != parameters) {
            if part.is_error() {
                parts(part).filter(|part| *part != name).for_each(|part| self.words(part, Place::Hint(None)));
            } else {
                self.words(part, Place::Hint(None));
            }
        }
        self.b.leave();
        self.b.leave();
        self.b.stand_in(around);
    }

    /// Takes each word of a text that the grammar does not read.
    fn words(&mut self, node: Node, place: Place) {
        let (text, start) = (self.b.text(node), node.start_byte());
        for word in words(text) {
            let is_call = text[word.end..].trim_start().starts_with('(');
            let usage = if is_call { Usage::Call(None) } else { Usage::Read };
            let (name, span) = (self.b.name(&text[word.clone()]), start + word.start..start + word.end);
            self.b.push_use(name, self.b.byte_span(&span), place, usage);
        }
    }

    fn directive(&mut self, node: Node) {
        let is_undef = node.child_by_field_name("directive").is_some_and(|word| self.b.text(word).ends_with("undef"));
        let place = if is_undef { Place::Member(self.macros) } else { Place::Hint(None) };
        if let Some(rest) = node.child_by_field_name("argument") {
            self.words(rest, place);
        }
    }

    /// One arm of an `#if`, and the ones behind it. The rules read all of them.
    fn arm(&mut self, node: Node) {
        let (around, name) = (self.state, node.child_by_field_name("name"));
        let condition = name.or(node.child_by_field_name("condition"));
        let mut holds = condition.and_then(|condition| self.holds(condition));
        let is_not = has_word(node, "#ifndef") || has_word(node, "#elifndef");
        if let Some(name) = name {
            holds = Some(is_not != is_predefined(self.b.text(name), self.is_c));
        }
        if let Some(condition) = condition {
            self.is_condition = true;
            self.node(condition);
            self.is_condition = false;
        }
        // `#ifndef KIT_H` around a header, and `#ifndef SIZE` around the definition that it asks for.
        let first = parts(node).find(|part| Some(*part) != condition);
        let is_same = |part: Node| {
            let own = part.child_by_field_name("name").filter(|_| part.kind().ends_with("def"));
            own.zip(name).is_some_and(|(own, name)| self.b.text(own) == self.b.text(name))
        };
        // The grammar can take all of a header for the arm that opens an `extern "C" {`.
        let is_linkage = condition.is_some_and(|condition| self.b.text(condition).contains("__cplusplus"));
        let is_guard = is_not && first.is_some_and(is_same) || is_linkage;
        if !is_guard {
            let end = node.child_by_field_name("alternative").map_or(self.b.span(node).end, |next| self.b.span(next).start);
            (self.state.is_chosen, self.state.until) = (true, Some(end));
            self.state.is_unusual |= holds == Some(false);
        }
        for (field, part) in fields(node) {
            if field != "alternative" {
                if Some(part) != condition {
                    self.node(part);
                }
                continue;
            }
            if !is_linkage {
                let (is_unusual, until) = (around.is_unusual || holds == Some(true), Some(self.b.span(part).end));
                self.state = State { is_chosen: true, is_unusual, until, ..around };
            }
            if part.kind() == "preproc_else" {
                self.children(part);
            } else {
                self.arm(part);
            }
        }
        self.state = around;
    }

    /// Whether a condition holds in the usual build, if its form says so.
    fn holds(&self, node: Node) -> Option<bool> {
        let field = |name| node.child_by_field_name(name);
        match node.kind() {
            "number_literal" => Some(self.b.text(node) != "0"),
            "preproc_defined" => first_part(node).map(|name| is_predefined(self.b.text(name), self.is_c)),
            "parenthesized_expression" => self.holds(first_part(node)?),
            "unary_expression" if has_word(node, "!") => self.holds(field("argument")?).map(|holds| !holds),
            "binary_expression" if has_word(node, "&&") => match (self.holds(field("left")?), self.holds(field("right")?)) {
                (Some(false), _) | (_, Some(false)) => Some(false),
                (left, right) => left.and(right),
            },
            "binary_expression" if has_word(node, "||") => match (self.holds(field("left")?), self.holds(field("right")?)) {
                (Some(true), _) | (_, Some(true)) => Some(true),
                (left, right) => left.and(right),
            },
            _ => None,
        }
    }

    fn of_macro(&mut self, node: Node) {
        for (field, part) in fields(node) {
            if field == "arguments" {
                self.children(part);
            } else {
                let usage = if node.child_by_field_name("arguments").is_some() { Usage::Call(None) } else { Usage::Read };
                self.b.add_use(part, Place::Member(self.macros), usage);
            }
        }
    }

    /// The marks of a declaration because of what is around it.
    fn marks(&self) -> Properties {
        let State { is_chosen, is_unusual, is_internal, .. } = self.state;
        let mut flags = Properties::default();
        for (is_set, mark) in [(is_chosen, marks::CHOSEN), (is_unusual, marks::UNUSUAL), (is_internal, marks::INTERNAL)] {
            if is_set {
                flags |= mark;
            }
        }
        flags
    }

    fn namespace(&mut self, node: Node) {
        let name = node.child_by_field_name("name");
        let nested = name.filter(|name| name.kind() == "nested_namespace_specifier");
        let names: Vec<_> = nested.map_or(name.into_iter().collect(), names_in);
        let (state, mut count) = (self.state, names.len());
        for name in names {
            let decl = self.b.declare(name, DeclKind::Namespace, Flags::PART);
            let path = of_values(self.b.facts.decls[decl].path);
            if has_word(node, "inline") {
                self.opens(path, node);
            }
            self.enter_space(path, node, Some(decl));
        }
        if name.is_none() {
            let path = self.b.unnamed_path();
            self.opens(path, node);
            self.enter_space(path, node, None);
            (self.state.is_internal, count) = (true, 1);
        }
        self.field(node, "body").unwrap_or(Builder::unknown());
        for _ in 0..count {
            self.b.leave_container();
            self.b.leave();
        }
        self.state = state;
    }

    fn enter_space(&mut self, path: TypePath, node: Node, decl: Option<DeclId>) {
        let scope = self.b.enter(ScopeKind::Namespace, self.b.span(node));
        self.b.enter_container(path);
        let own = self.b.term(Term::Space(path));
        let facts = &mut self.b.facts.scopes[scope];
        (facts.decl, facts.opening) = (decl, Some(Opening::MembersOf(own)));
    }

    /// Says that the names of one namespace are names of the one around the current place too.
    fn opens(&mut self, path: TypePath, node: Node) {
        let (own, around) = (self.b.term(Term::Space(path)), of_values(self.b.container()));
        self.b.base(around, BaseKind::Embeds, own, Some(self.b.span(node)));
    }

    /// `using namespace kit;` and `using kit::size;`. In a block they only count there.
    fn using(&mut self, node: Node) {
        let Some(path) = first_part(node) else { return };
        let is_space = has_word(node, "namespace");
        let term = self.path(path, None, if is_space { Usage::Qualifier } else { Usage::Read });
        let scope = self.b.scope();
        let around = if matches!(self.b.facts.scopes[scope].kind, ScopeKind::Block | ScopeKind::Function) {
            self.opened_in(scope)
        } else {
            of_values(self.b.container())
        };
        let kind = if is_space { BaseKind::Embeds } else { BaseKind::Forwards };
        self.b.base(around, kind, term, Some(self.b.span(path)));
    }

    fn opened_in(&mut self, scope: ScopeId) -> TypePath {
        if let Some(path) = self.opened.get(&scope) {
            return *path;
        }
        let path = self.b.unnamed_path();
        let own = self.b.term(Term::Space(path));
        self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(own));
        self.opened.insert(scope, path);
        path
    }
}

/// The parts of `kit::inner`, which nest to the right.
fn names_in(node: Node) -> Vec<Node> {
    let mut names = Vec::new();
    let mut open = vec![node];
    while let Some(next) = open.pop() {
        if next.kind() == "nested_namespace_specifier" {
            open.extend(parts(next).collect::<Vec<_>>().into_iter().rev());
        } else {
            names.push(next);
        }
    }
    names
}
