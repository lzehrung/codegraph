//! Go expressions and the terms they reduce to.

use super::*;

impl Go<'_, '_> {
    pub(super) fn expression(&mut self, node: Node) -> TermId {
        if self.statement(node) {
            return Builder::unknown();
        }
        let term = match node.kind() {
            "identifier" => return self.identifier(node),
            "selector_expression" => return self.selector(node),
            "parenthesized_expression" => return self.content(node),
            "call_expression" => self.call(node),
            "composite_literal" => {
                let ty = self.field(node, "type").unwrap_or(Builder::unknown());
                self.construct(ty);
                if let Some(body) = node.child_by_field_name("body") {
                    self.literal(body, ty);
                }
                Term::Cast(ty)
            }
            "func_literal" => {
                let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
                let body = node.child_by_field_name("body");
                let inside = body.map_or(u32::MAX, |body| self.b.span(body).start);
                self.b.facts.scopes[scope].body = inside;
                let signature = self.signature(node, inside);
                if let Some(body) = body {
                    self.children(body);
                }
                self.b.leave();
                Term::Function(signature)
            }
            "type_assertion_expression" => {
                self.field(node, "operand");
                Term::Cast(self.field(node, "type").unwrap_or(Builder::unknown()))
            }
            "type_conversion_expression" => {
                let ty = self.field(node, "type").unwrap_or(Builder::unknown());
                let operand = self.field(node, "operand").unwrap_or(Builder::unknown());
                // A call of a generic function is written like a conversion to a generic type.
                if let Term::Applied { base, .. } = self.b.facts.terms[ty] {
                    self.b.set_usage(base, Usage::Call(Some(1)));
                    Term::Call { callee: ty, args: self.b.list(&[operand]) }
                } else {
                    Term::Cast(ty)
                }
            }
            "index_expression" => {
                let of = self.field(node, "operand").unwrap_or(Builder::unknown());
                self.field(node, "index");
                Term::Element { of, part: Part::Value }
            }
            // A slice of a sequence has the same elements.
            "slice_expression" => {
                let of = self.field(node, "operand").unwrap_or(Builder::unknown());
                for bound in ["start", "end", "capacity"] {
                    self.field(node, bound);
                }
                return of;
            }
            "unary_expression" => return self.unary(node),
            "binary_expression" => return self.binary(node),
            "interpreted_string_literal" | "raw_string_literal" => Term::Literal(Literal::String),
            "int_literal" | "float_literal" | "imaginary_literal" | "rune_literal" => Term::Literal(Literal::Number),
            // The language only predeclares these names, so a program can declare them again.
            "iota" => self.predeclared(node, Literal::Number),
            "true" | "false" => self.predeclared(node, Literal::Bool),
            "nil" => self.predeclared(node, Literal::Nothing),
            _ => return self.written_type(node),
        };
        self.b.term(term)
    }

    fn predeclared(&mut self, node: Node, literal: Literal) -> Term {
        self.b.add_use(node, Place::Bare, Usage::Read);
        Term::Literal(literal)
    }

    fn identifier(&mut self, node: Node) -> TermId {
        if self.is_blank(node) {
            return Builder::unknown();
        }
        self.b.name_term(node, Place::Bare, Usage::Read)
    }

    fn selector(&mut self, node: Node) -> TermId {
        let of = self.field(node, "operand").unwrap_or(Builder::unknown());
        match node.child_by_field_name("field") {
            Some(field) if !self.b.text(field).is_empty() => self.b.name_term(field, Place::Member(of), Usage::Read),
            _ => Builder::unknown(),
        }
    }

    fn call(&mut self, node: Node) -> Term {
        let mut callee = self.field(node, "function").unwrap_or(Builder::unknown());
        let named = callee;
        callee = self.applied(node.child_by_field_name("type_arguments"), callee);
        let mut args = Vec::new();
        let mut spread = false;
        for argument in node.child_by_field_name("arguments").into_iter().flat_map(parts) {
            spread |= argument.kind() == "variadic_argument";
            let value = if spread { argument.named_child(0).unwrap_or(argument) } else { argument };
            args.push(self.node(value));
        }
        self.b.set_usage(named, Usage::Call(count(args.len()).filter(|_| !spread)));
        let builtin = node.child_by_field_name("function").map_or("", |function| self.b.text(function));
        if let ("make" | "new", Some(ty)) = (builtin, args.first()) {
            self.construct(*ty);
        }
        Term::Call { callee, args: self.b.list(&args) }
    }

    /// `T{}`, `T[int]{}` and `new(T)` make a value of the type.
    fn construct(&mut self, ty: TermId) {
        let named = if let Term::Applied { base, .. } = self.b.facts.terms[ty] { base } else { ty };
        self.b.set_usage(named, Usage::Construct(None));
    }

    /// The body of a composite literal of type `of`. A nested body may leave out its own type.
    fn literal(&mut self, body: Node, of: TermId) {
        for element in parts(body) {
            if element.kind() == "keyed_element" {
                if let Some(key) = element.child_by_field_name("key") {
                    self.literal_part(key, of, Part::Key);
                }
                if let Some(value) = element.child_by_field_name("value") {
                    self.literal_part(value, of, Part::Value);
                }
            } else {
                self.literal_part(element, of, Part::Value);
            }
        }
    }

    fn literal_part(&mut self, element: Node, of: TermId, part: Part) {
        let Some(inner) = element.named_child(0) else { return };
        match (inner.kind(), part) {
            // A field name or, when the type turns out to be a map or a sequence, an ordinary expression.
            ("identifier", Part::Key) => {
                self.b.add_use(inner, Place::KeyOrName(of), Usage::Read);
            }
            ("literal_value", _) => {
                let ty = self.b.term(Term::Element { of, part });
                self.literal(inner, ty);
            }
            _ => {
                self.node(inner);
            }
        }
    }

    fn unary(&mut self, node: Node) -> TermId {
        let operand = self.field(node, "operand").unwrap_or(Builder::unknown());
        let operator = node.child_by_field_name("operator").map(|operator| operator.kind());
        let term = match operator {
            Some("&") => Term::Address(operand),
            Some("*") => Term::Dereference(operand),
            Some("<-") => Term::Element { of: operand, part: Part::Value },
            _ => return operand,
        };
        self.b.term(term)
    }

    fn binary(&mut self, node: Node) -> TermId {
        let left = self.field(node, "left").unwrap_or(Builder::unknown());
        let right = self.field(node, "right").unwrap_or(Builder::unknown());
        let operator = node.child_by_field_name("operator").map_or("", |operator| operator.kind());
        let term = match operator {
            "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||" => Term::Literal(Literal::Bool),
            "<<" | ">>" => return left,
            _ => Term::Either(left, right),
        };
        self.b.term(term)
    }
}
