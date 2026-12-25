//! Accounts for every name in a text, whatever the language rules made of it.
//!
//! The rules say what a name is used for. This walk does not know them: it goes over every token of the tree and over
//! the text that the parser could not place, and each name that no rule takes later becomes a use without a place. So a
//! form that nobody thought of is an open question about the names in it, never a silent gap.

use std::ops::Range;
use std::sync::OnceLock;

use tree_sitter::Node;

use super::builder::{parts, Builder};
use super::spelling::{canonical, starts_word, words};
use super::*;

/// The nesting the TypeScript side accepts too (`DEFAULT_MAX_PROJECTED_DEPTH`). The rules follow the nesting of the
/// source, and terms and shapes nest no deeper than the source does, so this bounds the stack of all of them.
const MAX_DEPTH: u32 = crate::projection::DEFAULT_MAX_PROJECTED_DEPTH;

/// Tokens with a kind of their own that spell no name. Every other named token is taken for one.
const NOT_NAMES: [&str; 33] = [
    "accessibility_modifier",
    "comment",
    "debugger_statement",
    "dot",
    "empty_statement",
    "escape_sequence",
    "existential_type",
    "fallthrough_statement",
    "float_literal",
    "hash_bang_line",
    "html_character_reference",
    "html_comment",
    "imaginary_literal",
    "import",
    "int_literal",
    "interpreted_string_literal",
    "interpreted_string_literal_content",
    "jsx_text",
    "null",
    "number",
    "optional_chain",
    "override_modifier",
    "predefined_type",
    "raw_string_literal",
    "raw_string_literal_content",
    "regex_flags",
    "regex_pattern",
    "rune_literal",
    "string_fragment",
    "super",
    "template_string",
    "this",
    "this_type",
];

/// ECMAScript reserves these words. In Go they are names like any other, and a program can declare them again.
const RESERVED_LITERALS: [&str; 2] = ["false", "true"];

/// By kind number of the grammar, whether a token of the kind can be a name.
pub(crate) fn names_of(grammar: &tree_sitter::Language, family: Family) -> Box<[bool]> {
    let is_name = |kind: u16| {
        let name = grammar.node_kind_for_id(kind).unwrap_or_default();
        let is_reserved = family == Family::Ecma && RESERVED_LITERALS.contains(&name);
        grammar.node_kind_is_named(kind) && !NOT_NAMES.contains(&name) && !is_reserved
    };
    (0..grammar.node_kind_count() as u16).map(is_name).collect()
}

/// [`names_of`] for a language of the engine, worked out once.
pub(super) fn name_kinds(language: Language, grammar: &tree_sitter::Language) -> &'static [bool] {
    static KINDS: [OnceLock<Box<[bool]>>; 4] = [const { OnceLock::new() }; 4];
    KINDS[language as usize].get_or_init(|| names_of(grammar, language.family()))
}

/// Whether a string stands where a name can stand: `object["name"]`, `{ "name": value }`, `Type["name"]`.
fn is_name_string(string: Node) -> bool {
    let Some(parent) = string.parent() else { return false };
    match parent.kind() {
        "subscript_expression" => parent.child_by_field_name("index") == Some(string),
        "pair" | "pair_pattern" => parent.child_by_field_name("key") == Some(string),
        "computed_property_name" | "enum_body" | "import_specifier" | "export_specifier" | "namespace_export" => true,
        "method_definition"
        | "method_signature"
        | "abstract_method_signature"
        | "public_field_definition"
        | "property_signature"
        | "enum_assignment" => parent.child_by_field_name("name") == Some(string),
        "field_definition" => parent.child_by_field_name("property") == Some(string),
        "literal_type" => {
            parent.parent().is_some_and(|outer| outer.kind() == "lookup_type" && parts(outer).first() != Some(&parent))
        }
        _ => false,
    }
}

/// The bytes between the quotes of a string without holes, or nothing for another node.
pub(super) fn quoted(node: Node) -> Option<Range<usize>> {
    let is_whole = match node.kind() {
        "string" => true,
        "template_string" | "template_literal_type" => {
            parts(node).iter().all(|part| matches!(part.kind(), "string_fragment" | "escape_sequence"))
        }
        _ => false,
    };
    (is_whole && node.end_byte() >= node.start_byte() + 2).then(|| node.start_byte() + 1..node.end_byte() - 1)
}

/// The names of a text, found before any rule reads it.
pub(crate) struct Tokens {
    /// In source order.
    names: Vec<Range<usize>>,
    /// The outermost ranges that the parser could not read.
    errors: Vec<Range<usize>>,
}

impl Tokens {
    /// Goes over the whole tree without recursion, and refuses one that is too deep for the rules.
    pub(crate) fn of_tree(root: Node, source: &str, name_kinds: &[bool]) -> Result<Self, LowerError> {
        let mut walk = Walk { source, name_kinds, found: Self { names: Vec::new(), errors: Vec::new() } };
        walk.run(root)?;
        Ok(walk.found)
    }

