//! Written Go types, struct fields and interface elements.

use super::*;

impl Go<'_, '_> {
    pub(super) fn type_declaration(&mut self, node: Node, flags: Flags) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let Some(ty) = node.child_by_field_name("type") else { return };
        let kind = if ty.kind() == "interface_type" { DeclKind::Interface } else { DeclKind::Type };
        let whole = self.b.span(node);
        let start = self.b.span(name).start;
        let Some(decl) = self.declare(name, kind, flags) else {
            // `type _ = Type` declares nothing and still uses the type.
            self.b.enter(ScopeKind::Head, whole);
            self.type_parameters(node, None);
            self.node(ty);
            return self.b.leave();
        };
        if self.b.facts.decls[decl].flags.has(Flags::LOCAL) {
            self.b.facts.decls[decl].visible_from = start;
        }
        let path = self.b.facts.decls[decl].path;
        self.b.enter(ScopeKind::Head, whole);
        let receiver_type = !self.b.facts.decls[decl].flags.has(Flags::LOCAL | Flags::ALIAS);
        self.type_parameters(node, receiver_type.then_some(decl));
        let term = match ty.kind() {
            "struct_type" | "interface_type" => self.members(ty, path, Some(decl)),
            _ => {
                let term = self.node(ty);
                let how = if flags.has(Flags::ALIAS) { BaseKind::Same } else { BaseKind::Defines };
                self.b.facts.bases.push(Base { of: path, kind: how, term, at: None });
                term
            }
        };
        self.b.leave();
        self.b.facts.decls[decl].typing = Typing::Written(term);
    }

    pub(super) fn written_type(&mut self, node: Node) -> TermId {
        match node.kind() {
            "type_identifier" => self.b.name_term(node, Place::Bare, Usage::Type),
            "qualified_type" => self.qualified(node),
            "generic_type" => {
                let base = self.field(node, "type").unwrap_or(Builder::unknown());
                self.applied(node.child_by_field_name("type_arguments"), base)
            }
            "pointer_type" => {
                let inner = self.content(node);
                self.b.term(Term::Pointer(inner))
            }
            "slice_type" | "array_type" | "implicit_length_array_type" => {
                self.field(node, "length");
                let element = self.field(node, "element").unwrap_or(Builder::unknown());
                self.b.term(Term::Sequence(element))
            }
            "channel_type" => {
                let element = self.field(node, "value").unwrap_or(Builder::unknown());
                self.b.term(Term::Channel(element))
            }
            "map_type" => {
                let key = self.field(node, "key").unwrap_or(Builder::unknown());
                let value = self.field(node, "value").unwrap_or(Builder::unknown());
                self.b.term(Term::Map(key, value))
            }
            "function_type" => {
                let whole = self.b.span(node);
                let scope = self.b.enter(ScopeKind::Function, whole);
                self.b.facts.scopes[scope].body = whole.end;
                let signature = self.signature(node, whole.end);
                self.b.leave();
                self.b.term(Term::Function(signature))
            }
            "struct_type" | "interface_type" => {
                let path = self.b.unnamed_path();
                self.members(node, path, None)
            }
            kind if TRANSPARENT.contains(&kind) => self.content(node),
            _ => Builder::unknown(),
        }
    }

    fn qualified(&mut self, node: Node) -> TermId {
        let Some(package) = node.child_by_field_name("package") else { return Builder::unknown() };
        let package = self.b.name_term(package, Place::Bare, Usage::Qualifier);
        match node.child_by_field_name("name") {
            Some(name) => self.b.name_term(name, Place::Member(package), Usage::Type),
            None => package,
        }
    }

    fn members(&mut self, node: Node, path: TypePath, decl: Option<DeclId>) -> TermId {
        let scope = self.b.enter(ScopeKind::Type, self.b.span(node));
        self.b.facts.scopes[scope].decl = decl;
        self.b.enter_container(path);
        for part in parts(node) {
            match part.kind() {
                "field_declaration_list" => {
                    for field in parts(part) {
                        self.fields(field, path);
                    }
                }
                "method_elem" => self.interface_method(part),
                _ => {
                    let term = self.node(part);
                    if part.kind() == "type_elem" && part.named_child_count() == 1 {
                        let at = Some(self.b.span(part));
                        self.b.facts.bases.push(Base { of: path, kind: BaseKind::Embeds, term, at });
                    }
                }
            }
        }
        self.b.leave_container();
        self.b.leave();
        self.b.term(Term::Inline(path))
    }

    fn fields(&mut self, node: Node, path: TypePath) {
        let names = parts_of(node, "name");
        let Some(ty) = node.child_by_field_name("type") else { return };
        if names.is_empty() {
            let (mut term, field) = self.embedded(ty);
            // The grammar puts the `*` on the field declaration, not on its type.
            let mut cursor = node.walk();
            if node.children(&mut cursor).any(|child| child.kind() == "*") {
                term = self.b.term(Term::Pointer(term));
            }
            if let Some(field) = field {
                self.b.facts.decls[field].typing = Typing::Written(term);
            }
            // The arguments of `Box[int]` are no part of the relation.
            let named = ty.child_by_field_name("type").filter(|_| ty.kind() == "generic_type").unwrap_or(ty);
            let at = Some(self.b.span(named));
            self.b.facts.bases.push(Base { of: path, kind: BaseKind::Embeds, term, at });
            return;
        }
        let named = self.b.facts.scopes[self.b.scope()].decl.is_some();
        let flags = if named { Flags::MEMBER } else { Flags::MEMBER | Flags::UNLISTED };
        let declared: Vec<_> =
            names.into_iter().filter_map(|name| self.declare(name, DeclKind::Variable, flags)).collect();
        let term = self.node(ty);
        for decl in declared {
            self.b.facts.decls[decl].typing = Typing::Written(term);
        }
    }

    /// An embedded field: one token that uses the type and declares a field of the same name.
    fn embedded(&mut self, node: Node) -> (TermId, Option<DeclId>) {
        if node.kind() == "generic_type" {
            let (base, field) =
                node.child_by_field_name("type").map_or_else(|| (Builder::unknown(), None), |base| self.embedded(base));
            return (self.applied(node.child_by_field_name("type_arguments"), base), field);
        }
        // Both roles come from this one rule, so the token cannot be left with half of them.
        let term = match node.kind() {
            "type_identifier" => self.b.name_term(node, Place::Bare, Usage::Type),
            "qualified_type" => self.qualified(node),
            _ => return (self.node(node), None),
        };
        let name = node.child_by_field_name("name").unwrap_or(node);
        let flags = Flags::MEMBER | Flags::EMBEDDED | Flags::UNLISTED;
        let field = (name.kind() == "type_identifier").then(|| self.declare(name, DeclKind::Variable, flags)).flatten();
        (term, field)
    }

    /// The types that a constraint allows, or the interface that another one embeds. Code that has any of them converts
    /// from one to the other without their names, so each counts as called.
    pub(super) fn elements(&mut self, node: Node) -> TermId {
        let terms: Vec<_> = parts(node).into_iter().map(|part| self.node(part)).collect();
        for &callee in &terms {
            let args = self.b.list(&[Builder::unknown()]);
            self.b.term(Term::Call { callee, args });
        }
        // A union has no members of its own.
        if let [only] = terms[..] {
            only
        } else {
            Builder::unknown()
        }
    }

    fn interface_method(&mut self, node: Node) {
        let whole = self.b.span(node);
        let Some(name) = node.child_by_field_name("name") else { return };
        let flags = Flags::MEMBER | Flags::METHOD | Flags::SIGNATURE;
        let decl = self.declare(name, DeclKind::Function, flags);
        let scope = self.b.enter(ScopeKind::Function, whole);
        self.b.facts.scopes[scope].body = whole.end;
        let signature = self.signature(node, whole.end);
        self.b.leave();
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(signature);
        }
    }
}
