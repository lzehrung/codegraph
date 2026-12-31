//! Types, members, parameters and local declarations. No initialized collection is a written type.
use crate::engine::facts::flags::jvm as marks;
use super::*;

fn flags(node: Node, b: &Builder) -> Properties {
    let implicit = node.parent().is_some_and(|p| matches!(p.kind(), "interface_body" | "annotation_type_body"))
        || node.kind() == "enum_constant";
    let mut flags = Properties::from(if implicit { Flags::default() } else { Flags::INTERNAL });
    if node.kind() == "constant_declaration" {
        flags |= Flags::STATIC;
    }
    if let Some(modifiers) = child(node, "modifiers") {
        if has(modifiers, "public") || has(modifiers, "protected") || has(modifiers, "private") {
            flags.remove(Flags::INTERNAL);
        }
        for annotation in parts(modifiers).filter(|a| is_annotation(*a)) {
            let Some(name) = field(annotation, "name") else { continue };
            let key = b.text(field(name, "name").unwrap_or(name));
            let named = || {
                field(annotation, "arguments").is_some_and(|args| {
                    parts(args).any(|arg| {
                        let value = if arg.kind() == "element_value_pair" {
                            if !field(arg, "key").is_some_and(|k| matches!(b.text(k), "name" | "value")) {
                                return false;
                            }
                            field(arg, "value")
                        } else {
                            Some(arg)
                        };
                        value.is_some_and(|v| v.kind() == "string_literal" && b.text(v).len() > 2)
                    })
                })
            };
            let lombok = || {
                b.text(name) == "lombok.Value"
                    || b.facts.imports.iter().any(|(_, i)| matches!(i.from.as_ref(), "lombok.Value" | "lombok"))
            };
            match key {
                "Data" | "Getter" | "Setter" | "Builder" | "With" | "SuperBuilder" | "Accessors" => {
                    flags |= marks::GENERATED
                }
                "Value" if lombok() && node.kind() == "class_declaration" => flags |= marks::GENERATED,
                name if "Entity Table ConfigurationProperties Embeddable MappedSuperclass Document Serializable XmlRootElement Id JsonTypeInfo JsonRootName JsonAutoDetect".split_ascii_whitespace().any(|marker|marker==name)=>flags|=marks::MAPPED,
                "Column" | "JsonProperty" | "Bean" | "Param" | "RequestParam" | "PathVariable" if !named() => {
                    flags |= marks::MAPPED
                }
                _ => {}
            }
        }
        if has(modifiers, "private") {
            flags |= Flags::PRIVATE;
        }
        if has(modifiers, "protected") {
            flags |= Flags::GUARDED;
        }
        if has(modifiers, "abstract") {
            flags |= Flags::OVERRIDABLE;
        }
        if has(modifiers, "static") {
            flags |= Flags::STATIC | Flags::EXPORTED;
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
        let id = self.b.declare(name, kind, more | flags(node, self.b) | Flags::MEMBER);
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
        let mut own = flags(node, self.b);
        if self.b.facts.scopes[scope].kind == ScopeKind::Type {
            own |= Flags::MEMBER;
            if kind != DeclKind::Class
                || node.kind() == "record_declaration"
                || node.parent().is_some_and(|p| p.kind() == "interface_body")
            {
                own |= Flags::STATIC;
            }
        }
        let decl = self.b.declare(name, kind, own);
        let start = self.b.span(name).start;
        let entry = &mut self.b.facts.decls[decl];
        entry.meaning = Meaning::TYPE;
        if entry.flags.has(Flags::LOCAL) {
            entry.visible_from = start;
        }
        let path = entry.path;
        self.b.facts.scopes[head].decl = Some(decl);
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
            let first = self.b.facts.decls.len();
            self.node(body);
            if kind == DeclKind::Interface && child(node, "extends_interfaces").is_none() {
                self.functional_interface(decl, first);
            }
            self.b.leave_container();
            self.b.leave();
        }
        self.components = before;
        self.b.leave_container();
        self.b.leave();
    }

    /// A functional interface inherits no other contract in this case. Store its single
    /// abstract signature on the type, so an edit to it invalidates its consumers.
    fn functional_interface(&mut self, decl: DeclId, first: usize) {
        let scope = self.b.scope();
        let methods = self.b.facts.decls.as_slice()[first..].iter();
        let mut abstract_methods = methods.filter(|method| method.scope == scope && method.flags.has(Flags::SIGNATURE));
        let Some(signature) = abstract_methods.next().and_then(|method| method.signature) else { return };
        if abstract_methods.next().is_none() {
            self.b.facts.decls[decl].signature = Some(signature);
        }
    }
    pub(super) fn anonymous(&mut self, body: Node, base: TermId, owner: Option<DeclId>) -> TypePath {
        let path = self.b.unnamed_path();
        self.b.base(path, BaseKind::Extends, base, None);
        self.open_type(body, path, owner);
        self.node(body);
        self.b.leave_container();
        self.b.leave();
        path
    }
    pub(super) fn constant(&mut self, node: Node) {
        self.documented(node, self.b.scope());
        self.modifiers(node);
        if let Some(id) = self.member(node, DeclKind::Variable, Flags::STATIC | Flags::EXPORTED) {
            let ty = self.b.term(Term::This { class: self.b.container(), instance: true });
            self.b.facts.decls[id].typing = Typing::Written(ty);
        }
        self.field(node, "arguments");
        if let Some(body) = field(node, "body") {
            let base = self.b.term(Term::This { class: self.b.container(), instance: false });
            let owner = self.b.facts.scopes[self.b.scope()].decl;
            self.anonymous(body, base, owner);
        }
    }
    fn type_parameters(&mut self, node: Node) {
        let Some(parameters) = field(node, "type_parameters") else { return };
        for param in parts(parameters) {
            let mut declared = None;
            for item in parts(param) {
                if item.kind() == "type_identifier" {
                    let flags = Flags::TYPE_PARAMETER | Flags::UNLISTED | Flags::OUTLINE_HIDDEN;
                    let id = self.b.declare(item, DeclKind::Type, flags);
                    declared = Some(id);
                } else if item.kind() == "type_bound" {
                    let bounds: Vec<_> = parts(item).map(|part| self.node(part)).collect();
                    if let (Some(id), [ty]) = (declared, bounds.as_slice()) {
                        self.b.facts.decls[id].typing = Typing::Written(*ty);
                    }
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
                    self.b.declare(name, DeclKind::Variable, flags(node, self.b) | Flags::MEMBER | Flags::EXPORTED)
                };
                let ty = self.array(ty, dims);
                let value = field(part, "value").map(|v| self.supplied(v, ty));
                let inferred = local && field(node, "type").is_some_and(|n| self.b.text(n) == "var");
                self.b.facts.decls[id].typing = match value {
                    Some(value) if inferred => Typing::Value(value),
                    _ => Typing::Written(ty),
                };
            } else {
                self.field(part, "value");
            }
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
    pub(super) fn local(&mut self, name: Node, flags: impl Into<Properties>, ty: TermId) -> DeclId {
        let flags = flags.into();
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
            let property = self.b.declare(
                name,
                DeclKind::Variable,
                Flags::MEMBER | Flags::PRIVATE | Flags::CALLABLE | flags(node, self.b),
            );
            self.b.facts.decls[property].typing = Typing::Written(ty);
            let own = self.b.open(ScopeKind::Function, self.b.span(node));
            let param = self.b.declare_in(
                name,
                DeclKind::Variable,
                Flags::PARAMETER | Flags::UNLISTED,
                own,
                self.b.container(),
            );
            let ty = self.array(ty, field(node, "dimensions"));
            self.b.facts.decls[param].typing = Typing::Written(ty);
            return Some((param, ty));
        }
        let flags = Flags::PARAMETER | Flags::UNLISTED | Flags::OUTLINE_HIDDEN | flags(node, self.b);
        let decl = self.local(name, flags, ty);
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
        // JLS 8.10.4: every noncanonical record constructor must delegate with this(...).
        // A constructor that initializes all components itself must repeat all their types and names.
        if node.kind() == "constructor_declaration"
            && !self.components.is_empty()
            && params.len() == self.components.len()
            && field(node, "body").is_some_and(|body| child(body, "explicit_constructor_invocation").is_none())
        {
            for (_, tag) in &mut params {
                tag.marks = tag.marks | Marks::REPEATS;
            }
        }
        let results = self.b.list(result.as_slice());
        let params = self.b.tagged(&params);
        let min_args = count(params.len as usize - usize::from(many)).unwrap_or(u16::MAX);
        let max_args = (!many).then_some(min_args);
        self.b.facts.signatures.push(Signature { params, results, min_args, max_args, ..Signature::default() })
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
        let mut own = flags(node, self.b) | Flags::METHOD | Flags::MEMBER;
        if own.has(Flags::STATIC) && node.parent().is_some_and(|p| p.kind() == "interface_body") {
            own |= Flags::STRUCTURAL;
        }
        if matches!(node.kind(), "constructor_declaration" | "compact_constructor_declaration") {
            own |= Flags::UNLISTED | Flags::OUTLINE_HIDDEN | Flags::OPEN_USES;
        } else if result.is_some() && field(node, "body").is_none() && !own.has(Flags::STATIC) {
            own |= Flags::SIGNATURE | Flags::OVERRIDABLE;
        }
        // @Flag(42) invokes value() without spelling it.
        if node.kind() == "annotation_type_element_declaration"
            && field(node, "name").is_some_and(|part| self.b.text(part) == "value")
        {
            own |= marks::MAPPED;
        }
        let decl = field(node, "name").map(|name| {
            let known = if own.has(Flags::UNLISTED) {
                self.b.name_as(CONSTRUCTOR, self.b.text(name))
            } else {
                self.b.spelled(name).1
            };
            self.b.declare_at(name, known, DeclKind::Function, own, parent, container)
        });
        self.b.facts.scopes[scope].decl = decl;
        let path = self.b.path_or_unnamed(decl);
        self.b.enter_container(path);
        let sig = self.signature(node, result);
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(sig);
            // Kotlin's synthetic property denotes the getter, including on a write.
            if !own.has(Flags::STATIC | Flags::PRIVATE) && self.b.facts.signatures[sig].max_args == Some(0) {
                let text = self.b.facts.text(self.b.facts.decls[decl].name);
                let bean = if node.kind() == "annotation_type_element_declaration" {
                    Some(text.to_owned())
                } else {
                    property(text, &["get"]).or_else(|| property(text, &["is"]).map(|_| text.to_owned()))
                };
                if let Some(bean) = bean.filter(|_| field(node, "type").is_some_and(|n| n.kind() != "void_type")) {
                    let name = self.b.name(&bean);
                    self.b.facts.projections.push(Projection {
                        decl,
                        owner: Some(container),
                        name,
                        usage: Usage::Read,
                        flags: own,
                        spelling: ProjectedSpelling::Derived,
                    });
                }
            }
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
    pub(super) fn lambda(&mut self, node: Node, wanted: TermId) -> TermId {
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        self.b.facts.scopes[scope].unnamed = Unnamed::Lambda;
        let sig = self.signature(node, None);
        let params = self.b.facts.signatures[sig].params;
        let first = self.b.facts.tags.partition_point(|(at, _)| *at < params.start);
        for i in 0..params.len {
            let Some(decl) = self.b.facts.tags.get(first + i as usize).and_then(|(_, tag)| tag.parameter) else {
                continue;
            };
            if self.b.facts.decls[decl].typing == Typing::Written(Builder::unknown()) {
                let ty = self.b.term(Term::Element { of: wanted, part: Part::Nth(i) });
                self.b.facts.decls[decl].typing = Typing::Written(ty);
            }
        }
        if let Some(body) = self.field(node, "body") {
            let results = self.b.list(&[body]);
            self.b.facts.signatures[sig].results = results;
        }
        self.b.leave();
        self.b.term(Term::Function(sig))
    }
}
