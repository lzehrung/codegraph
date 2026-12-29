//! Expression fragments only, not macro expansion. Parse a delimited list in its
//! own tree, at the source byte offsets of its tokens, and keep the lexical scope.

use super::*;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;
use tree_sitter::Point;

impl Rust<'_, '_> {
    pub(super) fn invocation(&mut self, node: Node) {
        let word = field(node, "macro").and_then(|path| {
            if path.kind() == "identifier" {
                self.b.add_use(path, Place::Bare, Usage::Qualifier);
                return Some(path);
            }
            self.node(path);
            let owner = field(path, "path")?;
            (self.b.text(owner) == "std" && self.b.declaring_scope("std").is_none())
                .then(|| name(path)).flatten()
        });
        let Some(tokens) = child(node, "token_tree") else { return };
        // On failure, equality assertions print both operands through Debug.
        if word.is_some_and(|id| matches!(self.b.text(id), "dbg" | "assert_eq" | "assert_ne" | "debug_assert_eq" | "debug_assert_ne")) {
            self.b.facts.derived.push(Builder::unknown());
        }
        if !word.is_some_and(|id| self.arguments(self.b.text(id), tokens)) {
            self.opaque(tokens);
        }
    }

    fn arguments(&mut self, name: &str, tokens: Node) -> bool {
        let array = match name {
            "vec" => true,
            "assert" | "assert_eq" | "assert_ne" | "debug_assert" | "panic" | "format"
            | "println" | "print" | "eprintln" | "write" | "writeln" => false,
            _ => return false,
        };
        if self.in_fragment || tokens.has_error() || self.b.declaring_scope(name).is_some() {
            return false;
        }
        let Some(grammar) = language_for_id("rust") else { return false };
        let text = self.b.text(tokens);
        let Some(inside) = text.get(1..text.len().saturating_sub(1)) else { return false };
        let (before, after) = if array { ("[", "];") } else { ("f(", ");") };
        let fragment = format!("{before}{inside}{after}");
        let Ok(tree) = parse_source(&fragment, "rust", &grammar) else { return false };
        let offset = tokens.start_byte() + 1 - before.len();
        let root = tree.root_node_with_offset(offset, Point::new(0, offset));
        if root.has_error() || !shallow(root) { return false; }
        let Some(expr) = first_part(root).and_then(first_part) else { return false };
        let args = if array { Some(expr) } else { field(expr, "arguments") };
        let Some(args) = args else { return false };
        self.in_fragment = true;
        let format = match name {
            "vec" => None,
            "write" | "writeln" | "assert" | "debug_assert" => Some(1),
            "assert_eq" | "assert_ne" => Some(2),
            _ => Some(0),
        };
        let named = parts(args).any(|arg| arg.kind() == "assignment_expression");
        for (index, arg) in parts(args).enumerate() {
            if Some(index) == format && !named && matches!(arg.kind(), "string_literal" | "raw_string_literal") {
                self.words(arg, true);
                continue;
            }
            if arg.kind() == "assignment_expression" && !array {
                // A named format argument is a label here, not a write to a same-named local.
                if let Some(left) = field(arg, "left") {
                    if left.kind() == "identifier" {
                        self.b.add_use(left, Place::Unplaced, Usage::Perhaps);
                    } else {
                        self.opaque(left);
                    }
                }
                self.field(arg, "right");
            } else {
                self.node(arg);
            }
        }
        self.in_fragment = false;
        true
    }

    // These words may read bindings, but they cannot introduce them. Say so
    // explicitly so a name in a message cannot hide an earlier declaration.
    pub(super) fn captures(&mut self, node: Node) {
        self.words(node, false);
    }

    fn words(&mut self, node: Node, format: bool) {
        // Do not account for a raw literal's r# prefix or quote delimiters as names.
        for content in parts(node).filter(|part| part.kind() == "string_content") {
            self.content_words(content, format);
        }
    }

    fn content_words(&mut self, node: Node, format: bool) {
        let text = self.b.text(node);
        if format && text.contains("?") && text.contains('{') {
            self.b.facts.derived.push(Builder::unknown());
        }
        if text.contains('{') {
            for mut word in spelling::words(text) {
                // Rust's width$ and precision$ exclude the dollar from the name.
                if text[word.clone()].ends_with('$') {
                    word.end -= 1;
                    if word.is_empty() { continue; }
                }
                let name = self.b.name(&text[word.clone()]);
                let span = self.b.byte_span(&(node.start_byte() + word.start..node.start_byte() + word.end));
                let before = &text[..word.start];
                let plain = format && before.ends_with('{') && !before.ends_with("{{")
                    && text[word.end..].starts_with('}');
                if plain {
                    self.b.push_use(name, span, Place::Bare, Usage::Read);
                } else {
                    self.b.push_use(name, span, Place::Unplaced, Usage::Perhaps);
                }
            }
        }
    }
}

// The original grammar bounds the depth of token trees, not of expressions inside them.
fn shallow(root: Node) -> bool {
    let mut cursor = root.walk();
    loop {
        if cursor.goto_first_child() {
            if cursor.depth() > 64 { return false; }
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() { return true; }
        }
    }
}
