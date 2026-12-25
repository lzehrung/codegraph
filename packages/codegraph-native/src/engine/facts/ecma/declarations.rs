//! Functions, classes, types, variables and binding patterns.

use super::*;

impl Ecma<'_, '_> {
    /// Takes `source` apart. Without a binding the pattern assigns to names that exist.
    pub(super) fn pattern(&mut self, node: Node, source: TermId, binding: Option<Binding>) {
        if self.b.deeper() {
            self.take_apart(node, source, binding);
        }
        self.b.shallower();
    }

    fn take_apart(&mut self, node: Node, source: TermId, binding: Option<Binding>) {
        match node.kind() {
            "identifier" => self.pattern_name(node, source, binding),
            "shorthand_property_identifier_pattern" => {
                let value = self.b.term(Term::Unknown);
                self.pattern_name(node, value, binding);
                let property = self.b.add_use(node, Place::Member(source), Usage::Read);
                self.b.facts.terms[value] = Term::Name(property);
            }
            "object_pattern" => {
                for part in parts(node) {
                    self.pattern(part, source, binding);
                }
            }
            "array_pattern" => {
                for part in parts(node) {
                    let is_rest = part.kind() == "rest_pattern";
                    let element = self.b.term(Term::Element { of: source, part: Part::Value });
                    self.pattern(part, if is_rest { source } else { element }, binding);
                }
            }
            "pair_pattern" => {
                let property = node.child_by_field_name("key").map(|key| self.property(key, source));
                if let Some(value) = node.child_by_field_name("value") {
                    self.pattern(value, property.unwrap_or(Builder::unknown()), binding);
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(left) = node.child_by_field_name("left") {
                    self.pattern(left, source, binding);
                }
                self.field(node, "right");
            }
            "rest_pattern" => {
                if let Some(inner) = node.named_child(0) {
                    self.pattern(inner, source, binding);
                }
            }
            _ => {
                let target = self.node(node);
                self.b.set_usage(target, Usage::Write);
            }
        }
    }

    fn pattern_name(&mut self, node: Node, value: TermId, binding: Option<Binding>) {
        let Some(Binding { flags, whole, scope }) = binding else {
            self.b.add_use(node, Place::Bare, Usage::Write);
            return;
        };
        let decl = self.b.declare_in(node, DeclKind::Variable, flags, whole, scope, self.b.container());
        self.b.facts.decls[decl].typing = Typing::Value(value);
    }

    /// The name in a key position as a member of `of`. A computed name is an expression of its own.
    fn property(&mut self, key: Node, of: TermId) -> TermId {
        match key_name(key) {
            Some(name) => self.b.name_term(name, Place::Member(of), Usage::Read),
            None => {
                self.children(key);
                Builder::unknown()
            }
        }
    }

    pub(super) fn variable(&mut self, node: Node, scope: ScopeId) {
        let Some(name) = node.child_by_field_name("name") else { return self.children(node) };
        let whole = self.b.span(node);
        let decl = DeclId::new(self.b.facts.decls.len());
        let source = self.b.term(Term::Unknown);
        self.pattern(name, source, Some(Binding { flags: Flags::default(), whole, scope }));
        let is_single = name.kind() == "identifier";
        // What the value declares belongs to the variable, so its identity does not depend on what stands before.
        self.b.enter_container(if is_single { self.b.facts.decls[decl].path } else { self.b.container() });
        let written = self.field(node, "type");
        let value = self.first_value(node, is_single.then_some(decl), written);
        self.b.leave_container();
        self.b.facts.terms[source] = self.typed(written, value);
    }

    /// Reads the value that a declaration starts with. A function without a name goes by the name of the declaration.
    fn first_value(&mut self, node: Node, decl: Option<DeclId>, written: Option<TermId>) -> Option<TermId> {
        let value = node.child_by_field_name("value")?;
        let receiver = match value.kind() {
            "arrow_function" => Some(self.receiver),
            "function_expression" | "generator_function" => Some(Receiver::default()),
            _ => None,
        };
        if let (Some(receiver), Some(decl)) = (receiver, decl) {
            self.b.facts.decls[decl].flags |= Flags::CALLABLE;
            if value.child_by_field_name("name").is_none() {
                let signature = self.callable(value, Some(decl), receiver);
                return Some(self.b.term(Term::Function(signature)));
            }
        }
        Some(self.in_context(value, written.unwrap_or(Builder::unknown())))
    }

    /// The term of something with a written type, a value, both or neither.
    fn typed(&self, written: Option<TermId>, value: Option<TermId>) -> Term {
        match (written, value) {
            (Some(ty), _) => Term::Cast(ty),
            (None, Some(value)) => self.b.facts.terms[value],
            (None, None) => Term::Unknown,
        }
    }

    pub(super) fn function(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return self.children(node) };
        let flags = if node.kind() == "function_signature" { Flags::SIGNATURE } else { Flags::default() };
        let decl = self.b.declare(name, DeclKind::Function, flags, self.b.span(node));
        self.callable(node, Some(decl), Receiver::default());
    }

