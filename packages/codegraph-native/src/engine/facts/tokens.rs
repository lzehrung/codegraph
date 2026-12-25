//! Accounts for every name in a text, whatever the language rules made of it.
//!
//! The rules say what a name is used for. This walk does not know them: it goes over every token of the tree and over
//! the text that the parser could not place, and each name that no rule takes later becomes a use without a place. So a
//! form that nobody thought of is an open question about the names in it, never a silent gap.

use std::ops::Range;
use std::sync::OnceLock;

use tree_sitter::Node;

use super::builder::{parts, Builder};
use super::docs::{Docs, Run};
use super::spelling::{canonical, starts_word, words};
use super::*;

/// The nesting the TypeScript side accepts too (`DEFAULT_MAX_PROJECTED_DEPTH`). The rules follow the nesting of the
/// source, and terms and shapes nest no deeper than the source does, so this bounds the stack of all of them.
const MAX_DEPTH: usize = crate::projection::DEFAULT_MAX_PROJECTED_DEPTH as usize;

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

/// What the walk has to know about a kind of node, combined with `|`.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Kind(u8);

impl Kind {
    /// A token of the kind can be a name.
    const NAME: Self = Self(1);
    const STRING: Self = Self(1 << 1);
    const COMMENT: Self = Self(1 << 2);
    /// A name whose documentation stands before the node around it.
    const OF_PARENT: Self = Self(1 << 3);
    /// A part of a statement, before which the documentation stands.
    const DECLARATOR: Self = Self(1 << 4);
    /// A statement around the documented one.
    const EXPORT: Self = Self(1 << 5);

    fn has(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }

    fn of(kind: &str, is_named: bool, family: Family) -> Self {
        let own = match kind {
            "string" | "template_string" | "template_literal_type" => Self::STRING,
            "identifier" | "type_identifier" | "property_identifier" => Self::OF_PARENT,
            "variable_declarator" => Self::DECLARATOR,
            "export_statement" => Self::EXPORT,
            _ if kind.contains("comment") => Self::COMMENT,
            _ => Self::default(),
        };
        let is_reserved = family == Family::Ecma && RESERVED_LITERALS.contains(&kind);
        let is_name = is_named && !NOT_NAMES.contains(&kind) && !is_reserved;
        Self(own.0 | if is_name { Self::NAME.0 } else { 0 })
    }
}

/// The kinds of a grammar by their number.
pub(crate) fn kinds_of(grammar: &tree_sitter::Language, family: Family) -> Box<[Kind]> {
    let kind = |id| Kind::of(grammar.node_kind_for_id(id).unwrap_or_default(), grammar.node_kind_is_named(id), family);
    (0..grammar.node_kind_count() as u16).map(kind).collect()
}

/// [`kinds_of`] for a language of the engine, worked out once.
pub(super) fn known_kinds(language: Language, grammar: &tree_sitter::Language) -> &'static [Kind] {
    static KINDS: [OnceLock<Box<[Kind]>>; 4] = [const { OnceLock::new() }; 4];
    KINDS[language as usize].get_or_init(|| kinds_of(grammar, language.family()))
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

/// What a walk over a text finds before any rule reads it.
pub(crate) struct Tokens {
    /// The names, in source order.
    names: Vec<Range<usize>>,
    /// The outermost ranges that the parser could not read.
    errors: Vec<Range<usize>>,
    docs: Docs,
}

impl Tokens {
    /// Goes over the whole tree without recursion, and refuses one that is too deep for the rules.
    pub(crate) fn of_tree(root: Node, source: &str, kinds: &[Kind]) -> Result<Self, LowerError> {
        let found = Self { names: Vec::new(), errors: Vec::new(), docs: Docs::default() };
        let mut walk = Walk { source, kinds, around: Vec::new(), found };
        walk.run(root)?;
        Ok(walk.found)
    }

    /// Takes every word for a name, because nothing is known about the syntax.
    pub(super) fn of_text(source: &str) -> Self {
        let errors = std::iter::once(0..source.len()).collect();
        Self { names: words(source).collect(), errors, docs: Docs::default() }
    }
}

/// A node whose children the walk is reading.
struct Level<'t> {
    node: Node<'t>,
    kind: Kind,
    /// The comments directly before the node.
    before: Option<Run>,
    /// The comments read last among its children, until another named child follows.
    run: Option<Run>,
    /// The row where its last child ended.
    row: Option<usize>,
}

/// The walk keeps the nodes around the current one, because asking a node for its parent searches the tree from the
/// root.
struct Walk<'s, 't> {
    source: &'s str,
    kinds: &'s [Kind],
    around: Vec<Level<'t>>,
    found: Tokens,
}

