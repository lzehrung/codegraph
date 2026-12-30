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
        let name = word.map(|node| self.b.text(node)).unwrap_or_default();
        let standard = matches!(name, "vec" | "assert" | "assert_eq" | "assert_ne" | "debug_assert"
            | "debug_assert_eq" | "debug_assert_ne" | "panic" | "format" | "println" | "print" | "eprintln"
            | "write" | "writeln" | "dbg" | "matches") && self.b.declaring_scope(name).is_none();
        if standard {
            if !self.arguments(name, tokens) { self.opaque(tokens); }
            return;
        }

        // Whatever the expansion does, names in an argument can still be
        // useful for reading. Nothing here proves an edge or a safe edit.
        let start = self.b.facts.uses.len();
        let declarations = self.b.facts.decls.len();
        self.b.enter(ScopeKind::Block, self.b.span(tokens));
        if !self.arguments("", tokens) {
            self.hints(tokens, 0);
        }
        self.b.leave();
        for decl in &mut self.b.facts.decls.as_mut_slice()[declarations..] {
            decl.flags |= Flags::UNLISTED | Flags::OPEN_USES;
        }
        for each in &mut self.b.facts.uses.as_mut_slice()[start..] {
            each.tentative = true;
            if matches!(each.place, Place::Key(_)) || each.usage == Usage::Qualifier {
                each.place = Place::Unplaced;
                each.usage = Usage::Perhaps;
            }
        }
    }

    // When the arguments are not expressions, a bare word can still
    // read a name. Punctuation distinguishes labels and metavariables.
    fn hints(&mut self, tokens: Node, depth: u8) {
        if depth >= 64 { return self.opaque(tokens); }
        for token in parts(tokens) {
            if token.kind() == "token_tree" {
                self.hints(token, depth + 1);
            } else if token.kind() == "identifier"
                && !token.prev_sibling().is_some_and(|p| matches!(p.kind(), "$" | "." | "::"))
                && !token.next_sibling().is_some_and(|p| matches!(p.kind(), "=>" | ":" | "!"))
            {
                self.b.add_use(token, Place::Bare, Usage::Read);
            } else {
                self.opaque(token);
            }
        }
    }

    fn arguments(&mut self, name: &str, tokens: Node) -> bool {
        let array = name == "vec";
        // Bound both the stack and how often the same bytes can be reparsed.
        if self.fragments >= 3 || tokens.has_error() {
            return false;
        }
        let Some(grammar) = language_for_id("rust") else { return false };
        let text = self.b.text(tokens);
        let Some(inside) = text.get(1..text.len().saturating_sub(1)) else { return false };
        let (before, mut fragment) = match name {
            "matches" => ("match ", format!("match {inside}")),
            "vec" => ("[", format!("[{inside}];")),
            _ => ("f(", format!("f({inside});")),
        };
        if name == "matches" {
            // A top-level comma becomes the opening brace at the same byte.
            let mut cursor = tokens.walk();
            let mut commas = tokens.children(&mut cursor).filter(|p| p.kind() == ",");
            let index = |comma: Node| before.len() + comma.start_byte() - tokens.start_byte() - 1;
            let Some(split) = commas.next().map(index) else { return false };
            fragment.replace_range(split..split + 1, "{");
            if let Some(last) = commas.next() { fragment.replace_range(index(last)..index(last) + 1, " "); }
            fragment.push_str(" => () }");
        }
        let Ok(tree) = parse_source(&fragment, "rust", &grammar) else { return false };
        let offset = tokens.start_byte() + 1 - before.len();
        let root = tree.root_node_with_offset(offset, Point::new(0, offset));
        if root.has_error() || !shallow(root, name.is_empty()) { return false; }
        let Some(expr) = first_part(root).and_then(first_part) else { return false };
        if name == "matches" {
            let arm = field(expr, "body").and_then(first_part);
            let Some(pattern) = arm.and_then(|a| field(a, "pattern")) else { return false };
            let Some(head) = first_part(pattern) else { return false };
            self.fragments += 1;
            self.field(expr, "value");
            self.b.enter(ScopeKind::Block, self.b.span(pattern));
            self.pattern(pattern, self.b.span(head).end, Flags::default());
            self.b.leave();
            self.fragments -= 1;
            return true;
        }
        let args = if array { Some(expr) } else { field(expr, "arguments") };
        let Some(args) = args else { return false };
        self.fragments += 1;
        let format = match name {
            "" | "vec" | "dbg" => None,
            "write" | "writeln" | "assert" | "debug_assert" => Some(1),
            "assert_eq" | "assert_ne" | "debug_assert_eq" | "debug_assert_ne" => Some(2),
            _ => Some(0),
        };
        let named = parts(args).any(|arg| arg.kind() == "assignment_expression");
        for (index, arg) in parts(args).enumerate() {
            if Some(index) == format && !named && matches!(arg.kind(), "string_literal" | "raw_string_literal") {
                self.words(arg, true);
                continue;
            }
            if arg.kind() == "assignment_expression" && !array && !name.is_empty() {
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
        self.fragments -= 1;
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
fn shallow(root: Node, tentative: bool) -> bool {
    let mut cursor = root.walk();
    loop {
        if tentative {
            let kind = cursor.node().kind();
            // Constants and statics shadow outer bindings inside a block.
            // Other items and imports could publish names outside the fragment.
            let publishes = item(kind).is_some() && !matches!(kind, "const_item" | "static_item");
            if publishes || matches!(kind, "impl_item" | "use_declaration" | "extern_crate_declaration") {
                return false;
            }
        }
        if cursor.goto_first_child() {
            if cursor.depth() > 64 { return false; }
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() { return true; }
        }
    }
}
