//! Expression fragments only, not macro expansion. Parse a delimited list in its
//! own tree, at the source byte offsets of its tokens, and keep the lexical scope.

use super::*;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;
use tree_sitter::Point;

impl Rust<'_, '_> {
    pub(super) fn invocation(&mut self, node: Node) {
        let word = field(node, "macro").filter(|n| n.kind() == "identifier");
        self.b.add_name(word, Place::Bare, Usage::Qualifier);
        let Some(tokens) = child(node, "token_tree") else { return };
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
        let start = self.b.facts.uses.len();
        for arg in parts(args) {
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
        // The fragment gives navigation evidence, not permission to edit macro text.
        for index in start..self.b.facts.uses.len() {
            let name = self.b.facts.uses[UseId::new(index)].name;
            self.b.facts.documented.push((name, false));
        }
        self.in_fragment = false;
        true
    }

    // These words may read bindings, but they cannot introduce them. Say so
    // explicitly so a name in a message cannot hide an earlier declaration.
    pub(super) fn captures(&mut self, node: Node) {
        let text = self.b.text(node);
        if text.contains('{') {
            for word in spelling::words(text) {
                let name = self.b.name(&text[word.clone()]);
                let span = self.b.byte_span(&(node.start_byte() + word.start..node.start_byte() + word.end));
                self.b.push_use(name, span, Place::Unplaced, Usage::Perhaps);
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
