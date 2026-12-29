//! Types, members, parameters and local declarations. No initialized collection is a written type.
use super::*;

fn flags(node: Node) -> Flags {
    let mut flags = Flags::default();
    if let Some(modifiers) = child(node, "modifiers") {
        if has(modifiers, "private") {
            flags |= Flags::PRIVATE;
        }
        if has(modifiers, "protected") {
            flags |= Flags::GUARDED;
        }
        if has(modifiers, "static") {
            flags |= Flags::STATIC;
        }
    }
    flags
}

impl Java<'_, '_> {
    pub(super) fn modifiers(&mut self, node: Node) {
        if let Some(modifiers) = child(node, "modifiers") {
            self.node(modifiers);
        }
    }
    fn member(&mut self, node: Node, kind: DeclKind, more: Flags) -> Option<DeclId> {
        let name = field(node, "name")?;
        let id = self.b.declare(name, kind, more | flags(node) | Flags::MEMBER | Flags::OPEN_USES);
        Some(id)
    }
    fn open_type(&mut self, node: Node, path: TypePath, decl: Option<DeclId>) {
        let scope = self.b.enter(ScopeKind::Type, self.b.span(node));
        self.b.enter_container(path);
        let own = self.b.term(Term::This { class: path, instance: false });
        self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(own));
        self.b.facts.scopes[scope].decl = decl;
    }
    pub(super) fn named_type(&mut self, node: Node) {
        let Some(name) = field(node, "name") else { return };
        let head = self.b.open(ScopeKind::Head, self.b.span(node));
        self.documented(node, head);
        self.modifiers(node);
        let kind = match node.kind() {
            "interface_declaration" | "annotation_type_declaration" => DeclKind::Interface,
            "enum_declaration" => DeclKind::Enum,
            _ => DeclKind::Class,
        };
        let scope = self.b.scope();
        let mut own = flags(node) | Flags::OPEN_USES;
        if self.b.facts.scopes[scope].kind == ScopeKind::Type {
            own |= Flags::MEMBER;
        }
        let decl = self.b.declare(name, kind, own);
        let start = self.b.span(name).start;
        let entry = &mut self.b.facts.decls[decl];
        entry.meaning = Meaning::TYPE;
        if entry.flags.has(Flags::LOCAL) {
            entry.visible_from = start;
        }
        let path = entry.path;
        self.b.step_into(head);
        self.b.enter_container(path);
        self.type_parameters(node);
        let before = std::mem::take(&mut self.components);
        if let Some(params) = field(node, "parameters") {
            for p in parts(params) {
                if let Some((component, _)) = self.parameter(p, true) {
                    self.components.push(component);
                }
            }
        }
        for part in parts(node) {
            let base = match part.kind() {
                "superclass" => BaseKind::Extends,
                "extends_interfaces" => BaseKind::Extends,
                "super_interfaces" => BaseKind::Implements,
                "permits" => {
                    self.node(part);
                    continue;
                }
                _ => continue,
            };
            for ty in parts(child(part, "type_list").unwrap_or(part)) {
                let term = self.node(ty);
                self.b.base(path, base, term, Some(self.b.span(ty)));
            }
        }
        if let Some(body) = field(node, "body") {
            self.open_type(body, path, Some(decl));
            self.node(body);
            self.b.leave_container();
            self.b.leave();
        }
        self.components = before;
        self.b.leave_container();
        self.b.leave();
    }
    pub(super) fn anonymous(&mut self, body: Node, base: TermId) {
        let path = self.b.unnamed_path();
        self.b.base(path, BaseKind::Extends, base, None);
        self.open_type(body, path, None);
        self.node(body);
        self.b.leave_container();
        self.b.leave();
    }
    pub(super) fn constant(&mut self, node: Node) {
        self.documented(node, self.b.scope());
        self.modifiers(node);
        self.member(node, DeclKind::Variable, Flags::STATIC);
        self.field(node, "arguments");
        if let Some(body) = field(node, "body") {
            let base = self.b.term(Term::This { class: self.b.container(), instance: false });
            self.anonymous(body, base);
        }
    }
    fn type_parameters(&mut self, node: Node) {
        let Some(parameters) = field(node, "type_parameters") else { return };
        for param in parts(parameters) {
            for item in parts(param) {
                if item.kind() == "type_identifier" {
                    self.b.declare(item, DeclKind::Type, Flags::TYPE_PARAMETER | Flags::UNLISTED);
                } else {
                    self.node(item);
                }
            }
        }
    }
    pub(super) fn variables(&mut self, node: Node) {
        let local = node.kind() == "local_variable_declaration";
        if !local {
            self.documented(node, self.b.scope());
        }
        self.modifiers(node);
        let ty = self.written(node);
        for part in parts(node).filter(|p| p.kind() == "variable_declarator") {
            let dims = field(part, "dimensions");
            if let Some(name) = field(part, "name").filter(|p| is_name(*p)) {
                let id = if local {
                    self.local(name, Flags::default(), ty)
                } else {
                    self.b.declare(name, DeclKind::Variable, flags(node) | Flags::MEMBER | Flags::OPEN_USES)
                };
                let ty = self.array(ty, dims);
                self.b.facts.decls[id].typing = Typing::Written(ty);
            }
            self.field(part, "value");
        }
    }
    pub(super) fn written(&mut self, node: Node) -> TermId {
        let Some(ty) = field(node, "type") else { return Builder::unknown() };
        if self.b.text(ty) == "var" {
            self.b.add_use(ty, Place::Excluded(Exclusion::Description), Usage::Type);
            return Builder::unknown();
        }
        self.node(ty)
    }
    pub(super) fn local(&mut self, name: Node, flags: Flags, ty: TermId) -> DeclId {
        let decl = self.b.declare(name, DeclKind::Variable, flags | Flags::LOCAL);
        let entry = &mut self.b.facts.decls[decl];
        entry.typing = Typing::Written(ty);
        if !flags.has(Flags::PARAMETER) {
            entry.visible_from = entry.span.end;
        }
        decl
    }
    fn parameter(&mut self, node: Node, component: bool) -> Option<(DeclId, TermId)> {
        self.modifiers(node);
        let (name, ty) = match node.kind() {
            "identifier" => (node, Builder::unknown()),
            "formal_parameter" => {
                let ty = self.written(node);
                (field(node, "name")?, ty)
            }
            "spread_parameter" => {
                let mut ty = Builder::unknown();
                for part in parts(node) {
                    match part.kind() {
                        "modifiers" | "variable_declarator" => {}
                        "annotation" | "marker_annotation" => {
                            self.node(part);
                        }
                        _ => ty = self.node(part),
                    }
                }
                (field(child(node, "variable_declarator")?, "name")?, self.b.term(Term::Sequence(ty)))
            }
            "receiver_parameter" => {
                for part in parts(node) {
                    if part.kind() == "identifier" {
                        self.path(part, Usage::Type);
                    } else {
                        self.node(part);
                    }
                }
                return None;
            }
            _ => return None,
        };
        if !is_name(name) {
            return None;
        }
        if component {
            let property = self.b.declare(name, DeclKind::Variable, Flags::MEMBER | Flags::PRIVATE | Flags::OPEN_USES);
            self.b.facts.decls[property].typing = Typing::Written(ty);
            let own = self.b.open(ScopeKind::Function, self.b.span(node));
            let param = self.b.declare_in(
                name,
                DeclKind::Variable,
                Flags::PARAMETER | Flags::OPEN_USES,
                own,
                self.b.container(),
            );
            let ty = self.array(ty, field(node, "dimensions"));
            self.b.facts.decls[param].typing = Typing::Written(ty);
            return Some((param, ty));
        }
        let decl = self.local(name, Flags::PARAMETER, ty);
        let ty = self.array(ty, field(node, "dimensions"));
        self.b.facts.decls[decl].typing = Typing::Written(ty);
        Some((decl, ty))
    }
    fn signature(&mut self, node: Node, result: Option<TermId>) -> SignatureId {
        let mut params = Vec::new();
        let mut many = false;
        if node.kind() == "compact_constructor_declaration" {
            for &param in &self.components {
                self.b.bind_in(self.b.scope(), param);
                let Typing::Written(ty) = self.b.facts.decls[param].typing else { continue };
                params.push((ty, Tag { parameter: Some(param), ..Tag::default() }));
            }
        }
        if let Some(list) = field(node, "parameters") {
            let one = (list.kind() == "identifier").then_some(list);
            for p in one.into_iter().chain(parts(list)) {
                if let Some((decl, ty)) = self.parameter(p, false) {
                    many = p.kind() == "spread_parameter";
                    let marks = if many { Marks::MANY } else { Marks::default() };
                    params.push((ty, Tag { parameter: Some(decl), marks, ..Tag::default() }));
                }
            }
        }
        let results = self.b.list(result.as_slice());
        let params = self.b.tagged(&params);
        let min_args = count(params.len as usize - usize::from(many)).unwrap_or(u16::MAX);
        let max_args = (!many).then_some(min_args);
        self.b.facts.signatures.push(Signature { params, results, min_args, max_args, receiver: None })
    }
    pub(super) fn method(&mut self, node: Node) {
        let scope = self.b.open(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        self.documented(node, scope);
        self.modifiers(node);
        let parent = self.b.scope();
        let container = self.b.container();
        self.b.step_into(scope);
        self.type_parameters(node);
        for part in parts(node).filter(|p| is_annotation(*p)) {
            self.node(part);
        }
        let result = self.field(node, "type");
        let decl = field(node, "name").map(|name| {
            self.b.declare_in(
                name,
                DeclKind::Function,
                flags(node) | Flags::METHOD | Flags::MEMBER | Flags::OPEN_USES,
                parent,
                container,
            )
        });
        self.b.facts.scopes[scope].decl = decl;
        let path = self.b.path_or_unnamed(decl);
        self.b.enter_container(path);
        let sig = self.signature(node, result);
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(sig);
        }
        self.field(node, "dimensions");
        if let Some(throws) = child(node, "throws") {
            self.node(throws);
        }
        self.field(node, "value");
        if let Some(body) = field(node, "body") {
            self.b.facts.scopes[scope].body = self.b.span(body).start;
            self.node(body);
        }
        self.b.leave_container();
        self.b.leave();
    }
    pub(super) fn lambda(&mut self, node: Node) -> TermId {
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        self.b.facts.scopes[scope].unnamed = Unnamed::Lambda;
        let sig = self.signature(node, None);
        self.field(node, "body");
        self.b.leave();
        self.b.term(Term::Function(sig))
    }
}
