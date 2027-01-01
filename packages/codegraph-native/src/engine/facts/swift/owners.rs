//! The head of an extension is a use. Its block is indexed by the last
//! component, then joined to the resolved type, never to the spelling alone.
use super::*;

impl Swift<'_, '_> {
    pub(super) fn nominal(&mut self, node: Node) {
        let Some(head) = named(node) else { return };
        if let Some(attrs) = child(node, "modifiers") { self.node(attrs); }
        let mut flags = self.flags(node);
        if child(node, "modifiers").into_iter().flat_map(parts).any(|part| self.b.text(part) == "@propertyWrapper") {
            flags |= marks::WRAPPER;
        }
        let keyword = node.child_by_field_name("declaration_kind").map(|n| n.kind());
        let kind = match (node.kind(), keyword) {
            ("protocol_declaration", _) => DeclKind::Interface,
            (_, Some("enum")) => DeclKind::Enum,
            _ => DeclKind::Class,
        };
        let mut properties = Properties::default();
        let mut access = Flags::INTERNAL;
        let (decl, path, receiver, extension) = if head.kind() == "user_type" {
            let of = self.type_path(head);
            let path = self.b.unnamed_path();
            self.b.base(path, BaseKind::Adds, of, Some(self.b.span(head)));
            properties |= marks::IN_EXTENSION;
            if child(node, "type_constraints").is_some() {
                properties |= Flags::OPEN_USES | marks::CONSTRAINED;
            }
            access = flags.shared;
            // Even when the extended type is external the names written in
            // this very body are available to a bare name or explicit self.
            let local = self.b.term(Term::Space(path));
            let receiver = self.b.term(Term::Either(of, local));
            let receiver = self.b.term(Term::TypeOf(receiver));
            (None, path, receiver, Some(of))
        } else {
            let id = self.declare(head, kind, flags);
            // Calling by the type's name is a call to the type, not an
            // explicit spelling of an initializer in its reference list.
            if kind != DeclKind::Interface { self.b.facts.decls[id].flags |= Flags::CALLABLE; }
            let path = self.b.facts.decls[id].path;
            if kind == DeclKind::Enum { access = flags.shared; }
            if kind == DeclKind::Interface {
                properties |= marks::REQUIREMENT;
                access = flags.shared;
            }
            let receiver = self.b.term(Term::This { class: path, instance: false });
            (Some(id), path, receiver, None)
        };
        let outer = self.owner;
        let scope = self.scope(node, ScopeKind::Head);
        self.b.facts.scopes[scope].decl = decl;
        self.b.enter_container(path);
        // A nested extension sees the generic parameters of the outer type too.
        if let Some(Term::Name(id)) = extension.map(|term| self.b.facts.terms[term]) {
            if let Place::Member(outer) = self.b.facts.uses[id].place {
                self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(outer));
            }
        }
        let mut parent = Builder::unknown();
        for part in parts(node).filter(|part| *part != head && part.kind() != "modifiers") {
            match part.kind() {
                "inheritance_specifier" => {
                    let base = self.node(part);
                    self.b.base(path, BaseKind::Extends, base, Some(self.b.span(part)));
                    if parent == Builder::unknown() && keyword == Some("class") {
                        parent = self.b.term(Term::Cast(base));
                    }
                }
                "class_body" | "enum_class_body" | "protocol_body" => {
                    let body = self.scope(part, ScopeKind::Type);
                    self.b.facts.scopes[body].decl = decl;
                    self.b.facts.scopes[body].opening = Some(Opening::MembersOf(receiver));
                    self.owner = Some(Owner { receiver, extension, parent, properties, access });
                    let first = self.b.facts.decls.len();
                    self.children(part);
                    if let Some(id) = decl.filter(|_| keyword == Some("struct")) {
                        self.memberwise(id, first);
                    }
                    self.b.leave();
                }
                "type_constraints" if extension.is_none() && kind != DeclKind::Interface => self.bounds(part),
                "type_constraints" => {
                    // Keep the exact requirements on the extension. Matching a
                    // different spelling would need a proof of equivalence.
                    if extension.is_some() {
                        for requirement in parts(part).filter(|n| n.kind() == "type_constraint") {
                            let raw = self.b.text(requirement);
                            let text = if raw.contains('`') { self.b.name(&raw.replace('`', "")) } else { self.b.name(raw) };
                            let term = self.b.term(Term::BuiltIn(text));
                            self.b.base(path, BaseKind::Implements, term, None);
                        }
                    }
                    // The receiver is in scope in a where clause, but must
                    // not be visible while resolving its own head or bases.
                    let clause = self.scope(part, ScopeKind::Head);
                    self.b.facts.scopes[clause].opening = Some(Opening::MembersOf(receiver));
                    self.bounds(part);
                    self.b.leave();
                }
                _ => { self.node(part); }
            }
        }
        self.b.leave_container();
        self.b.leave();
        self.owner = outer;
    }

    pub(super) fn alias(&mut self, node: Node) {
        let Some(name) = named(node) else { return };
        if let Some(attrs) = child(node, "modifiers") { self.node(attrs); }
        let id = self.declare(name, DeclKind::Type, self.flags(node) | Flags::ALIAS);
        let scope = self.scope(node, ScopeKind::Head);
        self.b.facts.scopes[scope].decl = Some(id);
        let mut value = Builder::unknown();
        for part in parts(node).filter(|part| *part != name && part.kind() != "modifiers") {
            let term = self.node(part);
            if term != Builder::unknown() { value = term; }
        }
        self.b.facts.decls[id].typing = Typing::Written(value);
        self.b.leave();
    }

    pub(super) fn generic(&mut self, node: Node) {
        let Some(name) = first_part(node) else { return };
        let owner = self.b.facts.scopes[self.b.scope()].decl;
        let shared = owner.is_some_and(|id| matches!(self.b.facts.decls[id].kind, DeclKind::Class | DeclKind::Interface | DeclKind::Enum));
        let mut flags = Flags::ALIAS | Flags::OUTLINE_HIDDEN | marks::GENERIC;
        if shared { flags |= Flags::MEMBER; } else { flags |= Flags::LOCAL; }
        let id = self.declare(name, DeclKind::Type, flags);
        if shared { self.b.bind(id); }
        for part in parts(node).skip(1) {
            let bound = self.node(part);
            self.b.facts.decls[id].typing = Typing::Written(bound);
        }
    }

    pub(super) fn bounds(&mut self, node: Node) {
        for part in parts(node) {
            let Some(bound) = child(part, "inheritance_constraint") else { self.node(part); continue };
            let Some(left) = bound.child_by_field_name("constrained_type") else { continue };
            self.node(left);
            let Some(right) = named(bound) else { continue };
            if self.b.text(left) == "Self" {
                // A Self constraint is an intersection local to this extension,
                // not an unconditional conformance of the extended type.
                let composition = right.kind() == "protocol_composition_type";
                let types = std::iter::once(right).filter(|_| !composition).chain(parts(right).filter(|_| composition));
                for ty in types {
                    let term = self.node(ty);
                    self.b.base(self.b.container(), BaseKind::Joins, term, None);
                }
                continue;
            }
            let term = self.node(right);
            if left.named_child_count() != 1 { continue; }
            if let Some(id) = self.b.bound_here(self.b.text(left)) {
                let decl = &mut self.b.facts.decls[id];
                if marks::generic(decl.flags) && matches!(decl.typing, Typing::Unknown) {
                    decl.typing = Typing::Written(term);
                }
            }
        }
    }
}
