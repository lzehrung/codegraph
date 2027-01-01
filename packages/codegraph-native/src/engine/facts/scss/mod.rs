//! Sass variable slots, callable parameters and selectors, in the order of the source.

use super::lowering::Lowering;
use super::*;
use tree_sitter::Node;

pub(crate) const VALUES: &[&str] = &[
    "number", "unit", "plain_value", "property_name", "tag_selector", "string_content", "operator", "boolean", "null",
    "flag", "raw_text", "at_keyword", "attribute_name", "pseudo_name", "type_name", "keyframe_selector", "color_value",
];

pub(crate) fn lower(root: Node, b: &mut Builder) {
    b.facts.is_module = true;
    Sheet { b, in_flow: false, extends: false }.node(root);
}

/// The Sass grammar includes the punctuation, whereas the CSS grammar names a child of the selector.
pub(crate) fn selector_name(node: Node, _: &str) -> Option<std::ops::Range<usize>> {
    matches!(node.kind(), "class_selector" | "id_selector" | "placeholder_selector")
        .then(|| node.start_byte() + 1..node.end_byte())
}

struct Sheet<'b, 's> {
    b: &'b mut Builder<'s>,
    in_flow: bool,
    extends: bool,
}

impl<'s> Lowering<'s> for Sheet<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        let sass = self.b.facts.language == Language::Scss;
        match node.kind() {
            "class_selector" | "id_selector" | "placeholder_selector" => self.selector(node, sass),
            "import_statement" | "use_statement" | "forward_statement" => {}
            _ if !sass => self.children(node),
            "extend_statement" => {
                self.extends = true;
                self.children(node);
                self.extends = false;
            }
            "declaration_block" => self.block(node),
            "for_statement" | "each_statement" => self.repeated(node),
            "mixin_definition" | "function_definition" => self.callable(node),
            "variable_declaration" if node.child_by_field_name("module").is_none() => self.assign(node),
            "variable_name" => {
                let name = self.member(node, false);
                self.b.add_use_as(node, name, Place::Bare, Usage::Read);
            }
            "call_expression" | "include_statement" => self.call(node),
            "member_expression" | "variable_declaration" | "named_argument" => {}
            _ => self.children(node),
        }
        Builder::unknown()
    }
}

impl Sheet<'_, '_> {
    // '$' is part of the variable name. A mixin and a function can have exactly the same spelling.
    fn member(&mut self, word: Node, mixin: bool) -> NameId {
        let text = self.b.text(word);
        let name = if text.contains('_') { &text.replace('_', "-") } else { text };
        if mixin {
            self.b.name_as(&format!("@{name}"), text)
        } else {
            self.b.name_as(name, text)
        }
    }

    fn declare(&mut self, word: Node, name: NameId, kind: DeclKind, scope: ScopeId, flags: Flags) -> DeclId {
        let private = self.b.facts.text(name).trim_start_matches('$').starts_with(['-', '_']);
        let flags = if private { flags | Flags::PRIVATE } else { flags | Flags::EXPORTED };
        self.b.declare_at(word, name, kind, flags, scope, self.b.container())
    }

    fn selector(&mut self, node: Node, sass: bool) {
        if node.has_error() || parts(node).any(|part| part.kind() == "interpolation") {
            return self.children(node);
        }
        let full = self.b.text(node);
        let Some(text) = full.get(1..).filter(|s| !s.is_empty()) else { return };
        let word = if sass { node } else {
            let Some(child) = first_part(node) else { return };
            child
        };
        let name = self.b.name_as(full, text);
        if self.extends {
            self.b.add_use_as(word, name, Place::Bare, Usage::Read);
        } else {
            self.declare(word, name, DeclKind::Class, Builder::module_scope(), Flags::default());
        }
    }

    fn block(&mut self, node: Node) {
        let parent = node.parent().map_or("", |n| n.kind());
        let flow = matches!(parent, "if_statement" | "else_clause" | "while_statement" | "for_statement" | "each_statement");
        let saved = std::mem::replace(&mut self.in_flow, flow);
        self.b.enter(ScopeKind::Block, self.b.span(node));
        self.children(node);
        self.b.leave();
        self.in_flow = saved;
    }

    fn repeated(&mut self, node: Node) {
        let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
        let Some(body) = parts(node).find(|part| part.kind() == "declaration_block") else { return self.b.leave() };
        let mut header = true;
        let mut cursor = node.walk();
        for part in node.children(&mut cursor) {
            if matches!(part.kind(), "in" | "from") {
                header = false;
            } else if header && part.kind() == "variable_name" {
                let name = self.member(part, false);
                let id = self.declare(part, name, DeclKind::Variable, scope, Flags::default());
                self.b.facts.decls[id].visible_from = self.b.span(body).start;
            } else if part.is_named() {
                self.node(part);
            }
        }
        self.b.leave();
    }

