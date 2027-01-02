//! The syntax of C and C++ to facts: files, namespaces and what the preprocessor reads. The sibling modules read the rest.
//!
//! All files share one table of names, and what a file includes decides which of them its code sees. So a file only binds
//! what stands inside its functions. A class, a namespace and the head of a function that stands outside of both say what is
//! open in them ([`Opening::MembersOf`]).

mod declarations;
mod declarators;
mod expressions;
mod mend;
mod types;

use std::collections::{HashMap, HashSet};

use declarators::{function_name, Form, Front};
pub(crate) use mend::{is_loud, mended};
use std::ops::Range;

use tree_sitter::Node;

use super::builder::{Builder, ROOT_PATH};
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

/// What stands in front of the name of a module in an import, and of the one that a file has bodies for.

/// What holds the names of the modules.
pub(crate) const MODULES: TypePath = 64;
/// What holds the names of the namespaces that macros open.
pub(crate) const HIDDEN: TypePath = 48;

/// A word that no text has, in each file with a macro that makes classes and their names.
pub(crate) const MADE: &str = "##class";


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
    "raw_string_content",
    "raw_string_delimiter",
    "ref_qualifier",
    "seh_leave_statement",
    "storage_class_specifier",
    "string_content",
    "this",
    "true",
    "variadic_parameter",
    "virtual_specifier",
];

/// Words of C++ that the grammar of C takes for the name of a type, as in `namespace kit { int size(void); }`.
const WORDS: [&str; 7] = ["class", "constexpr", "import", "namespace", "template", "typename", "using"];

/// What only C++ has. A text full of macros can look better to that grammar by chance.
const ONLY_CPP: [&str; 11] = [
    "access_specifier",
    "alias_declaration",
    "class_specifier",
    "import_declaration",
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
        // `int size() { return 1; }` in a `struct`, and `int size() const;`
        let only_around = match node.kind() {
            "field_declaration_list" => "function_definition",
            "function_declarator" => "type_qualifier",
            _ => "",
        };
        has_own |= ONLY_CPP.contains(&node.kind()) || !only_around.is_empty() && parts(node).any(|part| part.kind() == only_around);
    });
    Some((count, has_own))
}

/// The names that the grammar has passed over inside a form that is whole otherwise.
fn passed_over(root: Node, builder: &Builder) -> Vec<Beside> {
    let (mut found, mut broken) = (Vec::new(), 0);
    let uses = builder.facts.uses.as_slice();
    each_node(root, |node| {
        broken = broken.max(if node.is_error() { node.end_byte() } else { 0 });
        let is_name = node.child_count() == 0 && !node.is_error() && node.kind().ends_with("identifier");
        if !is_name || node.start_byte() >= broken {
            return;
        }
        let span = builder.byte_span(&node.byte_range());
        if uses.binary_search_by_key(&span.start, |each| each.span.start).is_err() {
            found.push(Beside { is_bare: true, ..Beside::new(&builder.source[node.byte_range()], span) });
        }
    });
    found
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

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let is_c = builder.facts.language == Language::C;
    let macros = builder.term(Term::Space(MACROS));
    let (this, owner, opened, entered, friend_of, defined) = Default::default();
    let state = State { is_plain: is_c, ..State::default() };
    let condition = None;
    let mut cpp = Cpp { b: builder, is_c, macros, built_in: HashMap::new(), values: HashMap::new(), this, owner, state, opened, entered, friend_of, condition, defined, arms: Vec::new(), given: HashSet::new(), spaces: Vec::new(), hidden: Vec::new(), joined: Vec::new(), labels: HashSet::new(), heads: Vec::new(), asked: String::new(), is_concept: false, listed: None, bound: None, module: None, is_broken: false, done: 0, is_condition: false };
    if root.is_error() {
        cpp.broken(root);
    } else {
        cpp.children(root);
    }
    for (name, all) in std::mem::take(&mut cpp.defined) {
        cpp.join_arms(name, &all);
    }
    let joined = std::mem::take(&mut cpp.joined);
    let facts = &mut cpp.b.facts;
    let own = facts.imports.as_slice().iter().filter(|import| !import.from.starts_with('<'));
    let own = own.filter_map(|import| import.imported_span).map(|span| span.start).min().unwrap_or(u32::MAX);
    // What stands behind an `#include` in a function knows its variables.
    let inside: Vec<_> = facts.imports.as_slice().iter().filter_map(|import| import.imported_span).collect();
    let is_around = |scope: &Scope| scope.kind != ScopeKind::Module && inside.iter().any(|import| scope.span.contains(*import));
    let around: HashSet<_> = facts.scopes.iter().filter(|(_, scope)| is_around(scope)).map(|(id, _)| id).collect();
    // A block that stands in no function is the body of something that nobody could read.
    let mut odd = HashSet::new();
    for (id, scope) in facts.scopes.iter() {
        let is_odd = scope.kind == ScopeKind::Block && scope.parent.is_none_or(|around| odd.contains(&around) || matches!(facts.scopes[around].kind, ScopeKind::Module | ScopeKind::Namespace));
        if is_odd {
            odd.insert(id);
        }
    }
    let names = facts.names.clone();
    // `export int size();` also exports the body behind it, which does not say so.
    let shown: HashSet<_> = facts.decls.iter().filter(|(_, decl)| !decl.flags.has(Flags::PRIVATE)).map(|(_, decl)| decl.path).collect();
    for decl in facts.decls.as_mut_slice() {
        if decl.flags.has(Flags::PRIVATE) && shown.contains(&decl.path) {
            decl.flags.remove(Flags::PRIVATE);
        }
        // `Row row;` runs a constructor and a destructor without their names, and `a + b` an operator.
        let is_inner = odd.contains(&decl.scope) || matches!(decl.kind, DeclKind::Function | DeclKind::Variable) && decl.flags.has(Flags::LOCAL) && marks::bodiless(decl.flags);
        // Nobody knows where a namespace ends that a macro opens.
        let is_silent = is_inner || decl.kind == DeclKind::Namespace && marks::unusual(decl.flags) || marks::constructor(decl.flags) || names.text(decl.name).starts_with("operator") || names.text(decl.name).starts_with('~');
        if is_silent || around.contains(&decl.scope) && decl.flags.has(Flags::LOCAL) {
            decl.flags |= Flags::OPEN_USES;
        }
        if marks::internal(decl.flags) && !decl.flags.has(Flags::MEMBER) {
            decl.flags |= Flags::INTERNAL;
        }
        if decl.kind == DeclKind::Namespace && decl.span.start < own {
            decl.flags |= marks::FIRST;
        }
    }
    drop(names);
    let mut hidden = passed_over(root, builder);
    hidden.extend(joined);
    // `extern int size;` in a function names what other files have, and `int KIT_NAME = 0;` can be a macro.
    let facts = &builder.facts;
    let inner = facts.decls.iter().filter(|(_, decl)| {
        let is_value = matches!(decl.kind, DeclKind::Function | DeclKind::Variable) && decl.flags.has(Flags::LOCAL);
        is_value && (marks::bodiless(decl.flags) || is_loud(facts.text(decl.name)))
    });
    hidden.extend(inner.map(|(_, decl)| Beside { is_bare: true, ..Beside::new(facts.text(decl.name), decl.span) }));
    builder.beside(&hidden);
}