impl<'t> Walk<'_, 't> {
    fn run(&mut self, root: Node<'t>) -> Result<(), LowerError> {
        let mut cursor = root.walk();
        // Bytes that some token covers, and the end of the broken range around the current one.
        let (mut covered, mut broken) = (root.start_byte(), 0);
        loop {
            let node = cursor.node();
            let kind = self.kinds.get(usize::from(node.kind_id())).copied().unwrap_or_default();
            let before = self.comments_before(node, kind);
            if node.is_error() || node.is_missing() {
                if node.start_byte() >= broken {
                    self.found.errors.push(node.byte_range());
                }
                broken = broken.max(node.end_byte());
            }
            let name = if kind.has(Kind::STRING) { quoted(node).filter(|_| self.is_name(node)) } else { None };
            if name.is_none() && cursor.goto_first_child() {
                self.around.push(Level { node, kind, before, run: None, row: None });
                if self.around.len() > MAX_DEPTH {
                    return Err(LowerError::TooDeep);
                }
                continue;
            }
            self.text(covered..node.start_byte());
            if name.is_some() || kind.has(Kind::NAME) {
                self.document(node, kind, before);
            }
            match name {
                Some(name) => self.found.names.push(name),
                None => self.token(node, kind, node.start_byte() < broken),
            }
            covered = covered.max(node.end_byte());
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    self.text(covered..root.end_byte());
                    return Ok(());
                }
                self.around.pop();
            }
        }
    }

    /// Takes note of the next child of the innermost node, and returns the comments directly before it.
    fn comments_before(&mut self, child: Node, kind: Kind) -> Option<Run> {
        let level = self.around.last_mut()?;
        let mut before = None;
        if kind.has(Kind::COMMENT) {
            level.run = Some(self.found.docs.extend(level.run, child, level.row));
        } else if child.is_named() {
            before = level.run.take();
        }
        level.row = Some(child.end_position().row);
        before
    }

    /// Connects a name with the comments before the declaration that it would name.
    fn document(&mut self, name: Node, kind: Kind, before: Option<Run>) {
        let kind_at = |at: usize| self.around.get(at).map_or(kind, |level| level.kind);
        let mut target = self.around.len();
        if kind.has(Kind::OF_PARENT) {
            target = target.saturating_sub(1);
        }
        if target > 0 && kind_at(target).has(Kind::DECLARATOR) {
            target -= 1;
        }
        if target > 0 && kind_at(target - 1).has(Kind::EXPORT) {
            target -= 1;
        }
        let (before, declaration) = self.around.get(target).map_or((before, name), |each| (each.before, each.node));
        if let Some(run) = before {
            self.found.docs.attach(name.start_byte(), run, declaration.start_position().row);
        }
    }

    /// Whether a string stands where a name can stand: `object["name"]`, `{ "name": value }`, `Type["name"]`.
    fn is_name(&self, string: Node) -> bool {
        let mut around = self.around.iter().rev().map(|level| level.node);
        let Some(parent) = around.next() else { return false };
        match parent.kind() {
            "subscript_expression" => parent.child_by_field_name("index") == Some(string),
            "pair" | "pair_pattern" => parent.child_by_field_name("key") == Some(string),
            "computed_property_name" | "enum_body" | "import_specifier" | "export_specifier" | "namespace_export" => {
                true
            }
            "method_definition"
            | "method_signature"
            | "abstract_method_signature"
            | "public_field_definition"
            | "property_signature"
            | "enum_assignment" => parent.child_by_field_name("name") == Some(string),
            "field_definition" => parent.child_by_field_name("property") == Some(string),
            "literal_type" => {
                let outer = around.next().filter(|outer| outer.kind() == "lookup_type");
                outer.is_some_and(|outer| parts(outer).first() != Some(&parent))
            }
            _ => false,
        }
    }

    fn token(&mut self, node: Node, kind: Kind, is_broken: bool) {
        if node.is_error() || is_broken && !node.is_named() {
            // Even a keyword can be a name here, because the parser had to guess.
            return self.text(node.byte_range());
        }
        // `undefined` in a type is a type of the language.
        let is_literal = || {
            let parent = self.around.last().map(|level| level.node.kind());
            node.kind() == "undefined" && parent == Some("literal_type")
        };
        if kind.has(Kind::NAME) && self.source[node.byte_range()].starts_with(starts_word) && !is_literal() {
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
    is_spaced: bool,
}

impl Builder<'_> {
    /// Reads one tree. The rules take the names they know, and every other name that the walk found becomes a use
    /// without a role.
    pub(crate) fn read_tree(&mut self, tokens: Tokens, rules: impl FnOnce(&mut Self)) {
        let Tokens { names, errors, docs } = tokens;
        self.docs = docs;
        rules(self);
        debug_assert!(self.facts.uses.as_slice().is_sorted_by_key(|each| (each.span.start, each.span.end)));
        for error in errors {
            let span = self.byte_span(&error);
            self.facts.errors.push(span);
        }
        let mut open = Vec::new();
        // The first recorded use that does not stand before the current name.
        let mut next = 0;
        for range in names {
            let span = self.byte_span(&range);
            let is_spaced = self.source[..range.start].ends_with([' ', '\t']);
            while self.facts.uses.as_slice().get(next).is_some_and(|each| each.span.start < span.start) {
                next += 1;
            }
            match self.facts.uses.as_mut_slice().get_mut(next).filter(|each| each.span.start == span.start) {
                Some(first) => first.is_spaced = is_spaced,
                None => open.push(Open { span, name: self.name(&canonical(&self.source[range])), is_spaced }),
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
    let mut add = |facts: &mut FileFacts, Open { span, name, is_spaced }: Open| {
        while let Some((_, started)) = starts.next_if(|(start, _)| *start <= span.start) {
            scope = ScopeId::new(started);
        }
        while let (false, Some(parent)) = (facts.scopes[scope].span.contains(span), facts.scopes[scope].parent) {
            scope = parent;
        }
        let (place, usage, lexical, opened) = (Place::Unplaced, Usage::Read, Lexical::Free, None);
        facts.uses.push(Use { name, span, scope, place, usage, lexical, opened, is_spaced });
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
