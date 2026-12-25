//! Expressions and the terms they reduce to.

use super::*;

impl Ecma<'_, '_> {
    pub(super) fn expression(&mut self, node: Node) -> TermId {
        let term = match node.kind() {
            "identifier" => return self.b.name_term(node, Place::Bare, Usage::Read),
            // `#name in value`
            "private_property_identifier" => return self.private_name(node, Builder::unknown()),
            "member_expression" | "nested_identifier" => return self.member_access(node),
            "subscript_expression" => return self.subscript(node),
            "call_expression" => return self.call(node),
            "new_expression" => {
                let class = self.field(node, "constructor").unwrap_or(Builder::unknown());
                let applied = self.applied(node, class);
                let (args, spread) = self.arguments(node);
                self.b.set_usage(class, Usage::Construct((!spread).then_some(args.len() as u16)));
                Term::Construct(applied)
            }
            "arrow_function" => Term::Function(self.callable(node, None, self.receiver)),
            "function_expression" | "generator_function" => return self.function_value(node),
            "object" | "array" => return self.in_context(node, Builder::unknown()),
            "parenthesized_expression" | "non_null_expression" => {
                return self.content(node);
            }
            "as_expression" | "satisfies_expression" => {
                let parts = parts(node);
                return parts.first().map_or(Builder::unknown(), |value| self.converted(*value, parts.get(1).copied()));
            }
            "await_expression" => Term::Await(self.content(node)),
            "assignment_expression" => {
                if let Some(left) = node.child_by_field_name("left") {
                    let target = self.b.text(left);
                    self.publishes |= target.starts_with("module.exports") || target.starts_with("exports.");
                    self.pattern(left, Builder::unknown(), None);
                }
                return self.field(node, "right").unwrap_or(Builder::unknown());
            }
            "ternary_expression" => {
                self.field(node, "condition");
                return self.one_of(node, "consequence", "alternative");
            }
            "binary_expression" => return self.binary(node),
            "this" => return self.this(),
            // In a static member `super` is the base itself, elsewhere a value of it.
            "super" => match self.receiver {
                Receiver { base: Some(base), is_static: true, .. } => return base,
                Receiver { base: Some(base), .. } => Term::Cast(base),
                _ => return Builder::unknown(),
            },
            "string" | "template_string" => {
                for hole in parts(node).into_iter().filter(|part| part.kind() == "template_substitution") {
                    self.node(hole);
                }
                Term::Literal(Literal::String)
            }
            "number" => Term::Literal(Literal::Number),
            "true" | "false" => Term::Literal(Literal::Bool),
            "undefined" => {
                self.b.add_use(node, Place::Bare, Usage::Read);
                Term::Literal(Literal::Nothing)
            }
            "null" => Term::Literal(Literal::Nothing),
            "sequence_expression" => {
                let values: Vec<_> = parts(node).into_iter().map(|part| self.node(part)).collect();
                return values.last().copied().unwrap_or(Builder::unknown());
            }
            // `<Type>value`
            "type_assertion" => {
                let ty = parts(node).first().map(|arguments| self.content(*arguments));
                for value in parts(node).into_iter().skip(1) {
                    self.node(value);
                }
                Term::Cast(ty.unwrap_or(Builder::unknown()))
            }
            // `make<Type>`, whose first part has a field name for some kinds only.
            "instantiation_expression" => {
                let base = self.content(node);
                return self.applied(node, base);
            }
            "regex" => Term::Literal(Literal::Other),
            "jsx_opening_element" | "jsx_self_closing_element" | "jsx_closing_element" => return self.element(node),
            "jsx_attribute" => {
                // A property of the component, whose type is not worked out here.
                for (index, part) in parts(node).into_iter().enumerate() {
                    if index == 0 && part.kind() == "property_identifier" {
                        self.b.add_use(part, Place::Key(Builder::unknown()), Usage::Read);
                    } else {
                        self.node(part);
                    }
                }
                return Builder::unknown();
            }
            _ => return self.written_type(node),
        };
        self.b.term(term)
    }