/// What holds for everything in a part of the text.
#[derive(Clone, Copy, Default)]
struct State {
    /// Behind an `#if` that another build decides otherwise, and whether few builds have it.
    is_chosen: bool,
    is_unusual: bool,
    /// In a namespace without a name.
    is_internal: bool,
    /// Behind the `export` of a module.
    is_exported: bool,
    /// In C, or in `extern "C"`.
    is_plain: bool,
    /// Where the innermost arm of an `#if` ends, if the current place is in one. Up to there the arm is all there is.
    until: Option<u32>,
    /// Where the innermost arm starts.
    since: u32,
}

/// The name for each `operator bool()` of a class, which has none in the text.
pub(crate) const TURNS: &str = "operator ()";

/// What stands behind a pointer: `*it`, and `it->` for a member of it.
pub(crate) const POINTEE: Part = Part::Key;
pub(crate) const ARROW: Part = Part::Rest;

/// An arm of an `#if` around a place.
#[derive(Clone, Copy)]
struct Arm {
    /// Where the `#if` starts, and the number of the arm.
    chain: u32,
    nth: u32,
    /// The macro that nothing may have defined for the arm to be read: `#ifndef KIT_SIZE`.
    free: Option<Name>,
    /// Whether the usual compilers decide about this arm and those before it.
    is_told: bool,
}

/// A `#define` that still counts.
struct Defined {
    decl: DeclId,
    arms: Vec<Arm>,
}

impl Defined {
    /// Whether no build reads this one and a later one.
    fn excludes(&self, later: &Self, name: Name) -> bool {
        let is_apart = |arm: &Arm| later.arms.iter().any(|other| other.chain == arm.chain && other.nth != arm.nth);
        later.arms.iter().any(|arm| arm.free == Some(name)) || self.arms.iter().any(is_apart)
    }
}

/// How many definitions of one macro are compared with each other.
const MOST_DEFINED: usize = 16;

struct Cpp<'b, 's> {
    b: &'b mut Builder<'s>,
    is_c: bool,
    /// The term for what holds all macros, and those for the types of the language itself.
    macros: TermId,
    built_in: HashMap<String, TermId>,
    values: HashMap<&'static str, TermId>,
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
    /// What must hold for a build to have the current place.
    condition: Option<Condition>,
    /// The names that the macros of the current class are given.
    given: HashSet<NameId>,
    /// What `using namespace` has opened in the file so far, apart from the standard library.
    spaces: Vec<TypePath>,
    /// The namespaces that the macro opens which is being read.
    hidden: Vec<TypePath>,
    /// The labels that a block has for itself.
    labels: HashSet<&'s str>,
    /// The names that macros can make of two that they are given.
    joined: Vec<Beside>,
    /// Where the names of the current enum are declared, with their marks and their type.
    listed: Option<((ScopeId, TypePath), Properties, TermId)>,
    /// The scopes of what stands in the head of a function before its name.
    heads: Vec<ScopeId>,
    /// What the head of the current template asks of its types, and whether a concept does.
    asked: String,
    is_concept: bool,
    /// The names that a structured binding has declared and that wait for its value, by their numbers.
    bound: Option<Range<usize>>,
    /// The macros that the file has defined so far.
    defined: HashMap<Name, Vec<Defined>>,
    arms: Vec<Arm>,
    /// The module that the file belongs to.
    module: Option<String>,
    /// Whether the current place is in text that the parser gave up on.
    is_broken: bool,
    /// Up to where the text has been read out of its order.
    done: usize,
    /// Whether the current place is the condition of an `#if`, where every name is a macro.
    is_condition: bool,
}