    /// Reads type parameters, parameters, return type and body of anything that can be called.
    pub(super) fn callable(&mut self, node: Node, decl: Option<DeclId>, receiver: Receiver) -> SignatureId {
        let outer = std::mem::replace(&mut self.receiver, receiver);
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].decl = decl;
        self.b.facts.scopes[scope].is_arrow = node.kind() == "arrow_function";
        self.b.enter_container(decl.map_or(self.b.container(), |decl| self.b.facts.decls[decl].path));
        self.type_parameters(node);
        let mut signature = Signature { max_args: Some(0), ..Signature::default() };
        let mut params = Vec::new();
        if let Some(single) = node.child_by_field_name("parameter") {
            let whole = self.b.span(single);
            let binding = Binding { flags: Flags::PARAMETER, whole, scope };
            self.pattern(single, Builder::unknown(), Some(binding));
            params.push(Builder::unknown());
            (signature.min_args, signature.max_args) = (1, Some(1));
        }
        for parameter in node.child_by_field_name("parameters").into_iter().flat_map(parts) {
            params.extend(self.parameter(parameter, &mut signature));
        }
        // Without a written type nothing is claimed about the result.
        let result = self.field(node, "return_type").or_else(|| self.field(node, "type"));
        let result = result.unwrap_or(Builder::unknown());
        signature.params = self.b.list(&params);
        signature.results = self.b.list(&[result]);
        match node.child_by_field_name("body") {
            Some(block) if block.kind() == "statement_block" => self.children(block),
            Some(value) => {
                self.node(value);
            }
            None => {}
        }
        self.b.leave_container();
        self.b.leave();
        self.receiver = outer;
        let id = self.b.facts.signatures.push(signature);
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(id);
        }
        id
    }

    /// Declares a parameter, counts it and returns its type. `this` is not one that a caller passes.
    fn parameter(&mut self, node: Node, signature: &mut Signature) -> Option<TermId> {
        for decorator in parts_of(node, "decorator") {
            self.node(decorator);
        }
        // JavaScript writes the pattern without a node around it.
        let is_wrapped = matches!(node.kind(), "required_parameter" | "optional_parameter");
        let pattern = if is_wrapped { node.child_by_field_name("pattern") } else { Some(node) };
        let Some(pattern) = pattern.filter(|pattern| pattern.kind() != "this") else {
            self.children(node);
            return None;
        };
        let whole = self.b.span(node);
        let scope = self.b.scope();
        let source = self.b.term(Term::Unknown);
        let is_property =
            ["accessibility_modifier", "override_modifier", "readonly"].iter().any(|kind| has_token(node, kind));
        let class = self.b.facts.scopes[scope].parent.filter(|_| is_property).zip(self.receiver.class);
        if let Some((body, path)) = class {
            // `constructor(private store: Store)` declares a field with the same token.
            let field = self.b.declare_in(pattern, DeclKind::Variable, Flags::MEMBER, whole, body, path);
            self.b.facts.decls[field].typing = Typing::Value(source);
        }
        let listed = if class.is_some() { Flags::PARAMETER | Flags::UNLISTED } else { Flags::PARAMETER };
        self.pattern(pattern, source, Some(Binding { flags: listed, whole, scope }));
        let written = self.field(node, "type");
        let value = node.child_by_field_name("value");
        let is_rest = pattern.kind() == "rest_pattern";
        let is_optional = value.is_some() || matches!(node.kind(), "optional_parameter" | "assignment_pattern");
        signature.max_args = if is_rest { None } else { signature.max_args.map(|most| most + 1) };
        // Whatever stands before a required parameter must be passed as well.
        if let (false, false, Some(count)) = (is_rest, is_optional, signature.max_args) {
            signature.min_args = count;
        }
        let value = value.map(|value| self.in_context(value, written.unwrap_or(Builder::unknown())));
        self.b.facts.terms[source] = self.typed(written, value);
        Some(written.unwrap_or(Builder::unknown()))
    }

    /// A class declaration or expression. The term means the class itself, as its static `this` does.
    pub(super) fn class(&mut self, node: Node) -> TermId {
        let whole = self.b.span(node);
        for decorator in parts_of(node, "decorator") {
            self.node(decorator);
        }
        let is_value = node.kind() == "class";
        if is_value {
            self.b.enter(ScopeKind::Block, whole);
        }
        let name = node.child_by_field_name("name");
        let decl = name.map(|name| self.b.declare(name, DeclKind::Class, Flags::default(), whole));
        let path = self.b.path_or_unnamed(decl);
        self.b.enter(ScopeKind::Block, whole);
        self.b.enter_container(path);
        self.type_parameters(node);
        let mut base = None;
        for clause in parts(node).into_iter().filter(|part| part.kind() == "class_heritage").flat_map(parts) {
            match clause.kind() {
                "implements_clause" => self.bases(clause, path, BaseKind::Implements),
                "extends_clause" => {
                    for value in parts_of(clause, "value") {
                        let term = self.base(value, path, BaseKind::Extends);
                        base = base.or(Some(term));
                    }
                    for arguments in parts_of(clause, "type_arguments") {
                        self.children(arguments);
                    }
                }
                // JavaScript has no clause of its own around the base.
                _ => base = Some(self.base(clause, path, BaseKind::Extends)),
            }
        }
        if let Some(body) = node.child_by_field_name("body") {
            let outer = self.class.replace(path);
            self.members(body, path, decl, base);
            self.class = outer;
        }
        self.b.leave_container();
        self.b.leave();
        if is_value {
            self.b.leave();
        }
        self.b.term(Term::This { class: path, instance: false })
    }

    fn base(&mut self, node: Node, of: TypePath, kind: BaseKind) -> TermId {
        let term = self.node(node);
        let mut name = term;
        if let Term::Applied { base, .. } = self.b.facts.terms[term] {
            name = base;
        }
        self.b.set_usage(name, Usage::Base);
        let at = Some(self.b.span(node));
        self.b.facts.bases.push(Base { of, kind, term, at });
        term
    }

    pub(super) fn bases(&mut self, clause: Node, of: TypePath, kind: BaseKind) {
        for ty in parts(clause) {
            self.base(ty, of, kind);
        }
    }

    pub(super) fn members(&mut self, body: Node, path: TypePath, decl: Option<DeclId>, base: Option<TermId>) {
        let scope = self.b.enter(ScopeKind::Type, self.b.span(body));
        self.b.facts.scopes[scope].decl = decl;
        self.b.enter_container(path);
        for part in parts(body) {
            let receiver = Receiver { class: Some(path), base, is_static: has_token(part, "static") };
            match part.kind() {
                "method_definition" | "method_signature" | "abstract_method_signature" => self.method(part, receiver),
                "public_field_definition" | "field_definition" | "property_signature" => {
                    self.member_field(part, receiver)
                }
                "call_signature" | "construct_signature" => {
                    self.callable(part, None, receiver);
                }
                "class_static_block" => {
                    let outer = std::mem::replace(&mut self.receiver, Receiver { is_static: true, ..receiver });
                    self.children(part);
                    self.receiver = outer;
                }
                _ => {
                    self.node(part);
                }
            }
        }
        self.b.leave_container();
        self.b.leave();
    }

    /// Declares a member whose name is spelled out. A computed name is only read.
    fn member(&mut self, node: Node, kind: DeclKind, receiver: Receiver) -> Option<DeclId> {
        let key = node.child_by_field_name("name").or_else(|| node.child_by_field_name("property"))?;
        let Some(name) = key_name(key) else {
            self.children(key);
            return None;
        };
        let mut flags = Flags::MEMBER;
        if receiver.is_static {
            flags |= Flags::STATIC;
        }
        if name.kind() == "private_property_identifier" {
            flags |= Flags::PRIVATE;
        }
        Some(self.b.declare(name, kind, flags, self.b.span(node)))
    }

    pub(super) fn method(&mut self, node: Node, receiver: Receiver) {
        let decl = self.member(node, DeclKind::Function, receiver);
        let signature = self.callable(node, decl, receiver);
        let Some(decl) = decl else { return };
        let is_overridable = node.kind() == "abstract_method_signature" || has_token(node, "override_modifier");
        let flags = &mut self.b.facts.decls[decl].flags;
        *flags |= Flags::METHOD;
        if node.child_by_field_name("body").is_none() {
            *flags |= Flags::SIGNATURE;
        }
        if is_overridable {
            *flags |= Flags::OVERRIDABLE;
        }
        // An accessor is read like a field: a getter has the type it returns, a setter the type it takes.
        let Signature { params, results, .. } = self.b.facts.signatures[signature];
        let accessor = if has_token(node, "get") { Some(results) } else { has_token(node, "set").then_some(params) };
        if let Some(&ty) = accessor.and_then(|list| self.b.facts.list(list).first()) {
            self.b.facts.decls[decl].typing = Typing::Written(ty);
        }
    }

    fn member_field(&mut self, node: Node, receiver: Receiver) {
        let decl = self.member(node, DeclKind::Variable, receiver);
        let written = self.field(node, "type");
        let outer = std::mem::replace(&mut self.receiver, receiver);
        let value = self.first_value(node, decl, written);
        self.receiver = outer;
        let Some(decl) = decl else { return };
        let typed = self.typed(written, value);
        let source = self.b.term(typed);
        let decl = &mut self.b.facts.decls[decl];
        decl.typing = Typing::Value(source);
        if node.kind() == "property_signature" {
            decl.flags |= Flags::STRUCTURAL;
        }
    }
}