    fn assign(&mut self, node: Node) {
        let Some(word) = node.child_by_field_name("name") else { return };
        let name = self.member(word, false);
        let global = parts(node).any(|p| p.kind() == "flag" && self.b.text(p)[1..].trim() == "global");
        let scope = if global { Builder::module_scope() } else { self.b.scope() };
        let (previous, _) = self.b.meant(scope, name);
        // A flow assignment can reach outside the block. An ordinary block instead shadows an outer variable.
        if let Some(id) = previous.filter(|&id| self.in_flow || self.b.facts.decls[id].scope == scope) {
            let site = self.b.add_use_as(word, name, Place::Bare, Usage::Write);
            self.b.facts.uses[site].lexical = Lexical::Local(id);
        } else {
            let id = self.declare(word, name, DeclKind::Variable, scope, Flags::default());
            self.b.facts.decls[id].visible_from = self.b.span(node).end;
        }
        for part in parts(node).filter(|p| *p != word) {
            self.node(part);
        }
    }

    fn callable(&mut self, node: Node) {
        let Some(word) = node.child_by_field_name("name") else { return };
        let name = self.member(word, node.kind() == "mixin_definition");
        let id = self.declare(word, name, DeclKind::Function, self.b.scope(), Flags::default());
        self.b.facts.decls[id].visible_from = self.b.span(word).end;
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].decl = Some(id);
        let params = self.parameters(node);
        let sig = self.b.facts.signatures.push(Signature { params, ..Signature::default() });
        self.b.facts.decls[id].signature = Some(sig);
        for body in parts(node).filter(|n| n.kind() == "declaration_block") {
            let saved = std::mem::take(&mut self.in_flow);
            self.children(body);
            self.in_flow = saved;
        }
        self.b.leave();
    }

    fn parameters(&mut self, node: Node) -> List {
        let mut params = Vec::new();
        for part in node.child_by_field_name("parameters").into_iter().flat_map(parts) {
            let Some(word) = part.child_by_field_name("name") else { continue };
            let name = self.member(word, false);
            let id = self.declare(word, name, DeclKind::Variable, self.b.scope(), Flags::PARAMETER);
            self.b.facts.decls[id].visible_from = self.b.span(part).end;
            let mut marks = Marks::default();
            for child in parts(part).filter(|p| *p != word) {
                if child.kind() == "spread" {
                    marks = Marks::MANY | Marks::ANY_NAME;
                } else {
                    marks = Marks::OPTIONAL;
                    self.node(child);
                }
            }
            params.push((Builder::unknown(), Tag { label: Some(name), parameter: Some(id), marks }));
        }
        self.b.tagged(&params)
    }

    fn call(&mut self, node: Node) {
        let Some(word) = node.child_by_field_name("name") else { return };
        let name = self.member(word, node.kind() == "include_statement");
        let place = if node.child_by_field_name("module").is_some() { Place::Unplaced } else { Place::Bare };
        let called = self.b.add_use_as(word, name, place, Usage::Call(None));
        let mut args: Vec<(TermId, Tag)> = Vec::new();
        let mut labels = Vec::new();
        for arg in node.child_by_field_name("arguments").into_iter().flat_map(parts) {
            if arg.kind() == "spread" {
                if let Some((_, tag)) = args.last_mut() { tag.marks = Marks::MANY; }
                continue;
            }
            let mut tag = Tag::default();
            if let Some(label) = arg.child_by_field_name("name").filter(|_| arg.kind() == "named_argument") {
                let name = self.member(label, false);
                tag.label = Some(name);
                labels.push(self.b.add_use_as(label, name, Place::Argument(Builder::unknown()), Usage::Read));
                for value in parts(arg).filter(|p| *p != label) { self.node(value); }
            } else {
                self.node(arg);
            }
            args.push((Builder::unknown(), tag));
        }
        if !labels.is_empty() {
            let callee = self.b.term(Term::Name(called));
            let args = self.b.tagged(&args);
            let call = self.b.term(Term::Call { callee, args });
            for site in labels { self.b.facts.uses[site].place = Place::Argument(call); }
        }
        for body in parts(node).filter(|n| n.kind() == "declaration_block") {
            self.b.enter(ScopeKind::Block, self.b.span(node));
            self.parameters(node);
            self.children(body);
            self.b.leave();
        }
    }
}
