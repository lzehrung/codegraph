//! Where a variable from a statement is in scope. A pattern is in force only on the side
//! on which it matched, including the path past a return on the other side.
use super::*;

#[derive(Default)]
pub(super) struct Matches {
    yes: Vec<DeclId>,
    no: Vec<DeclId>,
}

fn exits(node: Node) -> bool {
    match node.kind() {
        "return_statement" | "throw_statement" | "continue_statement" | "break_statement" | "yield_statement" => true,
        "block" => parts(node).last().is_some_and(exits),
        "if_statement" => ["consequence", "alternative"].into_iter().all(|name| field(node, name).is_some_and(exits)),
        _ => false,
    }
}

impl Java<'_, '_> {
    pub(super) fn label(&mut self, node: Node) {
        let mut parts = parts(node);
        let Some(name) = parts.next() else { return };
        if node.kind() == "labeled_statement" {
            let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
            let label = self.b.declare(name, DeclKind::Label, Flags::LOCAL);
            self.b.facts.decls[label].meaning = Meaning::NAMESPACE;
            self.b.bind_in(scope, label);
            for part in parts {
                self.node(part);
            }
            self.b.leave();
        } else {
            self.b.add_use(name, Place::Bare, Usage::Qualifier);
        }
    }
    pub(super) fn header(&mut self, node: Node) {
        let each = node.kind() == "enhanced_for_statement";
        let scope = self.b.open(ScopeKind::Block, self.b.span(node));
        if each {
            self.modifiers(node);
            let ty = self.written(node);
            self.b.step_into(scope);
            let mut local = None;
            if let Some(name) = field(node, "name").filter(|n| is_name(*n)) {
                let id = self.local(name, Flags::default(), ty);
                let ty = self.array(ty, field(node, "dimensions"));
                self.b.facts.decls[id].typing = Typing::Written(ty);
                local = Some(id);
            }
            self.b.leave();
            let value = self.field(node, "value");
            if let Some((id, of)) =
                local.zip(value).filter(|_| field(node, "type").is_some_and(|n| self.b.text(n) == "var"))
            {
                let ty = self.b.term(Term::Element { of, part: Part::Each });
                self.b.facts.decls[id].typing = Typing::Written(ty);
            }
        }
        self.b.step_into(scope);
        self.field(node, "resources");
        self.field(node, "body");
        self.b.leave();
        // Neither catch nor finally can see the resources.
        for part in parts(node).filter(|n| matches!(n.kind(), "catch_clause" | "finally_clause")) {
            self.node(part);
        }
    }
    pub(super) fn header_name(&mut self, node: Node) {
        let Some(name) = field(node, "name") else {
            self.children(node);
            return;
        };
        self.modifiers(node);
        let ty = if let Some(types) = child(node, "catch_type") {
            let terms: Vec<_> = parts(types).map(|part| self.node(part)).collect();
            let list = self.b.list(&terms);
            self.b.term(Term::Union(list))
        } else {
            self.written(node)
        };
        let local = is_name(name).then(|| self.local(name, Flags::default(), ty));
        let value = self.field(node, "value");
        if let Some(id) = local {
            let inferred = field(node, "type").is_some_and(|n| self.b.text(n) == "var");
            self.b.facts.decls[id].typing = match value {
                Some(value) if inferred => Typing::Value(value),
                _ => Typing::Written(self.array(ty, field(node, "dimensions"))),
            };
        }
    }
    pub(super) fn pattern(&mut self, node: Node) {
        let mut ty = Builder::unknown();
        for part in parts(node) {
            match part.kind() {
                "identifier" if node.kind() == "record_pattern" => {
                    self.path(part, Usage::Type);
                }
                "identifier" => {
                    self.local(part, Flags::default(), ty);
                }
                "record_pattern_body" => self.children(part),
                "type_identifier" if self.b.text(part) == "var" => {
                    self.b.add_use(part, Place::Excluded(Exclusion::Description), Usage::Type);
                }
                _ => ty = self.node(part),
            }
        }
    }
    fn bind_all(&mut self, ids: &[DeclId]) {
        for &decl in ids {
            self.b.bind_in(self.b.scope(), decl);
            self.reaches(decl);
        }
    }
    /// A matched binding may be read outside its declaring test. Forgotten uses in the right operand or either branch
    /// must keep the list open.
    fn reaches(&mut self, decl: DeclId) {
        let scope = self.b.facts.decls[decl].scope;
        let end = self.b.facts.scopes[self.b.scope()].span.end;
        let span = &mut self.b.facts.scopes[scope].span;
        span.end = span.end.max(end);
    }
    fn matched(&mut self, node: Node, bound: &[DeclId]) -> TermId {
        if bound.is_empty() {
            self.node(node)
        } else {
            self.scoped(node, |this| {
                this.bind_all(bound);
                this.node(node)
            })
        }
    }
    pub(super) fn condition(&mut self, node: Node) -> Matches {
        let mut result = Matches::default();
        match node.kind() {
            "parenthesized_expression" => {
                if let Some(inner) = first_part(node) {
                    return self.condition(inner);
                }
            }
            "unary_expression" if has(node, "!") => {
                if let Some(inner) = field(node, "operand") {
                    result = self.condition(inner);
                    std::mem::swap(&mut result.yes, &mut result.no);
                }
            }
            "instanceof_expression" => {
                self.field(node, "left");
                let ty = self.field(node, "right").unwrap_or_else(Builder::unknown);
                let start = self.b.facts.decls.len();
                self.scoped(node, |this| {
                    if let Some(name) = field(node, "name") {
                        this.local(name, Flags::default(), ty);
                    }
                    this.field(node, "pattern");
                });
                result.yes.extend(self.b.facts.decls.ids().skip(start));
            }
            "binary_expression" if has(node, "&&") || has(node, "||") => {
                let and = has(node, "&&");
                if let (Some(left), Some(right)) = (field(node, "left"), field(node, "right")) {
                    let mut left = self.condition(left);
                    let bound = if and { &mut left.yes } else { &mut left.no };
                    self.b.enter(ScopeKind::Block, self.b.span(right));
                    self.bind_all(bound);
                    let right = self.condition(right);
                    self.b.leave();
                    if and {
                        result.yes = left.yes;
                        result.yes.extend(right.yes);
                    } else {
                        result.no = left.no;
                        result.no.extend(right.no);
                    }
                }
            }
            "binary_expression" => self.children(node),
            _ => {
                self.node(node);
            }
        }
        result
    }
    pub(super) fn branch(&mut self, node: Node) -> TermId {
        let looping = matches!(node.kind(), "for_statement" | "while_statement");
        if looping {
            self.b.enter(ScopeKind::Block, self.b.span(node));
            for init in super::super::builder::parts_of(node, "init") {
                self.node(init);
            }
        }
        let bound = field(node, "condition").map(|c| self.condition(c)).unwrap_or_default();
        let yes = field(node, "consequence").or_else(|| field(node, "body"));
        let no = field(node, "alternative");
        if looping {
            for update in super::super::builder::parts_of(node, "update") {
                self.matched(update, &bound.yes);
            }
        }
        let left = yes.map_or_else(Builder::unknown, |n| self.matched(n, &bound.yes));
        let right = no.map_or_else(Builder::unknown, |n| self.matched(n, &bound.no));
        if node.kind() == "ternary_expression" {
            let choices = self.b.list(&[left, right]);
            return self.b.term(Term::OneOf(choices));
        }
        if looping {
            self.b.leave();
        }
        if node.kind() == "if_statement" {
            // What only one way leaves behind is bound from here on, and not in the other way.
            let after = match (yes.is_some_and(exits), no.is_some_and(exits)) {
                (true, false) => bound.no,
                (false, true) => bound.yes,
                _ => return Builder::unknown(),
            };
            for decl in after {
                self.reaches(decl);
                let typing = self.b.facts.decls[decl].typing;
                self.b.narrow(decl, typing, self.b.span(node).end);
            }
        }
        Builder::unknown()
    }
}
