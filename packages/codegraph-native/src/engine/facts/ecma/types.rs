//! Written types, and the declarations that only name one.

use super::*;

impl Ecma<'_, '_> {
    /// An interface or a type alias. An object type behind an alias has the alias as its container, like an interface.
    pub(super) fn named_type(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return self.children(node) };
        let whole = self.b.span(node);
        let is_alias = node.kind() == "type_alias_declaration";
        let (kind, flags) =
            if is_alias { (DeclKind::Type, Flags::ALIAS) } else { (DeclKind::Interface, Flags::default()) };
        let decl = self.b.declare(name, kind, flags, whole);
        let path = self.b.facts.decls[decl].path;
        self.b.enter(ScopeKind::Block, whole);
        self.type_parameters(node);
        for clause in parts(node).into_iter().filter(|part| part.kind() == "extends_type_clause") {
            self.bases(clause, path, BaseKind::Extends);
        }
        match node.child_by_field_name("value") {
            Some(value) if value.kind() != "object_type" => {
                let ty = self.node(value);
                self.b.facts.decls[decl].typing = Typing::Written(ty);
            }
            body => {
                if let Some(body) = body.or_else(|| node.child_by_field_name("body")) {
                    self.members(body, path, Some(decl), None);
                }
                let ty = self.b.term(Term::Inline(path));
                self.b.facts.decls[decl].typing = Typing::Written(ty);
            }
        }
        self.b.leave();
    }

    pub(super) fn enumeration(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return self.children(node) };
        let decl = self.b.declare(name, DeclKind::Enum, Flags::default(), self.b.span(node));
        let Some(body) = node.child_by_field_name("body") else { return };
        let scope = self.b.enter(ScopeKind::Type, self.b.span(body));
        self.b.facts.scopes[scope].decl = Some(decl);
        self.b.enter_container(self.b.facts.decls[decl].path);
        let number = self.b.term(Term::Literal(Literal::Number));
        for part in parts(body) {
            if let Some(name) = key_name(part.child_by_field_name("name").unwrap_or(part)) {
                let member = self.b.declare(name, DeclKind::Variable, Flags::MEMBER, self.b.span(part));
                self.b.facts.decls[member].typing = Typing::Written(number);
            }
            self.field(part, "value");
        }
        self.b.leave_container();
        self.b.leave();
    }

    /// `namespace A.B {}` and `declare module "x" {}`. Only a plain name is one that code here can use.
    pub(super) fn namespace(&mut self, node: Node) {
        let whole = self.b.span(node);
        let name = node.child_by_field_name("name");
        let decl = name
            .filter(|name| name.kind() == "identifier")
            .map(|name| self.b.declare(name, DeclKind::Namespace, Flags::default(), whole));
        let path = self.b.path_or_unnamed(decl);
        self.b.enter_container(path);
        self.field(node, "body");
        self.b.leave_container();
    }

    pub(super) fn type_parameters(&mut self, node: Node) {
        for parameter in node.child_by_field_name("type_parameters").into_iter().flat_map(parts) {
            let Some(name) = parameter.child_by_field_name("name") else { continue };
            let decl = self.type_parameter(name, parameter);
            if let Some(constraint) = self.field(parameter, "constraint") {
                self.b.facts.decls[decl].typing = Typing::Written(constraint);
            }
            self.field(parameter, "value");
        }
    }

    fn type_parameter(&mut self, name: Node, whole: Node) -> DeclId {
        self.b.declare(name, DeclKind::Type, Flags::TYPE_PARAMETER, self.b.span(whole))
    }

    pub(super) fn written_type(&mut self, node: Node) -> TermId {
        let term = match node.kind() {
            "type_identifier" => return self.b.name_term(node, Place::Bare, Usage::Type),
            "nested_type_identifier" => {
                let of = self.field(node, "module").unwrap_or(Builder::unknown());
                let Some(name) = node.child_by_field_name("name") else { return of };
                return self.b.name_term(name, Place::Member(of), Usage::Type);
            }
            "type_annotation" | "parenthesized_type" | "readonly_type" | "constraint" | "default_type"
            | "optional_type" => return node.named_child(0).map_or(Builder::unknown(), |inner| self.node(inner)),
            "generic_type" => {
                let base = self.field(node, "name").unwrap_or(Builder::unknown());
                return self.applied(node, base);
            }
            "array_type" => Term::Sequence(node.named_child(0).map_or(Builder::unknown(), |inner| self.node(inner))),
            "union_type" => {
                let parts: Vec<_> = parts(node).into_iter().map(|part| self.node(part)).collect();
                Term::Union(self.b.list(&parts))
            }
            "object_type" => {
                let path = self.b.unnamed_path();
                self.members(node, path, None, None);
                Term::Inline(path)
            }
            "function_type" | "constructor_type" => Term::Function(self.callable(node, None, self.receiver)),
            "type_query" => Term::TypeOf(node.named_child(0).map_or(Builder::unknown(), |inner| self.node(inner))),
            "this_type" => return self.this(),
            "literal_type" => Term::Literal(Literal::Other),
            // Nothing is known about `any`, `unknown` and `object`; the other predefined types have no members here.
            "predefined_type" if !matches!(self.b.text(node), "any" | "unknown" | "object") => {
                Term::Literal(Literal::Other)
            }
            "type_predicate" | "type_predicate_annotation" | "asserts" | "asserts_annotation" => {
                self.children(node);
                Term::Literal(Literal::Bool)
            }
            // `infer T` and `[K in Keys]` declare their name for the type around them.
            "infer_type" => {
                if let Some(name) = node.named_child(0) {
                    self.type_parameter(name, node);
                }
                for constraint in parts(node).into_iter().skip(1) {
                    self.node(constraint);
                }
                return Builder::unknown();
            }
            "mapped_type_clause" => {
                if let Some(name) = node.child_by_field_name("name") {
                    self.type_parameter(name, node);
                }
                self.field(node, "type");
                self.field(node, "alias");
                return Builder::unknown();
            }
            // The name in `[key: string]` only describes the key.
            "index_signature" => {
                let name = node.child_by_field_name("name");
                for part in parts(node).into_iter().filter(|part| Some(*part) != name) {
                    self.node(part);
                }
                return Builder::unknown();
            }
            "conditional_type" => {
                self.scoped(node);
                return Builder::unknown();
            }
            // A form without a rule still has names in it, which must be found.
            _ => {
                self.children(node);
                return Builder::unknown();
            }
        };
        self.b.term(term)
    }

    pub(super) fn applied(&mut self, node: Node, base: TermId) -> TermId {
        let Some(arguments) = node.child_by_field_name("type_arguments") else { return base };
        let args: Vec<_> = parts(arguments).into_iter().map(|argument| self.node(argument)).collect();
        let args = self.b.list(&args);
        self.b.term(Term::Applied { base, args })
    }

    pub(super) fn this(&mut self) -> TermId {
        let Some(class) = self.receiver.class else { return Builder::unknown() };
        self.b.term(Term::This { class, instance: !self.receiver.is_static })
    }
}
