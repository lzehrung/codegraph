//! A receiver expression is read even when its member cannot be named yet.
use super::*;

impl Kotlin<'_, '_> {
    pub(super) fn bare(&mut self, node: Node, usage: Usage) -> TermId {
        if node.kind() == "identifier" && token(node, self.b.source).is_some_and(|word| word.end > node.end_byte()) {
            return Builder::unknown();
        }
        let text = self.b.text(node);
        let place = match text {
            "null" | "true" | "false" | "break" | "continue" => Place::Excluded(Exclusion::Description),
            _ => Place::Bare,
        };
        self.b.name_term(node, place, usage)
    }
    pub(super) fn content(&mut self, node: Node) -> TermId {
        let mut items = parts(node);
        let Some(first) = items.next() else {
            return Builder::unknown();
        };
        let value = self.node(first);
        for part in items {
            self.node(part);
        }
        value
    }
    pub(super) fn navigation(&mut self, node: Node, usage: Usage) -> TermId {
        let mut parts = parts(node);
        let Some(first) = parts.next() else {
            return Builder::unknown();
        };
        // The grammar puts the prefix of `!a.f(x)` on `a` rather than the call.
        if first.kind() == "unary_expression" && has(first, "!") {
            self.content(first);
        } else {
            self.node(first);
        }
        let mut term = Builder::unknown();
        for part in parts {
            if part.kind() == "identifier" {
                term = self.b.name_term(part, Place::Member(Builder::unknown()), usage);
            } else {
                self.node(part);
            }
        }
        term
    }
    pub(super) fn assign(&mut self, node: Node) {
        let mut items = parts(node);
        if let Some(left) = items.next() {
            match left.kind() {
                "identifier" => {
                    self.bare(left, Usage::Write);
                }
                "navigation_expression" => {
                    self.navigation(left, Usage::Write);
                }
                _ => {
                    self.node(left);
                }
            }
        }
        for part in items {
            self.node(part);
        }
    }
    pub(super) fn arguments(&mut self, args: Node, list: &mut Vec<(TermId, Tag)>, names: &mut Vec<UseId>) {
        for arg in parts(args) {
            let mut tag = Tag::default();
            let mut value = Builder::unknown();
            let named = has(arg, "=");
            for part in parts(arg) {
                if named && part.kind() == "identifier" && tag.label.is_none() {
                    let id = self.b.add_use(part, Place::Argument(Builder::unknown()), Usage::Read);
                    tag.label = Some(self.b.facts.uses[id].name);
                    names.push(id);
                } else {
                    if part.kind() == "spread_expression" {
                        tag.marks = Marks::MANY;
                    }
                    value = self.node(part);
                }
            }
            list.push((value, tag));
        }
    }
    pub(super) fn call(&mut self, node: Node) -> TermId {
        let Some(first) = first_part(node) else {
            return Builder::unknown();
        };
        // A trailing lambda wraps the previous call. It still fills that call's last slot.
        let trailing = child(node, "annotated_lambda");
        let call =
            if trailing.is_some() && first.kind() == "call_expression" && child(first, "value_arguments").is_some() {
                first
            } else {
                node
            };
        let mut parts = parts(call);
        let Some(head) = parts.next() else {
            return Builder::unknown();
        };
        let head =
            if head.kind() == "unary_expression" && has(head, "!") { first_part(head).unwrap_or(head) } else { head };
        let mut callee = match head.kind() {
            "navigation_expression" => self.navigation(head, Usage::Call(None)),
            "value_arguments" => Builder::unknown(),
            _ => self.node(head),
        };
        let original = callee;
        let mut list = Vec::new();
        let mut names = Vec::new();
        for part in Some(head).filter(|p| p.kind() == "value_arguments").into_iter().chain(parts) {
            match part.kind() {
                "value_arguments" => self.arguments(part, &mut list, &mut names),
                "type_arguments" => callee = self.applied(Some(part), callee),
                "annotated_lambda" => {}
                _ => {
                    self.node(part);
                }
            }
        }
        if let Some(lambda) = trailing {
            let value = self.content(lambda);
            list.push((value, Tag { marks: Marks::BEHIND, ..Tag::default() }));
        }
        let count = (!list.iter().any(|(_, tag)| tag.marks.has(Marks::MANY))).then_some(list.len() as u16);
        if !is_type(head) {
            self.b.set_usage(original, Usage::Call(count));
        }
        let args = self.b.tagged(&list);
        let call = self.b.term(Term::Call { callee, args });
        for id in names {
            self.b.facts.uses[id].place = Place::Argument(call);
        }
        call
    }

