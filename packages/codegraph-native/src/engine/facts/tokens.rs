//! Accounts for every name in a text, whatever the language rules made of it.
//!
//! The rules say what a name is used for. This walk does not know them: it goes over every token of the tree and over
//! the text that the parser could not place, and each name that no rule takes later becomes a use without a place. So a
//! form that nobody thought of is an open question about the names in it, never a silent gap.

use std::ops::Range;
use std::sync::OnceLock;

use tree_sitter::Node;

use super::builder::Builder;
use super::docs::{Docs, Run};
use super::spelling::{canonical, starts_word, words};
use super::*;

/// The nesting the TypeScript side accepts too (`DEFAULT_MAX_PROJECTED_DEPTH`). The rules follow the nesting of the
/// source, and terms and shapes nest no deeper than the source does, so this bounds the stack of all of them.
const MAX_DEPTH: usize = crate::projection::DEFAULT_MAX_PROJECTED_DEPTH as usize;

/// What the walk has to know about a kind of node, combined with `|`.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Kind(u16);

impl Kind {
    /// A token of the kind can be a name.
    const NAME: Self = Self(1);
    /// A string, which spells a name in some places.
    pub(crate) const STRING: Self = Self(1 << 1);
    const COMMENT: Self = Self(1 << 2);
    /// A name whose documentation stands before the node around it.
    pub(crate) const OF_PARENT: Self = Self(1 << 3);
    /// A part of a statement, before which the documentation stands.
    pub(crate) const DECLARATOR: Self = Self(1 << 4);
    /// A statement around the documented one.
    pub(crate) const EXPORT: Self = Self(1 << 5);
    /// A token with a kind of its own that spells no name.
    pub(crate) const NO_NAME: Self = Self(1 << 6);
    /// The text between the quotes of a string.
    const TEXT: Self = Self(1 << 7);
    /// An import, whose string is the address of a module.
    const IMPORT: Self = Self(1 << 8);
    /// Gives a value to a name that it can declare: `exports.name = value`.
    pub(crate) const ASSIGNMENT: Self = Self(1 << 9);
    /// A statement around an assignment.
    pub(crate) const STATEMENT: Self = Self(1 << 10);

    fn has(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }

    fn of(kind: &str, is_named: bool, rules: &Rules) -> Self {
        let listed = rules.kinds.iter().filter(|(_, kinds)| kinds.contains(&kind));
        let mut own = listed.fold(Self::default(), |all, (each, _)| Self(all.0 | each.0));
        // The grammars of all languages name these alike.
        let is_text = kind == "string_fragment" || kind.ends_with("string_literal_content");
        let named = [
            (kind.contains("comment"), Self::COMMENT),
            (is_text, Self::TEXT),
            (kind.starts_with("import_"), Self::IMPORT),
        ];
        for (_, each) in named.into_iter().filter(|(is_one, _)| *is_one) {
            own.0 |= each.0;
        }
        if is_named && !own.has(Self::NO_NAME) {
            own.0 |= Self::NAME.0;
        }
        own
    }
}

/// The kinds of a grammar by their number.
pub(crate) fn kinds_of(grammar: &tree_sitter::Language, rules: &Rules) -> Box<[Kind]> {
    let kind = |id| Kind::of(grammar.node_kind_for_id(id).unwrap_or_default(), grammar.node_kind_is_named(id), rules);
    (0..grammar.node_kind_count() as u16).map(kind).collect()
}

/// [`kinds_of`] for a language of the engine, worked out once.
pub(super) fn known_kinds(language: Language, grammar: &tree_sitter::Language) -> &'static [Kind] {
    static KINDS: [OnceLock<Box<[Kind]>>; 4] = [const { OnceLock::new() }; 4];
    KINDS[language as usize].get_or_init(|| kinds_of(grammar, language.rules()))
}

