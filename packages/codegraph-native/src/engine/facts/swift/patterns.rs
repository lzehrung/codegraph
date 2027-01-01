//! A pattern sees its input before it introduces names. The successful branch
//! of a guard lasts through the rest of the block, not through its `else`.
use super::*;

impl Swift<'_, '_> {
    fn variable(&mut self, name: Node, ty: Typing, after: u32, flags: Properties) {
        if self.b.text(name) == "_" {
            self.identifier(name, Place::Bare, Usage::Write);
            return;
        }
        let id = self.declare(name, DeclKind::Variable, flags);
        let decl = &mut self.b.facts.decls[id];
        decl.typing = ty;
        decl.visible_from = after;
    }

    pub(super) fn pattern(&mut self, node: Node, bind: bool, ty: Typing, after: u32, flags: Properties) {
        let bind = bind || child(node, "value_binding_pattern").is_some();
        for part in parts(node) {
            if part.kind() == "pattern" {
                self.pattern(part, bind, Typing::Unknown, after, flags);
            } else if !is_name(part) {
                self.node(part);
            } else if part.prev_sibling().is_some_and(|before| before.kind() == ".") {
                self.identifier(part, Place::Member(Builder::unknown()), Usage::Read);
            } else if bind || node.child_by_field_name("bound_identifier") == Some(part) {
                self.variable(part, ty, after, flags);
            } else {
                self.node(part);
            }
        }
    }

    pub(super) fn property(&mut self, node: Node) {
        let mut flags = self.flags(node);
        let local = self.member().is_none() && !self.b.is_top(self.b.scope());
        if self.member().is_some() && node.child_by_field_name("computed_value").is_none() {
            let attrs = child(node, "modifiers").into_iter().flat_map(parts);
            let generated = attrs.into_iter().any(|part| match self.b.text(part) {
                "lazy" => true,
                "@usableFromInline" | "@inlinable" => false,
                _ => part.kind() == "attribute",
            });
            if !generated { flags |= marks::STORED; }
        }
        let before = self.is_static;
        if self.member().is_some() { self.is_static = flags.has(Flags::STATIC); }
        let mut children = parts(node).peekable();
        while let Some(pattern) = children.next() {
            if pattern.kind() != "pattern" {
                self.node(pattern);
                continue;
            }
            // A name cut off by an unrecognised character is not the shorter
            // name that happens to precede the error.
            if pattern.next_sibling().is_some_and(|n| n.is_error() && n.start_byte() == pattern.end_byte()) {
                continue;
            }
            let first = self.b.facts.decls.len();
            self.pattern(pattern, true, Typing::Unknown, 0, flags);
            let past = self.b.facts.decls.len();
            let mut ty = Typing::Unknown;
            let mut end = self.b.span(pattern).end;
            let mut has_default = false;
            while let Some(part) = children.next_if(|p| p.kind() != "pattern") {
                end = self.b.span(part).end;
                let value = self.node(part);
                match part.kind() {
                    "type_annotation" => {
                        ty = Typing::Written(value);
                        has_default = child(part, "optional_type").is_some();
                    }
                    "computed_property" | "willset_didset_block" => {}
                    _ => {
                        has_default = true;
                        if matches!(ty, Typing::Unknown) && matches!(self.b.facts.terms[value], Term::Call { .. }) {
                            ty = Typing::Value(value);
                        }
                    }
                }
            }
            for decl in &mut self.b.facts.decls.as_mut_slice()[first..past] {
                if local { decl.visible_from = end; }
                if has_default { decl.flags |= Flags::OPTIONAL; }
                if first + 1 == past { decl.typing = ty; }
            }
        }
        self.is_static = before;
    }

    pub(super) fn input(&mut self, node: Node) {
        let Some(name) = named(node).filter(|&word| is_name(word)) else { return };
        let id = self.declare(name, DeclKind::Variable, Flags::PARAMETER);
        self.b.facts.decls[id].visible_from = self.b.span(node).end;
        for part in parts(node).filter(|part| part.start_byte() >= name.end_byte()) {
            let term = self.node(part);
            if node.kind() == "lambda_parameter" { self.b.facts.decls[id].typing = Typing::Written(term); }
        }
    }

    pub(super) fn iteration(&mut self, node: Node) {
        let item = node.child_by_field_name("item");
        let end = node.child_by_field_name("collection").map_or(0, |part| self.b.span(part).end);
        self.scope(node, ScopeKind::Block);
        for part in parts(node) {
            if Some(part) == item {
                self.pattern(part, true, Typing::Unknown, end, Flags::default().into());
            } else {
                self.node(part);
            }
        }
        self.b.leave();
    }

    pub(super) fn condition(&mut self, node: Node) {
        let outer = self.b.scope();
        let success = self.scope(node, ScopeKind::Block);
        let guard = node.kind() == "guard_statement";
        if guard {
            self.b.facts.scopes[success].span.end = self.b.facts.scopes[outer].span.end;
        }
        let mut items = Vec::new();
        let mut cursor = node.walk();
        let mut in_test = true;
        for (i, part) in node.children(&mut cursor).enumerate() {
            let field = node.field_name_for_child(i as u32);
            let end = matches!(part.kind(), "{" | "else");
            if in_test && (end || part.kind() == "," && field != Some("condition")) {
                self.test(&items, self.b.span(part).start);
                items.clear();
                in_test = !end;
            }
            if part.kind() == "else" {
                self.b.stand_in(outer);
            } else if in_test {
                items.push((part, field));
            } else if part.is_named() {
                self.node(part);
            }
        }
        self.b.stand_in(if guard { success } else { outer });
    }

    fn test(&mut self, items: &[(Node, Option<&str>)], after: u32) {
        let bind = items.iter().any(|(n, _)| n.kind() == "value_binding_pattern");
        for &(part, field) in items.iter().filter(|(part, _)| part.is_named()) {
            if field == Some("bound_identifier") {
                // In `if let x` only the new binding has a written name.
                self.variable(part, Typing::Unknown, after, Flags::default().into());
            } else if part.kind() == "pattern" {
                self.pattern(part, bind, Typing::Unknown, after, Flags::default().into());
            } else if is_name(part) && part.prev_sibling().is_some_and(|n| n.kind() == ".") {
                self.identifier(part, Place::Member(Builder::unknown()), Usage::Read);
            } else {
                self.node(part);
            }
        }
    }
}