    fn member_access(&mut self, node: Node) -> TermId {
        let object = node.child_by_field_name("object");
        let of = object.map_or(Builder::unknown(), |object| self.node(object));
        if object.is_some_and(|object| matches!(object.kind(), "as_expression" | "satisfies_expression")) {
            return self.longer_type(node, of);
        }
        let mut name = node.child_by_field_name("property");
        // Behind `typeof` the parser library finds the field of the inner access first.
        if name.map(|name| name.start_byte()) < object.map(|object| object.end_byte()) {
            name = parts_of(node, "property").pop();
        }
        let Some(name) = name else { return of };
        if name.kind() == "private_property_identifier" {
            return self.private_name(name, of);
        }
        self.b.name_term(name, Place::Member(of), Usage::Read)
    }

    /// Only the class around the code can declare `#name`, whatever stands before the dot.
    fn private_name(&mut self, name: Node, of: TermId) -> TermId {
        let of = self.class.map_or(of, |class| self.b.term(Term::This { class, instance: true }));
        self.b.name_term(name, Place::Member(of), Usage::Read)
    }

    /// `value as space.Type`, whose last dot the parser library takes for one behind the whole conversion.
    fn longer_type(&mut self, node: Node, converted: TermId) -> TermId {
        let name = node.child_by_field_name("property");
        let Some((name, Term::Cast(space))) = name.map(|name| (name, self.b.facts.terms[converted])) else {
            return Builder::unknown();
        };
        self.b.set_usage(space, Usage::Qualifier);
        let ty = self.b.name_term(name, Place::Member(space), Usage::Type);
        self.b.term(Term::Cast(ty))
    }

    /// The name of a function expression is known inside it only.
    fn function_value(&mut self, node: Node) -> TermId {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        let name = node.child_by_field_name("name");
        let decl = name.map(|name| self.b.declare(name, DeclKind::Function, Flags::default()));
        let signature = self.callable(node, decl, Receiver::default());
        self.b.leave();
        self.b.term(Term::Function(signature))
    }

    fn converted(&mut self, value: Node, ty: Option<Node>) -> TermId {
        // The type stands behind the value, and an object literal in front of it is read against the type.
        let expected = self.b.term(Term::Unknown);
        let value = self.in_context(value, expected);
        // `as const` has no type.
        let Some(ty) = ty else { return value };
        let ty = self.node(ty);
        self.b.facts.terms[expected] = self.b.facts.terms[ty];
        self.b.term(Term::Cast(ty))
    }

    /// `object["name"]` names a member like `object.name` does.
    fn subscript(&mut self, node: Node) -> TermId {
        let of = self.field(node, "object").unwrap_or(Builder::unknown());
        let Some(index) = node.child_by_field_name("index") else { return of };
        if quoted(index).is_some() {
            return self.b.name_term(index, Place::Member(of), Usage::Read);
        }
        self.node(index);
        self.b.term(Term::Element { of, part: Part::Value })
    }

    fn call(&mut self, node: Node) -> TermId {
        let function = node.child_by_field_name("function");
        let callee = function.map_or(Builder::unknown(), |function| self.node(function));
        let mut applied = self.applied(node, callee);
        if function.is_some_and(|function| matches!(self.b.text(function), "import" | "require")) {
            let first = node.child_by_field_name("arguments").and_then(first_part);
            if let Some(from) = first.filter(|first| first.kind() == "string") {
                self.load(self.string(from), ImportKind::Dynamic);
                applied = Builder::unknown();
            }
        }
        let (args, spread) = self.arguments(node);
        self.b.set_usage(callee, Usage::Call((!spread).then_some(args.len() as u16)));
        let args = self.b.list(&args);
        self.b.term(Term::Call { callee: applied, args })
    }

    /// The terms of the arguments, and whether a spread hides their number.
    fn arguments(&mut self, node: Node) -> (Vec<TermId>, bool) {
        let mut spread = false;
        let mut args = Vec::new();
        for argument in node.child_by_field_name("arguments").into_iter().flat_map(parts) {
            spread |= argument.kind() == "spread_element";
            args.push(self.node(argument));
        }
        (args, spread)
    }