/// What a walk over a text finds before any rule reads it.
pub(crate) struct Tokens {
    /// The names, in source order.
    names: Vec<Range<usize>>,
    /// The names that strings spell, in source order.
    quotes: Vec<Range<usize>>,
    /// The outermost ranges that the parser could not read.
    errors: Vec<Range<usize>>,
    docs: Docs,
}

impl Tokens {
    /// Goes over the whole tree without recursion, and refuses one that is too deep for the rules.
    pub(crate) fn of_tree(root: Node, source: &str, kinds: &[Kind], rules: &Rules) -> Result<Self, LowerError> {
        let found = Self { names: Vec::new(), quotes: Vec::new(), errors: Vec::new(), docs: Docs::default() };
        let mut walk = Walk { source, kinds, rules, around: Vec::new(), found };
        walk.run(root)?;
        Ok(walk.found)
    }

    /// Takes every word for a name, because nothing is known about the syntax.
    pub(super) fn of_text(source: &str) -> Self {
        let errors = std::iter::once(0..source.len()).collect();
        Self { names: words(source).collect(), quotes: Vec::new(), errors, docs: Docs::default() }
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
    rules: &'s Rules,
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
            let name =
                if kind.has(Kind::STRING) { (self.rules.quoted)(node).filter(|_| self.is_name(node)) } else { None };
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
        for around in [Kind::EXPORT, Kind::ASSIGNMENT, Kind::STATEMENT] {
            if target > 0 && kind_at(target - 1).has(around) {
                target -= 1;
            }
        }
        let (before, declaration) = self.around.get(target).map_or((before, name), |each| (each.before, each.node));
        if let Some(run) = before {
            self.found.docs.attach(name.start_byte(), run, declaration.start_position().row);
        }
    }

    fn is_name(&self, node: Node<'t>) -> bool {
        (self.rules.spells_name)(node, &mut self.around.iter().rev().map(|level| level.node))
    }

    fn token(&mut self, node: Node<'t>, kind: Kind, is_broken: bool) {
        if node.is_error() || is_broken && !node.is_named() {
            // Even a keyword can be a name here, because the parser had to guess.
            return self.text(node.byte_range());
        }
        if kind.has(Kind::TEXT) {
            return self.quote(node.byte_range());
        }
        if kind.has(Kind::NAME) && self.source[node.byte_range()].starts_with(starts_word) && self.is_name(node) {
            self.found.names.push(node.byte_range());
        }
    }

    /// Takes the names by which code can look for a member: the whole text of a string, or a field in a Go template.
    fn quote(&mut self, range: Range<usize>) {
        let is_address = |level: &Level| level.kind.has(Kind::IMPORT) || level.kind.has(Kind::EXPORT);
        if self.around.iter().nth_back(1).is_some_and(is_address) {
            return;
        }
        let text = &self.source[range.clone()];
        let is_whole = |word: Range<usize>| {
            let [before, behind] = [range.start - 1, range.end].map(|at| self.source.as_bytes().get(at));
            word == (0..text.len()) && before == behind && matches!(before, Some(b'"' | b'\'' | b'`'))
        };
        if words(text).next().is_some_and(is_whole) {
            return self.found.quotes.push(range);
        }
        for (open, _) in text.match_indices("{{") {
            let action = text[open + 2..].split(['{', '}']).next().unwrap_or_default();
            let start = range.start + open + 2;
            let fields = words(action).filter(|word| action[..word.start].ends_with('.'));
            self.found.quotes.extend(fields.map(|word| start + word.start..start + word.end));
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
        let Tokens { names, quotes, errors, docs } = tokens;
        self.docs = docs;
        rules(self);
        debug_assert!(self.facts.uses.as_slice().is_sorted_by_key(|each| (each.span.start, each.span.end)));
        for error in errors {
            let span = self.byte_span(&error);
            self.facts.errors.push(span);
        }
        for quoted in quotes {
            let span = self.byte_span(&quoted);
            let name = self.name(&self.source[quoted]);
            self.facts.quotes.push((name, span));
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
