//! Go statements: only what declares names or opens a scope. Everything else is read as expressions.

use super::*;

impl Go<'_, '_> {
    /// Reads a statement that needs its own rule, or returns false.
    pub(super) fn statement(&mut self, node: Node) -> bool {
        match node.kind() {
            "block"
            | "if_statement"
            | "for_statement"
            | "expression_switch_statement"
            | "expression_case"
            | "default_case"
            | "communication_case" => self.scoped(node),
            "short_var_declaration" => self.definition(node, node),
            "range_clause" | "receive_statement" => self.element_clause(node),
            "assignment_statement" => self.assignment(node),
            "type_switch_statement" => self.type_switch(node),
            "labeled_statement" => {
                if let Some(label) = node.child_by_field_name("label") {
                    self.b.declare(label, DeclKind::Label, Flags::default(), self.b.span(node));
                }
                for child in parts(node).into_iter().skip(1) {
                    self.node(child);
                }
            }
            "label_name" => {
                self.b.add_use(node, Place::Label, Usage::Read);
            }
            _ => return false,
        }
        true
    }

    fn scoped(&mut self, node: Node) {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        self.children(node);
        self.b.leave();
    }

    /// `left := right`. A name that this very scope already declares is assigned, not declared again.
    fn definition(&mut self, node: Node, statement: Node) {
        let targets = node.child_by_field_name("left").map(|left| self.targets(left, statement)).unwrap_or_default();
        if let Some(right) = node.child_by_field_name("right") {
            let typing = self.values(right, targets.len());
            self.give_types(&targets, &typing, self.b.span(statement).end);
        }
    }

    fn targets(&mut self, left: Node, statement: Node) -> Vec<Option<DeclId>> {
        let whole = self.b.span(statement);
        let mut targets = Vec::new();
        for target in parts(left) {
            let reused = self.b.bound_here(self.b.text(target)).is_some();
            targets.push(if target.kind() != "identifier" || reused {
                self.write(target);
                None
            } else {
                self.declare(target, DeclKind::Variable, Flags::default(), whole)
            });
        }
        targets
    }

    fn write(&mut self, target: Node) {
        let term = self.node(target);
        self.b.set_usage(term, Usage::Write);
    }

    fn assignment(&mut self, node: Node) {
        for target in node.child_by_field_name("left").into_iter().flat_map(parts) {
            self.write(target);
        }
        self.field(node, "right");
    }

    /// `for key, value := range xs` and `value, ok := <-channel`, which are also written with `=`.
    fn element_clause(&mut self, node: Node) {
        let mut cursor = node.walk();
        let defines = node.children(&mut cursor).any(|child| child.kind() == ":=");
        let Some(left) = node.child_by_field_name("left") else { return self.children(node) };
        if !defines {
            return self.assignment(node);
        }
        let targets = self.targets(left, node);
        let source = self.field(node, "right").unwrap_or(Builder::unknown());
        let term = |index: usize| match (node.kind(), index) {
            ("range_clause", 0) => Term::Element { of: source, part: Part::Key },
            ("range_clause", _) => Term::Element { of: source, part: Part::Value },
            _ => Term::Item { of: source, index: index as u32 },
        };
        let typing: Vec<_> = (0..targets.len()).map(|index| Typing::Value(self.b.term(term(index)))).collect();
        self.give_types(&targets, &typing, self.b.span(node).end);
    }

    /// `switch x := value.(type)`: every clause has its own `x`, but a reader means the one written name.
    fn type_switch(&mut self, node: Node) {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        self.field(node, "initializer");
        let alias = node.child_by_field_name("alias").and_then(|list| list.named_child(0));
        let written =
            alias.and_then(|name| self.declare(name, DeclKind::Variable, Flags::default(), self.b.span(node)));
        let value = self.field(node, "value").unwrap_or(Builder::unknown());
        if let Some(decl) = written {
            self.b.facts.decls[decl].typing = Typing::Value(value);
            // Only the clauses see the name.
            self.b.facts.decls[decl].visible_from = u32::MAX;
        }
        for clause in parts(node) {
            if !matches!(clause.kind(), "type_case" | "default_case") {
                continue;
            }
            self.b.enter(ScopeKind::Block, self.b.span(clause));
            let types = parts_of(clause, "type");
            let terms: Vec<_> = types.iter().map(|ty| self.node(*ty)).collect();
            if let Some(decl) = written {
                let typing = if let [only] = terms[..] { Typing::Written(only) } else { Typing::Value(value) };
                // The types of the clause itself are read before its name is in force: `case Value:`.
                let from = types.last().map_or(self.b.span(clause).start, |ty| self.b.span(*ty).end);
                self.b.narrow(decl, typing, from);
            }
            for part in parts(clause) {
                if !types.contains(&part) {
                    self.node(part);
                }
            }
            self.b.leave();
        }
        self.b.leave();
    }
}
