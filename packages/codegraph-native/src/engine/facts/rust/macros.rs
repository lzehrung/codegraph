//! Expression fragments only, not macro expansion. Parse a delimited list in its
//! own tree, at the source byte offsets of its tokens, and keep the lexical scope.

use super::*;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;
use tree_sitter::Point;

#[derive(Clone, Copy)]
pub(super) enum Text<'a> {
    Literal,
    Possible,
    Format(&'a std::collections::HashSet<NameId>),
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Tokens {
    Attribute,
    Matcher,
    Replacement,
}

impl Rust<'_, '_> {
    /// Reads the arguments, and gives the value if it is known: `vec![item]`.
    pub(super) fn invocation(&mut self, node: Node) -> TermId {
        let before = self.b.facts.uses.len();
        let word = field(node, "macro").and_then(|path| {
            if path.kind() == "identifier" {
                self.b.add_use(path, Place::Bare, Usage::Qualifier);
                return Some(path);
            }
            let named = self.node(path);
            self.b.set_usage(named, Usage::Qualifier);
            let owner = self.b.text(field(path, "path")?);
            let is_known = matches!(owner, "std" | "core" | "alloc" | "log" | "tracing" | "anyhow");
            (is_known && self.b.declaring_scope(owner).is_none()).then(|| name(path)).flatten()
        });
        let Some(tokens) = child(node, "token_tree") else { return Builder::unknown() };
        let name = word.map(|node| self.b.text(node)).unwrap_or_default();
        let standard = matches!(name, "vec" | "assert" | "assert_eq" | "assert_ne" | "debug_assert"
            | "debug_assert_eq" | "debug_assert_ne" | "panic" | "format" | "println" | "print" | "eprintln"
            | "eprint" | "write" | "writeln" | "dbg" | "matches" | "unreachable" | "todo" | "unimplemented"
            // of `log`, `tracing` and `anyhow`
            | "trace" | "debug" | "info" | "warn" | "error" | "log" | "anyhow" | "bail" | "ensure")
            && self.is_library(name);
        if standard {
            let value = self.arguments(name, tokens);
            if value.is_none() { self.opaque(tokens); }
            return value.unwrap_or_else(Builder::unknown);
        }

        // Whatever the expansion does, names in an argument can still be
        // useful for reading. Nothing here proves an edge or a safe edit.
        let start = self.b.facts.uses.len();
        let statement = node.parent().is_some_and(|p| matches!(p.kind(), "expression_statement" | "block"));
        if statement && start > before {
            self.after_call(UseId::new(start - 1), tokens);
        }
        let declarations = self.b.facts.decls.len();
        let around = self.b.scope();
        let kind = self.b.facts.scopes[around].kind;
        let is_item = matches!(kind, ScopeKind::Module | ScopeKind::Namespace | ScopeKind::Type);
        let outer = std::mem::replace(&mut self.declares, is_item.then_some(around));
        self.b.enter(ScopeKind::Block, self.b.span(tokens));
        let previous = std::mem::replace(&mut self.in_custom, true);
        if self.arguments("", tokens).is_none() {
            let mut words = HashMap::default();
            self.sides(tokens, false, 0, &mut words);
            words.retain(|_, (all, left)| *left > 0 && left < all);
            self.bound = words.into_keys().collect();
            self.hints(tokens, 0);
        }
        self.b.leave();
        self.in_custom = previous;
        self.declares = outer;
        for decl in &mut self.b.facts.decls.as_mut_slice()[declarations..] {
            decl.flags |= Flags::UNLISTED | Flags::OPEN_USES;
        }
        for each in &mut self.b.facts.uses.as_mut_slice()[start..] {
            each.manner = Manner::Tentative;
            if matches!(each.place, Place::Key(_)) {
                each.place = Place::Unplaced;
                each.usage = Usage::Perhaps;
            }
        }
        Builder::unknown()
    }

    /// As for a type switch, change only the type seen in this scope, not where the name leads.
    fn after_call(&mut self, call: UseId, tokens: Node) {
        let from = self.b.span(tokens).end;
        let mut single = None;
        let mut first = true;
        for part in tokens.children(&mut tokens.walk()).filter(|part| !part.is_extra()).skip(1) {
            if !matches!(part.kind(), "," | ")" | "}" | "]") {
                single = (first && part.kind() == "identifier").then_some(part);
                first = false;
                continue;
            }
            first = true;
            let Some(word) = single.take() else { continue };
            let (_, name) = self.b.spelled(word);
            let text = self.b.facts.text(name);
            let Some(scope) = self.b.declaring_scope(text) else { continue };
            let Binder::Decl(id) = self.b.bindings[&(scope, self.b.facts.name(name))].last() else { continue };
            let decl = &self.b.facts.decls[id];
            if decl.kind != DeclKind::Variable || !decl.flags.has(Flags::LOCAL) || decl.visible_from > from { continue; }
            let typing = match decl.typing {
                Typing::Written(value) => Typing::Written(self.b.term(Term::After { call, value })),
                Typing::Value(value) => Typing::Value(self.b.term(Term::After { call, value })),
                Typing::Unknown => continue,
            };
            self.b.narrow(self.b.facts.meant(id), typing, from);
        }
    }

    /// How often each word stands in the arguments, and how often in front of an arrow or an equals sign, where a pattern
    /// can bind it: `name = read() => name.len()`, `Some(it) => it`.
    fn sides(&self, tokens: Node, is_left: bool, depth: u8, words: &mut HashMap<Name, (u32, u32)>) {
        for token in parts(tokens) {
            let is_left = is_left || token.next_sibling().is_some_and(|next| matches!(next.kind(), "=>" | "="));
            match token.kind() {
                "token_tree" if depth < 64 => self.sides(token, is_left, depth + 1, words),
                "identifier" if !self.b.text(token).starts_with(char::is_uppercase) => {
                    let (all, left) = words.entry(Name::new(self.b.text(token))).or_default();
                    (*all, *left) = (*all + 1, *left + u32::from(is_left));
                }
                _ => {}
            }
        }
    }

    /// Only the arguments of a custom attribute can be expressions. The head and the words of a directive
    /// such as `cfg(test)` or `derive(Debug)` are not names of values.
    pub(super) fn attribute_paths(&mut self, attr: Node) {
        let Some(key) = first_part(attr) else { return };
        let directive = matches!(self.b.text(key), "cfg" | "cfg_attr" | "derive" | "allow" | "deny" | "warn"
            | "forbid" | "expect" | "repr" | "doc" | "macro_use" | "feature");
        for part in parts(attr) {
            if !directive && part.kind() == "token_tree" {
                self.paths(part, Tokens::Attribute, 0, false);
            } else {
                self.opaque(part);
            }
        }
    }

    fn path_hint(&mut self, token: Node, owner: Option<TermId>) -> Place {
        let after = token.next_sibling();
        let next = after.map(|next| next.kind());
        let follows_dot = token.prev_sibling().is_some_and(|prev| prev.kind() == ".");
        if follows_dot || matches!(next, Some("=" | ":")) {
            self.opaque(token);
            return Place::Hint(None);
        }
        let usage = match next {
            Some("::") if after.and_then(|sep| sep.next_sibling()).is_some_and(|word| word.kind() == "<") => Usage::Read,
            Some("::") => Usage::Type,
            Some("!") => Usage::Qualifier,
            _ if self.b.text(token).starts_with(char::is_uppercase) => Usage::Either,
            _ => Usage::Read,
        };
        let id = self.b.add_use(token, Place::Hint(owner), usage);
        Place::Hint((usage == Usage::Type).then(|| self.b.term(Term::Name(id))))
    }

    /// Only a path rooted at the crate in a macro rule is certain. The invocation can change what other
    /// names mean. Returns whether the replacement can bind an argument in a `let` pattern.
    pub(super) fn paths(&mut self, tokens: Node, region: Tokens, depth: u8, mut pattern: bool) -> bool {
        if depth >= 64 {
            self.opaque(tokens);
            return true;
        }
        let mut rebinds = false;
        // Where to look for the next name after `::`.
        let mut path = Place::Hint(None);
        for token in tokens.children(&mut tokens.walk()) {
            let is_behind = |kind| token.next_sibling().is_some_and(|next| next.kind() == kind);
            match token.kind() {
                "let" if depth == 0 => pattern = true,
                "=" | ";" | ":" if depth == 0 => pattern = false,
                "metavariable" if pattern => rebinds = true,
                _ => {}
            }
            path = match (token.kind(), path) {
                ("::", path) => path,
                (_, path) if token.is_extra() => path,
                ("crate" | "metavariable", _) if region != Tokens::Attribute && self.b.text(token).trim_start_matches('$') == "crate" => {
                    let (name, span) = (self.b.name("crate"), self.b.span(token));
                    let id = self.b.push_use(name, span, Place::Bare, Usage::Type);
                    Place::Member(self.b.term(Term::Name(id)))
                }
                ("identifier", Place::Member(owner)) => {
                    let usage = match () {
                        _ if is_behind("::") => Usage::Type,
                        _ if is_behind("!") => Usage::Qualifier,
                        _ => Usage::Either,
                    };
                    Place::Member(self.b.name_term(token, Place::Member(owner), usage))
                }
                ("identifier" | "crate" | "self" | "super", Place::Hint(owner)) if region != Tokens::Matcher => {
                    self.path_hint(token, owner)
                }
                ("token_tree" | "token_repetition", _) => {
                    rebinds |= self.paths(token, region, depth + 1, pattern);
                    Place::Hint(None)
                }
                _ => {
                    self.opaque(token);
                    Place::Hint(None)
                }
            };
        }
        rebinds
    }

    /// Whether no code of the project declares a macro of this name. A package that brings one takes what the library
    /// takes: `use pretty_assertions::assert_eq;`
    fn is_library(&self, name: &str) -> bool {
        let Some(scope) = self.b.declaring_scope(name) else { return true };
        let is_own = |path: &str| matches!(path.split("::").next(), Some("" | "crate" | "self" | "super"));
        let is_other = |binder| match binder {
            Binder::Decl(id) => !self.b.facts.decls[id].meaning.overlaps(Meaning::NAMESPACE),
            Binder::Import(id) => !is_own(&self.b.facts.imports[id].from),
            Binder::Stars { .. } => false,
        };
        self.b.bindings[&(scope, Name::new(name))].iter().all(is_other)
    }

    fn hints(&mut self, tokens: Node, depth: u8) {
        if depth >= 64 { return self.opaque(tokens); }
        for token in parts(tokens) {
            match token.kind() {
                "token_tree" => self.hints(token, depth + 1),
                "identifier" => self.hint(token, token.prev_sibling(), token.next_sibling()),
                _ => self.opaque(token),
            }
        }
    }

    /// When nobody reads the arguments, a bare word can still read a name. Punctuation distinguishes labels and
    /// metavariables. In the place of an item, it can also be the name of one.
    fn hint(&mut self, word: Node, before: Option<Node>, behind: Option<Node>) {
        let is = |node: Option<Node>, kinds: &[&str]| node.is_some_and(|node| kinds.contains(&node.kind()));
        let pointer = || is(before.and_then(|part| part.prev_sibling()), &["*"]);
        let named = is(before, &["fn", "struct", "enum", "union", "trait", "type", "static", "ref", "mod"])
            || is(before, &["const"]) && !pointer();
        if named || is(before, &["$", ".", "::"]) || is(behind, &[":"]) {
            self.opaque(word);
        } else if self.bound.contains(&Name::new(self.b.text(word))) {
            // A template can use an outer value in `title=(title)` or `title=(help) { (title) }`.
            // A group after a function name or a pattern is not such a value.
            let label = || {
                let group = word.parent()?;
                let previous = group.prev_sibling()?;
                if previous.kind() != "{" { return Some(previous); }
                let value = group.parent()?.prev_sibling()?;
                if value.kind() != "token_tree" { return None; }
                value.prev_sibling()
            };
            if is(before, &["="]) || is(before, &["("]) && is(label(), &["="]) {
                self.path_hint(word, None);
            } else {
                self.opaque(word);
            }
        } else {
            let text = self.b.text(word);
            let ty = text.starts_with(char::is_uppercase) && (text.len() == 1 || text.contains(char::is_lowercase));
            let usage = match () {
                _ if is(behind, &["!"]) => Usage::Qualifier,
                _ if ty || is(behind, &["::"]) => Usage::Type,
                _ if behind.is_some_and(|next| next.kind() == "token_tree" && self.b.text(next).starts_with('(')) => Usage::Call(None),
                _ => Usage::Read,
            };
            self.b.add_use(word, Place::Bare, usage);
        }
        let alone = || is(before, &["(", "[", "{", ","]) && is(behind, &[")", "]", "}", ",", ";"]);
        if let Some(around) = self.declares.filter(|_| named || before.is_none() || alone()) {
            let inner = self.b.stand_in(around);
            self.b.add_use(word, Place::Unplaced, Usage::Read);
            self.b.stand_in(inner);
        }
    }

    fn arguments(&mut self, name: &str, tokens: Node) -> Option<TermId> {
        let array = name == "vec";
        // Bound both the stack and how often the same bytes can be reparsed.
        if self.fragments >= 192 || tokens.has_error() {
            return None;
        }
        let Some(grammar) = language_for_id("rust") else { return None };
        let text = self.b.text(tokens);
        let Some(inside) = text.get(1..text.len().saturating_sub(1)) else { return None };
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
            let Some(split) = commas.next().map(index) else { return None };
            fragment.replace_range(split..split + 1, "{");
            if let Some(last) = commas.next() { fragment.replace_range(index(last)..index(last) + 1, " "); }
            fragment.push_str(" => () }");
        }
        let Ok(tree) = parse_source(&fragment, "rust", &grammar) else { return None };
        let offset = tokens.start_byte() + 1 - before.len();
        let root = tree.root_node_with_offset(offset, Point::new(0, offset));
        if root.has_error() { return None; }
        let depth = fragment_depth(root, name.is_empty())?;
        if depth > 192 - self.fragments { return None; }
        let Some(expr) = first_part(root).and_then(first_part) else { return None };
        if name == "matches" {
            let arm = field(expr, "body").and_then(first_part);
            let Some(pattern) = arm.and_then(|a| field(a, "pattern")) else { return None };
            let Some(head) = first_part(pattern) else { return None };
            self.fragments += depth;
            let value = self.field(expr, "value").unwrap_or_else(Builder::unknown);
            self.b.enter(ScopeKind::Block, self.b.span(pattern));
            self.pattern(pattern, self.b.span(head).end, Properties::default(), value);
            self.b.leave();
            self.fragments -= depth;
            return Some(Builder::unknown());
        }
        let args = if array { Some(expr) } else { field(expr, "arguments") };
        let Some(args) = args else { return None };
        self.fragments += depth;
        let format = match name {
            "" | "vec" | "dbg" => None,
            "write" | "writeln" | "assert" | "debug_assert" | "log" | "ensure" => Some(1),
            "assert_eq" | "assert_ne" | "debug_assert_eq" | "debug_assert_ne" => Some(2),
            _ => Some(0),
        };
        // Only arguments after a format string can supply its labels. In
        // particular, an assignment in dbg! is an ordinary expression.
        let template = format.filter(|&at| parts(args).nth(at).is_some_and(|arg| matches!(arg.kind(), "string_literal" | "raw_string_literal")));
        let mut labels = std::collections::HashSet::new();
        if let Some(at) = template {
            for arg in parts(args).skip(at + 1).filter(|arg| arg.kind() == "assignment_expression") {
                if let Some(key) = field(arg, "left").filter(|left| left.kind() == "identifier") {
                    labels.insert(self.b.spelled(key).1);
                }
            }
        }
        let mut first = Builder::unknown();
        for (index, arg) in parts(args).enumerate() {
            if Some(index) == template {
                self.words(arg, Text::Format(&labels));
                continue;
            }
            let label = template.is_some_and(|at| index > at);
            let field_list = matches!(name, "trace" | "debug" | "info" | "warn" | "error" | "log");
            if arg.kind() == "assignment_expression" && (label || field_list) {
                if let Some(left) = field(arg, "left") {
                    if left.kind() == "identifier" {
                        if label {
                            self.b.add_use(left, Place::Excluded(Exclusion::Description), Usage::Read);
                        } else {
                            self.b.add_use(left, Place::Unplaced, Usage::Perhaps);
                        }
                    } else {
                        self.opaque(left);
                    }
                }
                self.field(arg, "right");
            } else if arg.kind() == "identifier" && name.is_empty() {
                self.hint(arg, None, None);
            } else {
                let term = self.node(arg);
                if index == 0 { first = term; }
            }
        }
        self.fragments -= depth;
        match name {
            "vec" => Some(self.b.term(Term::Sequence(first))),
            "dbg" => Some(first),
            _ => Some(Builder::unknown()),
        }
    }

    /// The words in the text of a macro. One between braces can read a binding, but it cannot introduce one, and no other
    /// word is a name.
    pub(super) fn captures(&mut self, node: Node) {
        self.words(node, Text::Possible);
    }

    pub(super) fn words(&mut self, node: Node, context: Text<'_>) {
        // Do not account for a raw literal's r# prefix or quote delimiters as names.
        for content in parts(node).filter(|part| part.kind() == "string_content") {
            self.content_words(content, context);
        }
    }

    fn content_words(&mut self, node: Node, context: Text<'_>) {
        let text = self.b.text(node);
        if !text.contains('{') {
            return;
        }
        for mut word in spelling::words(text) {
            // Rust's width$ and precision$ exclude the dollar from the name.
            let is_count = text[word.clone()].ends_with('$');
            word.end -= usize::from(is_count);
            if word.is_empty() { continue; }
            let name = self.b.name(&text[word.clone()]);
            let span = self.b.byte_span(&(node.start_byte() + word.start..node.start_byte() + word.end));
            let prefix = &text[..word.start];
            let capture = if is_count {
                prefix.rsplit_once('{').is_some_and(|(_, hole)| hole.contains(':') && !hole.contains('}'))
            } else {
                let braces = prefix.as_bytes().iter().rev().take_while(|&&b| b == b'{').count();
                braces % 2 == 1 && text[word.end..].starts_with(['}', ':'])
            };
            let (place, usage) = match context {
                Text::Format(labels) if capture && !labels.contains(&name) => (Place::Bare, Usage::Read),
                Text::Possible if capture => (Place::Unplaced, Usage::Perhaps),
                _ => (Place::Excluded(Exclusion::Description), Usage::Read),
            };
            self.b.push_use(name, span, place, usage);
        }
    }
}

// The original grammar bounds the depth of token trees, not of expressions inside them.
fn fragment_depth(root: Node, tentative: bool) -> Option<u8> {
    // Charge at least eight frames, so no source byte is parsed more than 24 extra times.
    let mut cost = 8;
    let mut cursor = root.walk();
    // Whether a block stands around the node, for each node on the way to it.
    let mut inside = vec![!tentative];
    loop {
        let kind = cursor.node().kind();
        // Constants and statics shadow outer bindings inside a block.
        // Other items and imports could publish names outside the fragment.
        let publishes = item(kind).is_some() && !matches!(kind, "const_item" | "static_item")
            || matches!(kind, "impl_item" | "use_declaration" | "extern_crate_declaration");
        let is_inside = *inside.last().unwrap();
        if publishes && !is_inside { return None; }
        if kind != "token_tree" && cursor.goto_first_child() {
            if inside.len() > 64 { return None; }
            cost = cost.max(inside.len() as u8);
            inside.push(is_inside || kind == "block");
            continue;
        }
        while !cursor.goto_next_sibling() {
            inside.pop();
            if !cursor.goto_parent() { return Some(cost); }
        }
    }
}