    fn one_of(&mut self, node: Node, left: &str, right: &str) -> TermId {
        let either = [left, right].map(|field| self.field(node, field).unwrap_or(Builder::unknown()));
        let either = self.b.list(&either);
        self.b.term(Term::Union(either))
    }

    fn binary(&mut self, node: Node) -> TermId {
        match node.child_by_field_name("operator").map_or("", |operator| operator.kind()) {
            "||" | "??" => return self.one_of(node, "left", "right"),
            "&&" => {
                self.field(node, "left");
                return self.field(node, "right").unwrap_or(Builder::unknown());
            }
            _ => self.children(node),
        }
        self.b.term(Term::Literal(Literal::Other))
    }

    /// `<Name attribute={value}>`. A lower-case name is an element of the page.
    fn element(&mut self, node: Node) -> TermId {
        let name = node.child_by_field_name("name");
        for part in parts(node) {
            let is_plain = Some(part) == name && part.kind() == "identifier";
            if is_plain && self.b.text(part).starts_with(|first: char| first.is_ascii_lowercase()) {
                // A property of the interface that lists them, which is not looked up here.
                self.b.add_use(part, Place::Key(Builder::unknown()), Usage::Read);
            } else {
                self.node(part);
            }
        }
        Builder::unknown()
    }

    /// Reads a value that stands where a value of the type `expected` belongs.
    pub(super) fn in_context(&mut self, node: Node, expected: TermId) -> TermId {
        let is_deep = !self.b.deeper();
        let term = match node.kind() {
            _ if is_deep => Builder::unknown(),
            "object" => self.object(node, expected),
            "array" => {
                let expected = self.b.term(Term::Element { of: expected, part: Part::Value });
                let elements: Vec<_> = parts(node).into_iter().map(|part| self.in_context(part, expected)).collect();
                let elements = self.b.list(&elements);
                let element = self.b.term(Term::Union(elements));
                self.b.term(Term::Sequence(element))
            }
            _ => self.node(node),
        };
        self.b.shallower();
        term
    }

    fn object(&mut self, node: Node, expected: TermId) -> TermId {
        let path = self.b.unnamed_path();
        self.b.enter(ScopeKind::Type, self.b.span(node));
        self.b.enter_container(path);
        for part in parts(node) {
            match part.kind() {
                "pair" => {
                    let (Some(key), Some(value)) = (part.child_by_field_name("key"), part.child_by_field_name("value"))
                    else {
                        continue;
                    };
                    let (expected, decl) = self.key(key, expected);
                    let value = self.in_context(value, expected);
                    if let Some(decl) = decl {
                        self.b.facts.decls[decl].typing = Typing::Value(value);
                    }
                }
                "shorthand_property_identifier" => {
                    let value = self.b.name_term(part, Place::Bare, Usage::Read);
                    if let (_, Some(decl)) = self.key(part, expected) {
                        self.b.facts.decls[decl].typing = Typing::Value(value);
                    }
                }
                "method_definition" => {
                    if let Some(name) = part.child_by_field_name("name").and_then(key_name) {
                        self.b.add_use(name, Place::Key(expected), Usage::Read);
                    }
                    self.method(part, Receiver::default());
                }
                // `{ ...rest }` has the members of what it spreads.
                _ => {
                    let term = self.content(part);
                    self.b.facts.bases.push(Base { of: path, kind: BaseKind::Extends, term, at: None });
                }
            }
        }
        self.b.leave_container();
        self.b.leave();
        self.b.term(Term::Inline(path))
    }

    /// A key names a property of the type that the literal is written for, and declares one of the literal itself.
    fn key(&mut self, key: Node, expected: TermId) -> (TermId, Option<DeclId>) {
        let Some(name) = key_name(key) else {
            self.children(key);
            return (Builder::unknown(), None);
        };
        let property = self.b.name_term(name, Place::Key(expected), Usage::Read);
        let flags = Flags::MEMBER | Flags::UNLISTED;
        let decl = self.b.declare(name, DeclKind::Variable, flags);
        (property, Some(decl))
    }
}
