//! Written Go types, struct fields and interface elements.

use super::*;

impl Go<'_, '_> {
    pub(super) fn type_declaration(&mut self, node: Node, flags: Flags) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let Some(ty) = node.child_by_field_name("type") else { return };
        let kind = if ty.kind() == "interface_type" { DeclKind::Interface } else { DeclKind::Type };
        let whole = self.b.span(node);
        let start = self.b.span(name).start;
        let Some(decl) = self.declare(name, kind, flags, whole) else { return };
        if self.b.facts.decls[decl].flags.has(Flags::LOCAL) {
            self.b.facts.decls[decl].visible_from = start;
        }
        let path = self.b.facts.decls[decl].path;
        self.b.enter(ScopeKind::Block, whole);
        self.type_parameters(node);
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
                self.applied(node, base)
            }
            "pointer_type" => {
                let inner = self.only_child(node);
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
                self.b.enter(ScopeKind::Function, self.b.span(node));
                let signature = self.signature(node, self.b.span(node).end);
                self.b.leave();
                self.b.term(Term::Function(signature))
            }
            "struct_type" | "interface_type" => {
                let path = self.b.unnamed_path();
                self.members(node, path, None)
            }
            // A constraint with one element is that type; a union has no members of its own.
            "type_elem" | "type_constraint" | "parenthesized_type" if node.named_child_count() == 1 => {
                self.only_child(node)
            }
            _ => {
                self.children(node);
                Builder::unknown()
            }
        }
    }

    pub(super) fn only_child(&mut self, node: Node) -> TermId {
        first_part(node).map_or(Builder::unknown(), |child| self.node(child))
    }

    fn qualified(&mut self, node: Node) -> TermId {
        let Some(package) = node.child_by_field_name("package") else { return Builder::unknown() };
        let package = self.b.name_term(package, Place::Bare, Usage::Read);
        match node.child_by_field_name("name") {
            Some(name) => self.b.name_term(name, Place::Member(package), Usage::Type),
            None => package,
        }
    }

    pub(super) fn applied(&mut self, node: Node, base: TermId) -> TermId {
        let Some(arguments) = node.child_by_field_name("type_arguments") else { return base };
        let args: Vec<_> = parts(arguments).into_iter().map(|argument| self.node(argument)).collect();
        let args = self.b.list(&args);
        self.b.term(Term::Applied { base, args })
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
        let whole = self.b.span(node);
        let names = parts_of(node, "name");
        let Some(ty) = node.child_by_field_name("type") else { return self.children(node) };
        if names.is_empty() {
            let term = self.embedded(ty, whole);
            let at = Some(self.b.span(ty));
            self.b.facts.bases.push(Base { of: path, kind: BaseKind::Embeds, term, at });
            return;
        }
        let named = self.b.facts.scopes[self.b.scope()].decl.is_some();
        let flags = if named { Flags::MEMBER } else { Flags::MEMBER | Flags::UNLISTED };
        let declared: Vec<_> =
            names.into_iter().filter_map(|name| self.declare(name, DeclKind::Variable, flags, whole)).collect();
        let term = self.node(ty);
        for decl in declared {
            self.b.facts.decls[decl].typing = Typing::Written(term);
        }
    }

    /// An embedded field: one token that uses the type and declares a field of the same name.
    fn embedded(&mut self, node: Node, whole: Span) -> TermId {
        if node.kind() == "generic_type" {
            let base = node.child_by_field_name("type").map(|base| self.embedded(base, whole));
            return self.applied(node, base.unwrap_or(Builder::unknown()));
        }
        let term = self.node(node);
        let name = node.child_by_field_name("name").unwrap_or(node);
        if matches!(name.kind(), "type_identifier") {
            let flags = Flags::MEMBER | Flags::EMBEDDED | Flags::UNLISTED;
            if let Some(field) = self.declare(name, DeclKind::Variable, flags, whole) {
                self.b.facts.decls[field].typing = Typing::Written(term);
            }
        }
        term
    }

    fn interface_method(&mut self, node: Node) {
        let whole = self.b.span(node);
        let Some(name) = node.child_by_field_name("name") else { return self.children(node) };
        let flags = Flags::MEMBER | Flags::METHOD | Flags::SIGNATURE;
        let decl = self.declare(name, DeclKind::Function, flags, whole);
        self.b.enter(ScopeKind::Function, whole);
        let signature = self.signature(node, whole.end);
        self.b.leave();
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(signature);
        }
    }
}