    /// Takes every word for a name, because nothing is known about the syntax.
    pub(super) fn of_text(source: &str) -> Self {
        Self { names: words(source).collect(), errors: std::iter::once(0..source.len()).collect() }
    }
}

struct Walk<'s> {
    source: &'s str,
    /// By kind number of the grammar, whether a token of the kind can be a name.
    name_kinds: &'s [bool],
    found: Tokens,
}

impl Walk<'_> {
    fn run(&mut self, root: Node) -> Result<(), LowerError> {
        let mut cursor = root.walk();
        let mut depth = 0;
        // Bytes that some token covers, and the end of the broken range around the current one.
        let (mut covered, mut broken) = (root.start_byte(), 0);
        loop {
            let node = cursor.node();
            if node.is_error() || node.is_missing() {
                if node.start_byte() >= broken {
                    self.found.errors.push(node.byte_range());
                }
                broken = broken.max(node.end_byte());
            }
            let name = quoted(node).filter(|_| is_name_string(node));
            if name.is_none() && cursor.goto_first_child() {
                depth += 1;
                if depth > MAX_DEPTH {
                    return Err(LowerError::TooDeep);
                }
                continue;
            }
            self.text(covered..node.start_byte());
            match name {
                Some(name) => self.found.names.push(name),
                None => self.token(node, node.start_byte() < broken),
            }
            covered = covered.max(node.end_byte());
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    self.text(covered..root.end_byte());
                    return Ok(());
                }
                depth -= 1;
            }
        }
    }

    fn token(&mut self, node: Node, is_broken: bool) {
        let is_name = self.name_kinds.get(usize::from(node.kind_id())).is_some_and(|is_name| *is_name);
        if node.is_error() || is_broken && !node.is_named() {
            // Even a keyword can be a name here, because the parser had to guess.
            return self.text(node.byte_range());
        }
        // `undefined` in a type is a type of the language.
        let is_literal = || node.kind() == "undefined" && node.parent().is_some_and(|up| up.kind() == "literal_type");
        if is_name && self.source[node.byte_range()].starts_with(starts_word) && !is_literal() {
            self.found.names.push(node.byte_range());
        }
    }

    /// Takes every word in text that belongs to no token.
    fn text(&mut self, range: Range<usize>) {
        let text = self.source.get(range.clone()).unwrap_or_default();
        if !text.trim().is_empty() {
            self.found.names.extend(words(text).map(|word| range.start + word.start..range.start + word.end));
        }
    }
}

struct Open {
    span: Span,
    name: NameId,
}

impl Builder<'_> {
    /// Adds the names that no rule took to the uses, and what the parser could not read to the errors.
    pub(crate) fn account(&mut self, tokens: Tokens) {
        debug_assert!(self.facts.uses.as_slice().is_sorted_by_key(|each| (each.span.start, each.span.end)));
        for error in tokens.errors {
            let span = self.byte_span(&error);
            self.facts.errors.push(span);
        }
        let mut open = Vec::new();
        // The first recorded use that does not stand before the current name.
        let mut next = 0;
        for range in tokens.names {
            let span = self.byte_span(&range);
            let uses = self.facts.uses.as_slice();
            while uses.get(next).is_some_and(|each| each.span.start < span.start) {
                next += 1;
            }
            if uses.get(next).is_none_or(|each| each.span.start != span.start) {
                open.push(Open { span, name: self.name(&canonical(&self.source[range])) });
            }
        }
        if !open.is_empty() {
            add_uses(&mut self.facts, open);
        }
    }
}

/// Puts names without a role into their places among the uses, and corrects the numbers that terms refer to.
fn add_uses(facts: &mut FileFacts, open: Vec<Open>) {
    let old = std::mem::take(&mut facts.uses);
    let mut moved = Vec::with_capacity(old.len());
    let mut open = open.into_iter().peekable();
    // The last scope that started before a name leads to the innermost one around it.
    let mut starts: Vec<_> = facts.scopes.iter().map(|(id, each)| (each.span.start, id.index())).collect();
    starts.sort_unstable();
    let mut starts = starts.into_iter().peekable();
    let mut scope = ScopeId::new(0);
    let mut add = |facts: &mut FileFacts, Open { span, name }: Open| {
        while let Some((_, started)) = starts.next_if(|(start, _)| *start <= span.start) {
            scope = ScopeId::new(started);
        }
        while let (false, Some(parent)) = (facts.scopes[scope].span.contains(span), facts.scopes[scope].parent) {
            scope = parent;
        }
        let place = Place::Unplaced;
        facts.uses.push(Use { name, span, scope, place, usage: Usage::Read, lexical: Lexical::Free, opened: None });
    };
    for each in old.into_iter() {
        while let Some(before) = open.next_if(|open| open.span.start < each.span.start) {
            add(facts, before);
        }
        moved.push(facts.uses.push(each));
    }
    for each in open {
        add(facts, each);
    }
    for term in facts.terms.as_mut_slice() {
        if let Term::Name(id) = term {
            *id = moved[id.index()];
        }
    }
}