/// Whether a child carries meaning. The words that the parser has passed over do, although it calls them extra.
fn is_part(node: &Node) -> bool {
    node.is_named() && (!node.is_extra() || node.is_error())
}

fn parts<'t>(node: Node<'t>) -> impl Iterator<Item = Node<'t>> {
    (0..node.named_child_count() as u32).filter_map(move |at| node.named_child(at)).filter(is_part)
}

/// The first part that the parser could read.
fn first_part(node: Node) -> Option<Node> {
    parts(node).find(|part| !part.is_error())
}

/// The named children that carry meaning, each with the field that it fills.
fn fields<'t>(node: Node<'t>) -> Vec<(&'t str, Node<'t>)> {
    let mut cursor = node.walk();
    let (mut found, mut is_there) = (Vec::new(), cursor.goto_first_child());
    while is_there {
        let each = cursor.node();
        if is_part(&each) {
            // The words that it has passed over stand between two fields, and in none.
            let field = cursor.field_name().filter(|_| !each.is_error());
            found.push((field.unwrap_or_default(), each));
        }
        is_there = cursor.goto_next_sibling();
    }
    found
}

/// Whether one of the tokens directly in the node is this word.
fn has_word(node: Node, word: &str) -> bool {
    (0..node.child_count() as u32).filter_map(|at| node.child(at)).any(|each| each.kind() == word)
}

/// The body of a function that the parser puts beside its head, because an `#define` or a macro stands between them.
fn body_apart<'t>(head: Node<'t>, text: &str) -> Option<Node<'t>> {
    let last = head.child(head.child_count().checked_sub(1)? as u32)?;
    let is_between = |node: &Node| node.kind().starts_with("preproc_") || node.kind() == "comment";
    let mut next = std::iter::successors(head.next_named_sibling(), Node::next_named_sibling).skip_while(is_between);
    let next = next.next().filter(|_| last.is_missing())?;
    if next.kind() == "compound_statement" {
        return Some(next);
    }
    // `void lock() KIT_LOCKS(mutex) {}`
    let mut inner = head.child_by_field_name("declarator")?;
    while inner.kind() != "function_declarator" {
        inner = inner.child_by_field_name("declarator").or(first_part(inner))?;
    }
    let macro_name = next.child_by_field_name("declarator").and_then(function_name)?;
    let is_macro = next.child_by_field_name("type").is_none() && is_loud(&text[macro_name.byte_range()]);
    next.child_by_field_name("body").filter(|body| is_macro && body.kind() == "compound_statement")
}

/// The macros that the usual compilers define themselves.
fn is_predefined(name: &str, is_c: bool) -> bool {
    let known = [
        "__EXCEPTIONS", "__GNUC__", "__GXX_RTTI", "__SIZEOF_INT128__", "__STDC_VERSION__", "__STDC__", "__clang__", "__linux__",
        "__unix__", "__x86_64__",
    ];
    let is_of_language = name.starts_with("__cpp_") && !name.starts_with("__cpp_lib_");
    known.contains(&name) || is_of_language || name.starts_with("__has_") || name == "__cplusplus" && !is_c
}

/// Whether the usual compilers alone decide a condition. A setting of the build or a header from outside can give any
/// other name a meaning: `#ifdef UINT_MAX`.
fn is_told_by_compiler(condition: &str, is_c: bool) -> bool {
    let others = ["_MSC_VER", "_WIN32", "__APPLE__", "__MINGW32__", "defined"];
    words_of(condition).map(|word| &condition[word]).all(|word| others.contains(&word) || is_predefined(word, is_c))
}