    /// The grammar also reads `get<Page> { ... }` as two nested comparisons.
    /// Only a tightly joined type argument followed by a lambda has this shape.
    pub(super) fn generic_lambda(&mut self, node: Node) -> bool {
        let Some(left) = first_part(node).filter(|p| p.kind() == "binary_expression") else {
            return false;
        };
        let Some(body) = child(node, "lambda_literal") else {
            return false;
        };
        let mut operands = parts(left);
        let (Some(head), Some(arg)) = (operands.next(), operands.next()) else {
            return false;
        };
        if arg.kind() != "identifier" || &self.b.source[head.end_byte()..arg.start_byte()] != "<" || !has(node, ">") {
            return false;
        }
        let callee = self.node(head);
        self.b.set_usage(callee, Usage::Call(Some(1)));
        self.b.add_use(arg, Place::Bare, Usage::Type);
        self.node(body);
        true
    }

    // The parser can read the header of an unbraced `if (...) for (...)`
    // as a call and put the body in the next statement. Neither expression
    // can safely be looked up as if the loop did not bind a name.
    fn broken_loop(&self, node: Node) -> bool {
        if node.kind() != "if_expression" {
            return false;
        }
        parts(node).skip(1).any(|branch| {
            let head = if branch.kind() == "infix_expression" { first_part(branch).unwrap_or(branch) } else { branch };
            head.kind() == "call_expression" && first_part(head).is_some_and(|n| self.b.text(n) == "for")
        })
    }
    pub(super) fn lambda(&mut self, node: Node) -> TermId {
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].unnamed = Unnamed::Lambda;
        let mut parameters = Vec::new();
        let mut body = None;
        for part in parts(node) {
            if part.kind() == "lambda_parameters" {
                for each in parts(part) {
                    self.binding(each, Flags::PARAMETER, 0, scope);
                    parameters.push(Builder::unknown());
                }
            } else {
                if body.is_none() {
                    body = Some(self.b.enter(ScopeKind::Block, self.b.span(node)));
                }
                self.node(part);
            }
        }
        if body.is_some() {
            self.b.leave();
        }
        self.b.leave();
        let count = parameters.len() as u16;
        let params = self.b.list(&parameters);
        let signature = Signature { params, min_args: count, max_args: Some(count), ..Signature::default() };
        let id = self.b.facts.signatures.push(signature);
        self.b.term(Term::Function(id))
    }

    pub(super) fn subject(&mut self, node: Node) {
        for part in parts(node) {
            if is_binding(part) {
                self.binding(part, Flags::LOCAL, self.b.span(node).end, self.b.scope());
            } else {
                self.node(part);
            }
        }
    }
    pub(super) fn block(&mut self, node: Node) -> TermId {
        if node.kind() == "when_expression" && node.has_error() {
            return Builder::unknown();
        }
        let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
        let mut result = Builder::unknown();
        let mut choices = Vec::new();
        let mut caught = None;
        let mut contents = parts(node);
        while let Some(part) = contents.next() {
            if self.broken_loop(part) {
                contents.next();
                continue;
            }
            // A statement can have its own KDoc. Declarations below attach
            // theirs to a new scope that also knows their type and value parameters.
            if !matches!(
                part.kind(),
                "class_declaration" | "object_declaration" | "type_alias" | "function_declaration" | "property_declaration"
            ) {
                self.documented(part, scope);
            }
            match (node.kind(), part.kind()) {
                ("catch_block", "identifier") => {
                    caught = Some(self.b.declare(part, DeclKind::Variable, Flags::LOCAL));
                }
                ("catch_block", _) if is_type(part) => {
                    let ty = self.node(part);
                    if let Some(id) = caught {
                        self.b.facts.decls[id].typing = Typing::Written(ty);
                    }
                }
                ("for_statement", _) if is_binding(part) => {
                    let input = parts(node).skip_while(|p| *p != part).nth(1);
                    let starts = input.map_or(self.b.span(node).end, |expr| self.b.span(expr).end);
                    self.binding(part, Flags::LOCAL | Flags::OPEN_USES, starts, scope);
                }
                (_, "label") if matches!(self.b.text(part), "break@" | "continue@") => {}
                (_, "label") => {
                    self.b.declare(part, DeclKind::Label, Flags::LOCAL);
                }
                ("labeled_expression", "identifier")
                    if first_part(node).is_some_and(|first| matches!(self.b.text(first), "break@" | "continue@")) =>
                {
                    self.b.add_use(part, Place::Label, Usage::Read);
                }
                (_, "when_entry") => choices.push(self.node(part)),
                _ => result = self.node(part),
            }
        }
        self.b.leave();
        if choices.is_empty() {
            result
        } else {
            self.options(&choices)
        }
    }
    fn options(&mut self, choices: &[TermId]) -> TermId {
        let list = self.b.list(choices);
        self.b.term(Term::OneOf(list))
    }
    pub(super) fn alternatives(&mut self, node: Node) -> TermId {
        let mut values = Vec::new();
        let mut last = Builder::unknown();
        for (i, part) in parts(node).enumerate() {
            last = self.node(part);
            if node.kind() == "if_expression" && i != 0
                || node.kind() == "try_expression" && part.kind() != "finally_block"
            {
                values.push(last);
            }
        }
        if node.kind() == "when_entry" {
            last
        } else {
            self.options(&values)
        }
    }
}
