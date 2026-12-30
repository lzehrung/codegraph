//! Expressions and the terms they reduce to.

use super::*;

impl Ecma<'_, '_> {
    pub(super) fn expression(&mut self, node: Node) -> TermId {
        let is_link = std::mem::take(&mut self.is_link);
        let term = self.value(node);
        let prefix = if is_link { None } else { self.prefix.take() };
        match prefix {
            Some(Prefix::Await) => self.b.term(Term::Await(term)),
            Some(Prefix::Other) => self.b.term(Term::Literal(Literal::Other)),
            None => term,
        }
    }

    /// Reads an expression that goes on behind this one, and the operator that belongs in front of both.
    fn link(&mut self, node: Node) -> (TermId, Option<Prefix>) {
        self.is_link = true;
        let term = self.node(node);
        self.is_link = false;
        (term, self.prefix.take())
    }

    fn value(&mut self, node: Node) -> TermId {
        let term = match node.kind() {
            "identifier" | "member_expression" if self.is_exports(node) => {
                // Whoever gets the object of all exports can add to it.
                self.publishes = true;
                return self.exports_object(node);
            }
            "identifier" => {
                let id = self.b.add_use(node, Place::Bare, Usage::Read);
                let term = self.b.term(Term::Name(id));
                if let Some((_, ty)) = self.guard.filter(|(name, _)| *name == self.b.facts.uses[id].name) {
                    self.b.facts.hints.push((term, Term::Cast(ty)));
                }
                return term;
            }
            // `#name in value`
            "private_property_identifier" => return self.private_name(node, Builder::unknown()),
            "member_expression" | "nested_identifier" => return self.member_access(node),
            "subscript_expression" => return self.subscript(node),
            "call_expression" => return self.call(node),
            "new_expression" => {
                let class = self.field(node, "constructor").unwrap_or(Builder::unknown());
                let applied = self.applied(node.child_by_field_name("type_arguments"), class);
                let (args, spread) = self.arguments(node, applied);
                self.b.set_usage(class, Usage::Construct(count(args.len()).filter(|_| !spread)));
                Term::Construct(applied, self.b.list(&args))
            }
            "arrow_function" => Term::Function(self.callable(node, None, self.receiver)),
            "function_expression" | "generator_function" => return self.function_value(node),
            "object" | "array" => return self.in_context(node, Builder::unknown()),
            "parenthesized_expression" => {
                let value = self.content(node);
                return self.documented(node).unwrap_or(value);
            }
            "non_null_expression" => {
                let Some(inner) = first_part(node) else { return Builder::unknown() };
                let (term, prefix) = self.link(inner);
                self.prefix = prefix;
                return term;
            }
            "as_expression" | "satisfies_expression" => return self.converted(node, None),
            "await_expression" => Term::Await(self.content(node)),
            "assignment_expression" => return self.assignment(node),
            "ternary_expression" => {
                self.field(node, "condition");
                return self.one_of(node, "consequence", "alternative");
            }
            "binary_expression" => return self.binary(node),
            "this" => return self.this(),
            // In a static member `super` is the base itself, elsewhere a value of it.
            "super" => match self.receiver {
                Receiver { base: Some(base), is_static: true, .. } => return base,
                Receiver { base: Some(base), .. } => Term::InstanceSuper(base),
                _ => return Builder::unknown(),
            },
            "string" | "template_string" => {
                self.text(node);
                for hole in parts(node).filter(|part| part.kind() == "template_substitution") {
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
                let values: Vec<_> = parts(node).map(|part| self.node(part)).collect();
                return values.last().copied().unwrap_or(Builder::unknown());
            }
            // `<Type>value`
            "type_assertion" => {
                let ty = first_part(node).map(|arguments| self.content(arguments));
                for value in parts(node).skip(1) {
                    self.node(value);
                }
                Term::Cast(ty.unwrap_or(Builder::unknown()))
            }
            // `make<Type>`, whose first part has a field name for some kinds only.
            "instantiation_expression" => {
                let base = self.content(node);
                return self.applied(node.child_by_field_name("type_arguments"), base);
            }
            "regex" => Term::Literal(Literal::Other),
            "jsx_opening_element" | "jsx_self_closing_element" | "jsx_closing_element" => return self.element(node),
            "jsx_attribute" => {
                // A property of the component, whose type is not worked out here.
                for (index, part) in parts(node).enumerate() {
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
        let mut name = node.child_by_field_name("property");
        if let Some(converted) = object.filter(|of| matches!(of.kind(), "as_expression" | "satisfies_expression")) {
            return self.converted(converted, name);
        }
        let (of, prefix) = object.map_or((Builder::unknown(), None), |object| self.object_of(object));
        // Behind `typeof` the parser library finds the field of the inner access first.
        if name.map(|name| name.start_byte()) < object.map(|object| object.end_byte()) {
            name = parts_of(node, "property").pop();
        }
        self.prefix = prefix;
        let Some(name) = name else { return of };
        if name.kind() == "private_property_identifier" {
            return self.private_name(name, of);
        }
        let is_type = self.import_type == Some(of) || object.is_some_and(|object| self.is_type_import(object));
        if !is_type {
            return self.b.name_term(name, Place::Member(of), Usage::Read);
        }
        self.b.set_usage(of, Usage::Qualifier);
        let ty = self.b.name_term(name, Place::Member(of), Usage::Type);
        self.import_type = Some(ty);
        ty
    }

    /// What stands before a dot or an index.
    fn object_of(&mut self, node: Node) -> (TermId, Option<Prefix>) {
        if self.is_exports(node) {
            (self.exports_object(node), None)
        } else {
            self.link(node)
        }
    }

    /// Only a class around the code can declare `#name`, whatever stands before the dot: the innermost one that does.
    fn private_name(&mut self, name: Node, of: TermId) -> TermId {
        let spelled = self.b.spelled(name).1;
        let spelled = self.b.facts.name(spelled);
        let declares = |(_, names): &&(TypePath, HashSet<Name>)| names.contains(&spelled);
        let class = self.classes.iter().rev().find(declares).or(self.classes.last()).map(|(class, _)| *class);
        let of = class.map_or(of, |class| self.b.term(Term::This { class, instance: true }));
        self.b.name_term(name, Place::Member(of), Usage::Read)
    }

    /// `value as Type`. The parser library takes the last dot of `value as space.Type` for one behind the whole
    /// conversion, and `longer` is the name that it leaves outside.
    fn converted(&mut self, node: Node, longer: Option<Node>) -> TermId {
        let mut parts = parts(node);
        let Some(value) = parts.next() else { return Builder::unknown() };
        // The type stands behind the value, and an object literal in front of it is read against the type.
        let expected = self.b.term(Term::Unknown);
        let value = self.in_context(value, expected);
        // `as const` has no type.
        let Some(ty) = parts.next() else { return value };
        let mut ty = self.node(ty);
        if let Some(name) = longer {
            self.b.set_usage(ty, Usage::Qualifier);
            ty = self.b.name_term(name, Place::Member(ty), Usage::Type);
        }
        self.b.facts.terms[expected] = self.b.facts.terms[ty];
        // `satisfies` checks a value, which keeps the type that it has.
        if node.kind() == "satisfies_expression" {
            value
        } else {
            self.b.term(Term::Cast(ty))
        }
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

    /// `object["name"]` names a member like `object.name` does.
    fn subscript(&mut self, node: Node) -> TermId {
        let object = node.child_by_field_name("object");
        let (of, prefix) = object.map_or((Builder::unknown(), None), |object| self.object_of(object));
        let Some(index) = node.child_by_field_name("index") else { return of };
        let term = if quoted(index).is_some() {
            self.b.name_term(index, Place::Member(of), Usage::Read)
        } else {
            // `value[is_on ? "on" : "off"]` only takes names, so the element belongs to a term of its own.
            let all = self.b.term(self.b.facts.terms[of]);
            self.naming(Some(Place::Member(of)), |ecma| ecma.node(index));
            let index = (index.kind() == "number").then(|| self.b.text(index).parse().ok()).flatten();
            self.b.term(Term::Element { of: all, part: index.map_or(Part::Value, Part::Nth) })
        };
        self.prefix = prefix;
        term
    }

    fn call(&mut self, node: Node) -> TermId {
        let function = node.child_by_field_name("function");
        let (callee, prefix) = function.map_or((Builder::unknown(), None), |function| self.callee(function));
        let applied = self.applied(node.child_by_field_name("type_arguments"), callee);
        let loaded = self.load_of(node);
        self.handed = self.handed_module(node, callee);
        // `define((require, exports) => …)` is how a module for the loader of a browser gets its own `require`. One for
        // several loaders is `(function (factory) { … })(function (require, exports) { … })`.
        let is_wrapped = |function: &Node| function.kind() == "parenthesized_expression";
        let called = function.filter(is_wrapped).and_then(first_part).or(function);
        if called.is_some_and(|it| FUNCTIONS.contains(&it.kind()) || self.b.text(it) == "define") {
            self.factory =
                node.child_by_field_name("arguments").and_then(|all| parts(all).last()).map(|last| last.id());
        }
        let before = self.b.facts.decls.len();
        let (args, spread) = self.arguments(node, applied);
        let target = args.first().filter(|_| self.b.facts.is_untyped).map(|target| self.b.facts.terms[*target]);
        let is_unknown = !matches!(target, None | Some(Term::Inline(_) | Term::This { .. } | Term::Exports));
        if is_unknown && function.is_some_and(|callee| self.b.text(callee) == "Object.assign") {
            // `Object.assign(window, { app })`
            let Details { decls, given, .. } = &mut *self.b.facts.details;
            let names = decls.as_slice()[before..].iter().filter(|decl| decl.flags.has(Flags::MEMBER));
            given.extend(names.map(|decl| decl.name));
        }
        self.b.set_usage(callee, Usage::Call(count(args.len()).filter(|_| !spread)));
        let args = self.b.list(&args);
        let term = self.b.term(loaded.map_or(Term::Call { callee: applied, args }, Term::Loaded));
        self.prefix = prefix;
        match loaded.and_then(|_| Self::type_around(node)) {
            // A type means the module itself and no promise.
            Some(_) => self.b.term(Term::Await(term)),
            None => term,
        }
    }

    /// The function that gets what `await` would give, by the id of its node, with that value:
    /// `import("./other").then((kit) => …)`. One that reads `arguments` has it without a name.
    fn handed_module(&mut self, node: Node, callee: TermId) -> Option<(usize, TermId)> {
        let facts = &self.b.facts;
        let Term::Name(then) = facts.terms[callee] else { return None };
        let Place::Member(of) = facts.uses[then].place else { return None };
        let is_load = matches!(facts.terms[of], Term::Loaded(import) if !facts.imports[import].by_require());
        let is_then = is_load && facts.text(facts.uses[then].name) == "then";
        let function = node.child_by_field_name("arguments").filter(|_| is_then).and_then(first_part)?;
        let is_named = !self.b.text(function).contains("arguments");
        is_named.then(|| (function.id(), self.b.term(Term::Await(of))))
    }

    /// Reads what a call stands behind, and the operator in front of the whole expression.
    fn callee(&mut self, node: Node) -> (TermId, Option<Prefix>) {
        let (mut callee, mut prefix) = (node, None);
        loop {
            let (operand, operator) = match callee.kind() {
                "await_expression" => (first_part(callee), Prefix::Await),
                "unary_expression" => (first_part(callee), Prefix::Other),
                "binary_expression" => {
                    self.field(callee, "left");
                    (callee.child_by_field_name("right"), Prefix::Other)
                }
                _ => break,
            };
            prefix = prefix.or(Some(operator));
            let Some(operand) = operand else { return (Builder::unknown(), prefix) };
            callee = operand;
        }
        let (term, inner) = self.link(callee);
        (term, prefix.or(inner))
    }

    /// The terms of the arguments, and whether a spread hides their number.
    fn arguments(&mut self, node: Node, callee: TermId) -> (Vec<TermId>, bool) {
        let mut spread = false;
        let mut args = Vec::new();
        for argument in node.child_by_field_name("arguments").into_iter().flat_map(parts) {
            spread |= argument.kind() == "spread_element";
            if !spread && !self.b.facts.is_untyped && FUNCTIONS.contains(&argument.kind()) {
                let parameter = self.b.term(Term::Unknown);
                let hint = Term::Element { of: callee, part: Part::Nth(args.len() as u32) };
                self.b.facts.hints.push((parameter, hint));
                self.callback = Some((argument.id(), parameter));
            }
            args.push(self.naming(None, |ecma| ecma.node(argument)));
        }
        (args, spread)
    }

    fn one_of(&mut self, node: Node, left: &str, right: &str) -> TermId {
        let either = [left, right].map(|field| self.field(node, field).unwrap_or(Builder::unknown()));
        let either = self.b.list(&either);
        self.b.term(Term::OneOf(either))
    }

    fn binary(&mut self, node: Node) -> TermId {
        match node.child_by_field_name("operator").map_or("", |operator| operator.kind()) {
            "||" | "??" => return self.one_of(node, "left", "right"),
            "&&" => {
                self.field(node, "left");
                return self.field(node, "right").unwrap_or(Builder::unknown());
            }
            // A string is at most a part of what comes out.
            _ => self.naming(None, |ecma| ecma.children(node)),
        }
        self.b.term(Term::Literal(Literal::Other))
    }

    /// `<Name attribute={value}>`. A lower-case name is an element of the page.
    fn element(&mut self, node: Node) -> TermId {
        let name = node.child_by_field_name("name");
        for part in parts(node) {
            let is_plain = Some(part) == name && part.kind() == "identifier";
            if !is_plain {
                self.node(part);
            } else if is_intrinsic_element_name(self.b.text(part)) {
                // A property of the interface that lists them, which is not looked up here.
                self.b.add_use(part, Place::Key(Builder::unknown()), Usage::Read);
            } else {
                self.b.add_use(part, Place::Bare, Usage::ElementName);
            }
        }
        Builder::unknown()
    }

    /// Reads a value that stands where a value of the type `expected` belongs.
    pub(super) fn in_context(&mut self, node: Node, expected: TermId) -> TermId {
        match node.kind() {
            "object" => self.object(node, expected, None),
            "array" => {
                let is_asked = self.is_asked(expected);
                let element = Term::Element { of: expected, part: Part::Value };
                let expected = if is_asked { self.b.term(element) } else { expected };
                let elements: Vec<_> = parts(node).map(|part| self.in_context(part, expected)).collect();
                if elements.is_empty() {
                    // What an array holds that starts without anything is not written here.
                    return self.b.term(Term::Sequence(Builder::unknown()));
                }
                let elements = self.b.list(&elements);
                let element = self.b.term(Term::OneOf(elements));
                let element = self.b.term(Term::TypeOf(element));
                self.b.term(Term::Sequence(element))
            }
            _ => self.node(node),
        }
    }

    /// The type that a comment gives a declaration or a value, which nobody here reads: `/** @type {Row} */ const row`.
    pub(super) fn documented(&self, node: Node) -> Option<TermId> {
        const AROUND: [&str; 9] = [
            "assignment_expression",
            "export_statement",
            "expression_statement",
            "field_definition",
            "lexical_declaration",
            "pair",
            "parenthesized_expression",
            "variable_declaration",
            "variable_declarator",
        ];
        let mut around = std::iter::successors(Some(node).filter(|_| self.has_documented_types), |node| {
            node.parent().filter(|around| AROUND.contains(&around.kind()))
        });
        let is_typed = around.any(|node| {
            let comment = self.b.docs.before(node.start_byte(), self.b.source);
            comment.is_some_and(comments::gives_type)
        });
        is_typed.then(Builder::unknown)
    }

    /// Whether anything can ask for the properties of a literal that stands for a value of the type `expected`. Without a
    /// type around it, its keys name nothing but its own properties.
    fn is_asked(&self, expected: TermId) -> bool {
        self.b.facts.terms[expected] != Term::Literal(Literal::Nothing)
    }

    /// An object literal for a value of the type `expected`. Its members belong to `path`, or to a type of its own.
    pub(super) fn object(&mut self, node: Node, expected: TermId, path: Option<TypePath>) -> TermId {
        let path = path.unwrap_or_else(|| self.b.unnamed_path());
        self.b.enter(ScopeKind::Type, self.b.span(node));
        self.b.enter_container(path);
        for part in parts(node) {
            match part.kind() {
                "pair" => {
                    let (Some(key), Some(value)) = (part.child_by_field_name("key"), part.child_by_field_name("value"))
                    else { continue };
                    let (expected, decl) = self.key(key, expected);
                    let documented = self.documented(part);
                    // What a module exports goes by its key.
                    let own = decl.filter(|_| path == EXPORTS_PATH);
                    let value = self.value_of(value, own, Some(documented.unwrap_or(expected)));
                    let value = documented.unwrap_or_else(|| self.b.kept(value));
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
                        self.asked_key(name, expected);
                    }
                    self.method(part, part, Receiver::default());
                }
                // `{ ...rest }` has the members of what it spreads.
                _ => {
                    let term = self.content(part);
                    self.b.base(path, BaseKind::Extends, term, None);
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
            self.naming(MEMBER, |ecma| ecma.children(key));
            return (Builder::unknown(), None);
        };
        let property = self.asked_key(name, expected);
        let flags = Flags::MEMBER | Flags::UNLISTED;
        let decl = self.b.declare(name, DeclKind::Variable, flags);
        (property, Some(decl))
    }

    fn asked_key(&mut self, name: Node, expected: TermId) -> TermId {
        if self.is_asked(expected) {
            return self.b.name_term(name, Place::Key(expected), Usage::Read);
        }
        self.b.lacks(name, Roles::KEY);
        expected
    }
}