impl<'s> Lowering<'s> for Cpp<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    /// A function that the parser gave up on still has its head, and what follows stands in it.
    fn broken(&mut self, node: Node) {
        // Nobody knows what holds the parts behind a loose sign, so what they declare is as sure as something in an arm of an
        // `#if`.
        let state = self.state;
        let is_top = self.owner.is_none() && !self.is_inside_code();
        let is_loose = |part: &Node| part.child_count() == 0 && !part.is_extra();
        let loose = node.children(&mut node.walk()).find(is_loose).map_or(usize::MAX, |part| part.start_byte());
        let (first, is_lost) = (self.b.facts.uses.len(), self.is_lost(node));
        let is_around = std::mem::replace(&mut self.is_broken, true);
        let around = (self.this, std::mem::take(&mut self.entered));
        let mut ty = Builder::unknown();
        for (field, part) in fields(node) {
            self.state.is_chosen |= is_top && part.start_byte() >= loose;
            let is_head = self.is_head(part);
            // No function stands in another one.
            if is_head || matches!(part.kind(), "function_definition" | "namespace_definition" | "template_parameter_list") {
                self.leave_head(0);
                self.this = around.0;
            }
            if is_head {
                self.head(part, ty);
                ty = Builder::unknown();
            } else if part.kind() == "template_parameter_list" {
                let span = Span { end: self.b.span(node).end, ..self.b.span(part) };
                self.b.enter(ScopeKind::Head, span);
                self.entered = 1;
                parts(part).for_each(|parameter| self.template_parameter(parameter));
            } else if let Some(name) = function_name(part).filter(|_| part.kind() == "function_declarator") {
                self.of_call(name, part.child_by_field_name("parameters"), Form::Variable);
            } else if part.named_child_count() > 0 {
                ty = if field == "type" { self.ty(part) } else { self.node(part) };
            } else {
                self.loose(part);
            }
        }
        self.this = around.0;
        self.leave_head(around.1);
        self.state = state;
        self.is_broken = is_around;
        for each in self.b.facts.uses.as_mut_slice()[first..].iter_mut().filter(|each| is_lost && each.place == Place::Bare) {
            if matches!(each.usage, Usage::Read | Usage::Write) {
                each.usage = Usage::Perhaps;
            }
        }
    }

    fn children(&mut self, node: Node) {
        for part in parts(node) {
            self.node(part);
        }
    }

    fn content(&mut self, node: Node) -> TermId {
        let mut found = Builder::unknown();
        for part in parts(node) {
            let term = self.node(part);
            found = if part.is_error() { found } else { term };
        }
        found
    }

    fn type_argument(&mut self, node: Node) -> TermId {
        // The grammar cannot tell a type from a value here.
        let term = self.node(node);
        self.b.set_usage(term, Usage::Read);
        term
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            _ if node.end_byte() <= self.done => {}
            "preproc_include" => self.include(node),
            "preproc_def" | "preproc_function_def" => self.define(node),
            "preproc_call" => self.directive(node),
            "preproc_if" | "preproc_ifdef" | "preproc_elif" | "preproc_elifdef" => self.arm(node),
            // Behind these stands the name of a macro, and nothing else.
            "attribute_macro" | "macro_statement" | "preproc_defined" => self.of_macro(node),
            "attribute_declaration" | "attribute_specifier" | "gnu_asm_expression" => self.opaque(node),
            "enumerator" if self.listed.is_some() => self.enumerator(node),
            "module_declaration" => self.module(node),
            "import_declaration" => self.module_import(node),
            "export_declaration" => {
                let around = std::mem::replace(&mut self.state.is_exported, true);
                self.children(node);
                self.state.is_exported = around;
            }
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
    /// The parser gave up on what is around the word, so it only proves that it stands there. A macro does not ask what is
    /// around it.
    fn loose(&mut self, word: Node) {
        if !word.kind().ends_with("identifier") || word.kind() == "statement_identifier" || word.child_count() > 0 {
            return;
        }
        let is_call = self.b.source[word.end_byte()..].trim_start().starts_with('(');
        let usage = match is_loud(self.b.text(word)) {
            true if is_call => Usage::Call(None),
            true => Usage::Read,
            false => Usage::Perhaps,
        };
        self.b.add_use(word, Place::Bare, usage);
    }

    /// Whether a function starts at the edge of the text inside the brackets of something in another function. Then nobody
    /// knows which names belong together.
    fn is_lost(&self, node: Node) -> bool {
        let (mut is_lost, mut brackets) = (false, 0);
        if !self.is_broken && self.is_inside_code() {
            each_node(node, |part| {
                if matches!(part.kind(), "argument_list" | "parameter_list") {
                    brackets = brackets.max(part.end_byte());
                }
                let is_head = part.kind() == "function_declarator" && part.start_position().column == 0 && part.start_byte() < brackets;
                is_lost |= is_head && function_name(part).is_some_and(|name| is_loud(self.b.text(name)));
            });
        }
        is_lost
    }

    /// Whether a part of broken text is the head of a function, and not the call of a macro that looks like one.
    fn is_head(&self, node: Node) -> bool {
        let mut head = node;
        while head.kind().ends_with("_declarator") && head.kind() != "function_declarator" {
            let Some(inner) = head.child_by_field_name("declarator").or(first_part(head)) else { return false };
            head = inner;
        }
        let list = head.child_by_field_name("parameters").filter(|_| head.kind() == "function_declarator");
        // `KIT_PRAGMA(push once)`
        let is_macro = || function_name(head).is_some_and(|name| is_loud(self.b.text(name)));
        list.is_some_and(|list| {
            let is_whole = |part: Node| part.child_by_field_name("declarator").is_some() || self.b.text(part) == "void";
            !list.has_error() && parts(list).all(is_whole) && !is_macro()
        })
    }

    /// Reads the head of a function, and leaves the names in it open for what follows.
    fn head(&mut self, node: Node, ty: TermId) {
        let front = Front { ty, flags: self.marks(), form: Form::Body, from: None, is_typed: true };
        self.declarator(node, front);
        self.this = self.object().or(self.this);
    }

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
            let from = format!("#{}", self.b.text(path));
            self.b.import(Import::new(from.into(), ImportKind::Effect, Builder::module_scope()));
            return;
        }
        self.import_from(self.b.text(path).to_string(), ImportKind::Effect, path);
    }

    /// `export module kit.core;` in the file that declares it. `module kit.core;` stands in one that has bodies for it, and
    /// sees all of it.
    fn module(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let part = node.child_by_field_name("partition").map_or("", |part| self.b.text(part));
        let whole = format!("{}{part}", self.b.text(name));
        self.module = Some(self.b.text(name).to_string());
        if has_word(node, "export") {
            self.b.facts.package = Some(self.b.name(&whole));
            if part.is_empty() {
                let holder = self.b.enter(ScopeKind::Namespace, self.b.span(node));
                self.b.facts.scopes[holder].opening = None;
                let decl = self.b.declare_in(name, DeclKind::Class, Flags::default(), holder, MODULES);
                self.b.facts.decls[decl].meaning = Meaning::VALUE;
                self.b.leave();
                parts(name).filter(|_| name.named_child_count() > 1).for_each(|word| self.b.lacks(word, Roles::ANY));
            } else {
                self.leads(name, None);
            }
            node.child_by_field_name("partition").into_iter().for_each(|part| self.leads(part, None));
        } else {
            self.import_from(whole, ImportKind::Around, name);
        }
    }

    /// `import kit.core;`, `import :part;` and `import "kit.h";`
    fn module_import(&mut self, node: Node) {
        let field = |name| node.child_by_field_name(name);
        if let Some(name) = field("name") {
            self.import_from(self.b.text(name).to_string(), ImportKind::Effect, name);
        } else if let Some(part) = field("partition") {
            let own = self.module.clone().unwrap_or_default();
            self.import_from(format!("{own}{}", self.b.text(part)), ImportKind::Effect, part);
        } else if let Some(header) = field("header") {
            self.import_from(self.b.text(header).to_string(), ImportKind::Effect, header);
        }
    }

    /// Takes in a text, `"kit.h"` or `<kit.h>`, one that only a macro names, `#KIT`, or else a module. The file is a part of
    /// its own module, which stands around it.
    fn import_from(&mut self, from: String, kind: ImportKind, name: Node) {
        let span = Some(self.b.spelled(name).0);
        let import = Import { imported_span: span, ..Import::new(from.into(), kind, self.b.scope()) };
        let id = self.b.import(import);
        if name.kind() == "module_name" {
            let modules = self.b.term(Term::Space(MODULES));
            self.b.add_use(name, Place::Member(modules), Usage::Read);
            parts(name).filter(|_| name.named_child_count() > 1).for_each(|word| self.b.lacks(word, Roles::ANY));
        } else {
            self.leads(name, Some(id));
        }
    }

    /// Takes a path, or each word in the name of a module.
    fn leads(&mut self, name: Node, import: Option<ImportId>) {
        let is_path = matches!(name.kind(), "string_literal" | "system_lib_string");
        match name.named_child_count() {
            count if count > 0 && !is_path => parts(name).for_each(|word| self.leads(word, import)),
            _ => drop(self.b.add_use(name, Place::Address(import), Usage::Read)),
        }
    }

    /// `#define`. The body can mean something else at each place that uses the macro, so its names are only likely.
    fn define(&mut self, node: Node) {
        // A comment in the body ends the directive for the grammar, which then takes a later word for the name.
        let mut first = parts(node).next();
        while let Some(broken) = first.filter(|first| first.is_error()) {
            first = parts(broken).next();
        }
        let Some(name) = first.filter(|name| name.kind() == "identifier") else { return };
        let around = self.b.stand_in(Builder::module_scope());
        let holder = self.b.enter(ScopeKind::Namespace, self.b.span(node));
        self.b.facts.scopes[holder].opening = None;
        let parameters = node.child_by_field_name("parameters");
        let kind = if parameters.is_some() { DeclKind::Function } else { DeclKind::Variable };
        let decl = self.b.declare_in(name, kind, self.marks(), holder, MACROS);
        // No scope binds a macro, so this place is free to say how far it certainly counts.
        self.b.facts.decls[decl].visible_from = self.state.until.unwrap_or(u32::MAX);
        let own = Defined { decl, arms: self.arms.clone() };
        self.defined.entry(Name::new(self.b.text(name))).or_default().push(own);
        let taken: Vec<_> = parameters.into_iter().flat_map(parts).map(|part| self.b.text(part).to_string()).collect();
        let body = node.child_by_field_name("value").map_or(String::new(), |value| self.b.text(value).to_string());
        if !taken.is_empty() && body.contains("##") && words_of(&body).any(|word| ["class", "struct", "typedef", "using"].contains(&&body[word])) {
            let (own, span) = (self.b.name(MADE), self.b.span(name));
            self.b.push_use(own, span, Place::Hint(None), Usage::Perhaps);
        }
        // `do_##name`: the fixed part of the names that it makes.
        for word in words_of(&body).filter(|word| !taken.iter().any(|own| own == &body[word.clone()])) {
            let (front, behind) = (body[..word.start].trim_end(), body[word.end..].trim_start());
            if front.ends_with("##") || behind.starts_with("##") {
                let (own, span) = (self.b.name(&format!("##{}", &body[word])), self.b.span(name));
                self.b.push_use(own, span, Place::Hint(None), Usage::Perhaps);
            }
        }
        let inside = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[inside].opening = None;
        for parameter in parameters.into_iter().flat_map(parts).filter(|part| part.kind() == "identifier") {
            // No outline shows it.
            self.b.declare(parameter, DeclKind::Variable, Flags::PARAMETER | Flags::UNLISTED | Flags::OUTLINE_HIDDEN);
        }
        let before = self.b.facts.uses.len();
        for part in parts(node).filter(|part| Some(*part) != parameters) {
            // The name itself can stand in a part that is broken.
            let each: Vec<_> = if part.is_error() { parts(part).collect() } else { vec![part] };
            each.into_iter().filter(|part| *part != name).for_each(|part| self.words(part, Place::Hint(None)));
        }
        if let Some(own) = self.handed_on(&taken, &body, before) {
            let params = self.b.list(&own);
            let signature = Signature { params, max_args: None, ..Signature::default() };
            self.b.facts.decls[decl].signature = Some(self.b.facts.signatures.push(signature));
        }
        // `#define KIT_BEGIN namespace kit {`
        let hidden: Vec<_> = std::mem::take(&mut self.hidden).into_iter().map(|path| self.b.term(Term::Space(path))).collect();
        if !hidden.is_empty() {
            let all = Term::OneOf(self.b.list(&hidden));
            self.b.facts.decls[decl].typing = Typing::Written(self.b.term(all));
        }
        self.b.leave();
        self.b.leave();
        self.b.stand_in(around);
    }

    /// What a macro does with each thing that it is given: it puts something in front or makes a longer word of it, which is
    /// a literal here, or it makes a string of it, or hands it on to other macros at some places. Nothing for a macro that
    /// does none of these.
    fn handed_on(&mut self, taken: &[String], body: &str, from: usize) -> Option<Vec<TermId>> {
        let is_taken = |word: &str, own: &str| word == own || own == "..." && word == "__VA_ARGS__";
        let is_used = |own: &String, is_it: &dyn Fn(&str, &str) -> bool| words_of(body).any(|word| {
            is_taken(&body[word.clone()], own) && is_it(body[..word.start].trim_end(), body[word.end..].trim_start())
        });
        let is_part = |front: &str, behind: &str| ["::", "##", ".", "->"].iter().any(|sign| front.ends_with(sign)) || behind.starts_with("##");
        let is_text = |front: &str, _: &str| front.ends_with('#') && !front.ends_with("##");
        // Where each of them stands among the arguments of each call in the body.
        let mut calls: Vec<(usize, usize)> = Vec::new();
        let mut inner = Vec::new();
        let (mut all, mut at) = (words_of(body).enumerate().peekable(), 0);
        for (place, each) in body.char_indices() {
            while let Some((nth, word)) = all.next_if(|(_, word)| word.start == place) {
                at = nth;
                let own = taken.iter().position(|own| is_taken(&body[word.clone()], own));
                inner.extend(own.into_iter().flat_map(|own| calls.iter().map(move |(call, nth)| (own, *call, *nth))));
            }
            match each {
                '(' => calls.push((at, 0)),
                ')' => drop(calls.pop()),
                ',' => calls.last_mut().into_iter().for_each(|(_, nth)| *nth += 1),
                _ => {}
            }
        }
        let joined: Vec<_> = taken.iter().map(|own| is_used(own, &is_part)).collect();
        let spelled: Vec<_> = taken.iter().map(|own| is_used(own, &is_text)).collect();
        if inner.is_empty() && !joined.contains(&true) && !spelled.contains(&true) {
            return None;
        }
        let own = (0..taken.len()).map(|own| {
            if joined[own] {
                return self.b.term(Term::Literal(Literal::Other));
            }
            let called = inner.iter().filter(|(taken, ..)| *taken == own).filter_map(|(_, call, nth)| {
                let of = self.b.facts.uses.iter().nth(from + call).map(|(id, _)| id)?;
                let is_it = words_of(body).nth(*call).is_some_and(|word| body[word] == *self.b.facts.text(self.b.facts.uses[of].name));
                if !is_it {
                    return None;
                }
                let of = self.b.term(Term::Name(of));
                Some(self.b.term(Term::Element { of, part: Part::Nth(*nth as u32) }))
            });
            let mut called: Vec<_> = called.collect();
            called.extend(spelled[own].then(|| self.b.term(Term::Literal(Literal::String))));
            let called = self.b.list(&called);
            self.b.term(Term::OneOf(called))
        });
        Some(own.collect())
    }

    /// Takes each word of a text that the grammar does not read.
    fn words(&mut self, node: Node, place: Place) {
        let (text, start) = (self.b.text(node), node.start_byte());
        for word in words_of(text) {
            let is_call = text[word.end..].trim_start().starts_with('(');
            let usage = if is_call { Usage::Call(None) } else { Usage::Read };
            let (name, span) = (self.b.name(&text[word.clone()]), start + word.start..start + word.end);
            let span = self.b.byte_span(&span);
            // `#define KIT_BEGIN namespace kit {`: what stands at the top behind the macro is in the namespace.
            if text[..word.start].trim_end().ends_with("namespace") && text[word.end..].trim_start().starts_with('{') {
                self.hidden_space(node, name, span);
            } else {
                self.b.push_use(name, span, place, usage);
            }
        }
    }

    /// Declares a namespace that a macro opens. Nobody knows where it ends, so what it holds is only likely.
    fn hidden_space(&mut self, body: Node, name: NameId, span: Span) {
        let around = self.b.stand_in(Builder::module_scope());
        let flags = Flags::PART | Flags::UNLISTED | Flags::OUTLINE_HIDDEN | marks::UNUSUAL;
        let decl = self.b.declare_at(body, name, DeclKind::Namespace, flags, Builder::module_scope(), ROOT_PATH);
        let note = self.b.declare_at(body, name, DeclKind::Variable, flags | Flags::MEMBER, Builder::module_scope(), HIDDEN);
        // The token holds the whole body.
        for own in [decl, note] {
            self.b.facts.decls[own].span = span;
        }
        for own in self.b.facts.uses.as_mut_slice().iter_mut().rev().take(2) {
            own.span = span;
        }
        // The token declares one thing.
        if let Some(own) = self.b.facts.uses.as_mut_slice().last_mut() {
            (own.place, own.usage) = (Place::Hint(None), Usage::Read);
        }
        let (path, top) = (of_values(self.b.facts.decls[decl].path), self.b.term(Term::Space(ROOT_PATH)));
        self.hidden.push(path);
        self.b.base(path, BaseKind::Embeds, top, Some(span));
        self.b.stand_in(around);
    }

    fn directive(&mut self, node: Node) {
        let is_undef = node.child_by_field_name("directive").is_some_and(|word| self.b.text(word).ends_with("undef"));
        let place = if is_undef { Place::Member(self.macros) } else { Place::Hint(None) };
        if let Some(rest) = node.child_by_field_name("argument") {
            self.words(rest, place);
            if is_undef {
                self.undefine(self.b.text(rest).trim(), self.b.span(node).end);
            }
        }
    }

    fn undefine(&mut self, name: &str, end: u32) {
        let all = self.defined.remove(&Name::new(name)).unwrap_or_default();
        self.join_arms(Name::new(name), &all);
        for Defined { decl, .. } in all {
            let decl = &mut self.b.facts.decls[decl];
            let is_same_arm = self.state.until.is_none_or(|until| decl.visible_from == until);
            if is_same_arm {
                decl.visible_from = end;
            }
            decl.flags |= if is_same_arm { marks::UNDONE } else { marks::CHOSEN };
        }
    }

    /// Definitions of a macro of which each build reads one are one thing.
    fn join_arms(&mut self, name: Name, all: &[Defined]) {
        let kind = |own: &Defined| self.b.facts.decls[own.decl].kind;
        let mut pairs = (1..all.len()).flat_map(|later| all[..later].iter().map(move |own| (own, later)));
        let is_one = (2..=MOST_DEFINED).contains(&all.len())
            && pairs.all(|(own, later)| kind(own) == kind(&all[later]) && own.excludes(&all[later], name));
        if !is_one {
            return;
        }
        let is_told = all.iter().flat_map(|own| &own.arms).all(|arm| arm.is_told);
        for own in all {
            let flags = &mut self.b.facts.decls[own.decl].flags;
            *flags |= Flags::VARIANT;
            if is_told {
                *flags |= marks::FIXED;
            }
        }
    }

    /// One arm of an `#if`, and the ones behind it. The rules read all of them.
    fn arm(&mut self, node: Node) {
        let (around, name) = (self.state, node.child_by_field_name("name"));
        let condition = name.or(node.child_by_field_name("condition"));
        let mut holds = condition.and_then(|condition| self.holds(condition));
        let is_not = has_word(node, "#ifndef") || has_word(node, "#elifndef");
        if let Some(name) = name {
            holds = self.is_defined(name).map(|is_defined| is_not != is_defined);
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
        let is_alone = node.child_by_field_name("alternative").is_none();
        let is_linkage = is_alone && condition.is_some_and(|condition| self.b.text(condition).contains("__cplusplus"));
        // `#ifndef isnan` around `#define isnan(x) (x != x)` asks if a library has it.
        let has_value = first.is_some_and(|first| parts(first).count() > 1);
        let is_own = !has_value || name.is_some_and(|name| is_loud(self.b.text(name)));
        let is_guard = is_not && is_own && first.is_some_and(is_same);
        // `#if 1` and `#if 0` choose nothing.
        let is_number = condition.is_some_and(|condition| condition.kind() == "number_literal");
        // Neither does `#ifdef SIZE` behind `#define SIZE 3`.
        let is_told_here = name.is_some_and(|name| self.is_defined_here(name));
        let is_in = |is_first| holds == Some(is_first) && (is_number || is_told_here);
        let written = condition.map(|condition| Condition::Is(self.b.text(condition).into()));
        let written = if is_not { written.map(|written| Condition::Not(vec![written])) } else { written };
        let outside = self.condition.clone();
        // `#ifndef KIT_SIZE`, `#if !defined(KIT_SIZE)`, and what stands behind the `#else` of an `#ifdef KIT_SIZE`.
        let is_free = |node: Node| node.kind() == "unary_expression" && has_word(node, "!");
        let asked = name.or(condition.filter(|node| is_free(*node)).and_then(|node| node.child_by_field_name("argument")).and_then(first_part));
        let asked = asked.filter(|asked| asked.kind() == "identifier").map(|asked| Name::new(self.b.text(asked)));
        let is_asked_free = name.is_none() || is_not;
        let is_first = !node.kind().starts_with("preproc_elif");
        if is_first {
            self.arms.push(Arm { chain: self.b.span(node).start, nth: 0, free: None, is_told: true });
        }
        let is_told = is_guard || condition.is_some_and(|condition| is_told_by_compiler(self.b.text(condition), self.is_c));
        if let Some(arm) = self.arms.last_mut() {
            (arm.free, arm.is_told) = (asked.filter(|_| is_asked_free), arm.is_told && is_told);
        }
        // The file itself, which can start here, does not stand under the condition.
        self.stands_under(self.b.span(node).start + 1, written.clone());
        if !is_linkage {
            let end = node.child_by_field_name("alternative").map_or(self.b.span(node).end, |next| self.b.span(next).start);
            (self.state.until, self.state.since) = (Some(end), self.b.span(node).start);
            self.state.is_chosen |= !is_guard && !is_in(true);
            self.state.is_unusual |= !is_guard && holds == Some(false);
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
                self.state = State { is_chosen: around.is_chosen || !is_in(false), is_unusual, until, since: self.b.span(part).start, ..around };
            }
            if let Some(arm) = self.arms.last_mut() {
                (arm.nth, arm.free) = (arm.nth + 1, asked.filter(|_| !is_asked_free));
            }
            if part.kind() == "preproc_else" {
                let other = match &written {
                    Some(Condition::Not(each)) => each.first().cloned(),
                    written => written.clone().map(|written| Condition::Not(vec![written])),
                };
                self.stands_under(self.b.span(part).start, other);
                self.children(part);
            } else {
                self.arm(part);
            }
        }
        self.stands_under(self.b.span(node).end, outside);
        self.state = around;
        if is_first {
            self.arms.pop();
        }
    }

    /// Takes note of the condition that is in force from a place on.
    fn stands_under(&mut self, from: u32, condition: Option<Condition>) {
        self.b.facts.conditions.push((from, condition.clone()));
        self.condition = condition;
    }

    /// Whether the usual build has a macro at the current place, as far as the file itself says.
    fn is_defined(&self, name: Node) -> Option<bool> {
        let name = self.b.text(name);
        let is_usual = |own: &Defined| !marks::unusual(self.b.facts.decls[own.decl].flags);
        let is_own = || self.defined.get(&Name::new(name)).is_some_and(|all| all.iter().any(is_usual));
        // Some builds check their assertions, and others do not.
        (name != "NDEBUG").then(|| is_predefined(name, self.is_c) || is_own())
    }

    /// Whether each build has read a definition of the macro in the file itself.
    fn is_defined_here(&self, name: Node) -> bool {
        let is_sure = |own: &Defined| !marks::chosen(self.b.facts.decls[own.decl].flags);
        self.defined.get(&Name::new(self.b.text(name))).is_some_and(|all| all.iter().any(is_sure))
    }

    /// Whether a condition holds in the usual build, if its form says so.
    fn holds(&self, node: Node) -> Option<bool> {
        let field = |name| node.child_by_field_name(name);
        match node.kind() {
            "number_literal" => Some(self.b.text(node) != "0"),
            "preproc_defined" => first_part(node).and_then(|name| self.is_defined(name)),
            // An old compiler is not the usual one.
            "binary_expression" if has_word(node, "<") || has_word(node, "<=") => Some(false),
            "binary_expression" if has_word(node, ">") || has_word(node, ">=") => Some(true),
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
        // A module keeps what it does not export to itself.
        if self.module.is_some() && !self.state.is_exported && self.owner.is_none() {
            flags |= Flags::PRIVATE;
        }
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
            let decl = self.b.declare(name, DeclKind::Namespace, self.marks() | Flags::PART);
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
        // `using enum Kind;` opens one like a namespace.
        let is_space = has_word(node, "namespace") || has_word(node, "enum");
        let usage = match is_space {
            true => Usage::Qualifier,
            // Another template can stand in for the class: `using Shelf<Row>::size;`.
            false if self.b.text(path).contains('<') => Usage::Perhaps,
            // `using Box::Box;` means the constructors.
            false if self.b.text(path).rsplit_once("::").is_some_and(|(of, name)| of.rsplit("::").next() == Some(name)) => Usage::Perhaps,
            false => Usage::Read,
        };
        let term = self.path(path, None, usage);
        let scope = self.b.scope();
        let around = if matches!(self.b.facts.scopes[scope].kind, ScopeKind::Block | ScopeKind::Function) {
            self.opened_in(scope)
        } else {
            of_values(self.b.container())
        };
        if is_space && around == ROOT_PATH && self.b.text(path).split("::").next() != Some("std") {
            let names = self.b.text(path).split("::").map(|name| Name::new(name.trim()));
            self.spaces.push(names.filter(|name| *name != Name::new("")).fold(ROOT_PATH, path_of));
        }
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

/// The words of a text for the preprocessor, without the `#` that stands in front of one.
fn words_of(text: &str) -> impl Iterator<Item = Range<usize>> + use<'_> {
    words(text).map(|word| word.start + usize::from(text[word.start..].starts_with('#'))..word.end)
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
