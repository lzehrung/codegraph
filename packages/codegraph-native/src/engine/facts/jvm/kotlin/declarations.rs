//! Bindings, constructor scopes and written signatures. A constructor property is one
//! token with two roles; the constructor parameter and the field share its uses.
use crate::engine::facts::flags::jvm as marks;
use super::*;

impl Kotlin<'_, '_> {
    fn flags(&self, node: Node) -> Properties {
        let mut flags = Properties::default();
        let scope = &self.b.facts.scopes[self.b.scope()];
        if scope.kind == ScopeKind::Type {
            flags |= Flags::MEMBER;
        }
        for modifier in child(node, "modifiers").into_iter().flat_map(parts) {
            let modifier = match self.b.text(modifier) {
                "actual" => Flags::CONDITIONAL,
                "expect" => Flags::CONDITIONAL | Flags::SIGNATURE,
                "private" => Flags::PRIVATE,
                "internal" => Flags::INTERNAL,
                "protected" => Flags::GUARDED,
                "override" => {
                    flags |= marks::OVERRIDES;
                    Flags::default()
                }
                "open" | "abstract" => Flags::OVERRIDABLE,
                "operator" => Flags::OPEN_USES,
                "data" => {
                    flags |= marks::GENERATED;
                    Flags::default()
                }
                _ => Flags::default(),
            };
            flags |= modifier;
        }
        if flags.has(Flags::MEMBER) && self.variant.has(Flags::SIGNATURE) {
            flags |= self.variant;
        }
        if flags.has(Flags::CONDITIONAL) {
            flags |= Flags::VARIANT;
        }
        // Additional members in an actual class are visible only in that source
        // set, but they are not counterparts of any declaration in common code.
        if flags.has(Flags::MEMBER) && self.variant.has(Flags::CONDITIONAL) {
            flags |= Flags::CONDITIONAL;
        }
        if let Some(modifiers) = child(node, "modifiers") {
            flags |= framework(self.b, modifiers, false);
        }
        flags
    }

    pub(super) fn type_parameters(&mut self, node: Node) {
        for param in parts(node) {
            let mut parameter = None;
            for part in parts(param) {
                if part.kind() == "identifier" {
                    parameter =
                        Some(self.b.declare(part, DeclKind::Type, Flags::TYPE_PARAMETER | Flags::OUTLINE_HIDDEN));
                } else if is_type(part) {
                    let bound = self.node(part);
                    if let Some(decl) = parameter {
                        self.b.facts.decls[decl].typing = Typing::Written(bound);
                    }
                } else {
                    self.node(part);
                }
            }
        }
    }

    pub(super) fn class(&mut self, node: Node) -> TermId {
        let mut flags = self.flags(node);
        // The compiler makes a function of that name, which takes a lambda.
        if has(node, "interface") && has(node, "fun") {
            flags |= marks::GENERATED;
        }
        if matches!(node.kind(), "object_declaration" | "companion_object" | "object_literal") {
            flags |= marks::VALUE_TYPE;
        }
        let kind = match node.kind() {
            "type_alias" => {
                flags |= Flags::ALIAS;
                DeclKind::Type
            }
            _ if has(node, "interface") => DeclKind::Interface,
            _ if modified(node, self.b, "enum") => DeclKind::Enum,
            _ => DeclKind::Class,
        };
        let name = child(node, "identifier");
        let around = self.b.scope();
        let head = self.b.enter(ScopeKind::Head, self.b.span(node));
        let ty = self.b.enter(ScopeKind::Type, self.b.span(node));
        let ctor = self.b.open(ScopeKind::Head, self.b.span(node));
        self.b.stand_in(around);
        self.documented(node, ctor);
        if let Some(modifiers) = child(node, "modifiers") {
            self.node(modifiers);
        }
        let decl = name.map(|n| self.b.declare(n, kind, flags));
        let implicit = node.kind() == "companion_object" && decl.is_none();
        let path = if implicit {
            path_of(self.b.container(), crate::engine::name::Name::new("Companion"))
        } else {
            self.b.path_or_unnamed(decl)
        };
        if let Some(id) = decl.filter(|_| node.kind() == "object_declaration") {
            let name = self.b.name("INSTANCE");
            self.b.facts.projections.push(Projection {
                decl: id,
                owner: Some(path),
                name,
                usage: Usage::Either,
                flags: Flags::STATIC.into(),
                spelling: ProjectedSpelling::Derived,
            });
        }
        if node.kind() == "companion_object" {
            if let Some(owner) = self.b.facts.scopes[around].decl {
                self.b.facts.decls[owner].flags |= Flags::STATIC;
                if implicit {
                    let name = self.b.name("Companion");
                    let owner_path = self.b.facts.decls[owner].path;
                    self.b.facts.projections.push(Projection {
                        decl: owner,
                        owner: Some(owner_path),
                        name,
                        usage: Usage::Either,
                        flags: Flags::STATIC.into(),
                        spelling: ProjectedSpelling::Derived,
                    });
                }
                let object = self.b.term(Term::Inline(path));
                self.b.facts.decls[owner].typing = Typing::Value(object);
            }
        }
        let outer = self.variant;
        let parent = self.companion_of;
        let enclosing = std::mem::take(&mut self.parents);
        self.companion_of = (node.kind() == "companion_object").then(|| self.b.container());
        let init = self.init.take();
        self.variant = Flags::from_bits(flags.shared.bits() & (Flags::CONDITIONAL | Flags::SIGNATURE).bits());
        self.b.stand_in(head);
        self.b.enter_container(path);
        self.b.facts.scopes[head].decl = decl;
        self.b.stand_in(ty);
        self.b.facts.scopes[ty].container = path;
        self.b.facts.scopes[ctor].container = path;
        // Whatever has no name of its own to show belongs to the class around it.
        self.b.facts.scopes[ty].decl = decl.or(self.b.facts.scopes[around].decl.filter(|_| implicit));
        let value = self.b.term(Term::This { class: path, instance: true });
        self.b.facts.scopes[ty].opening = Some(Opening::MembersOf(value));
        // A nested class only captures the instance of its outer class when marked `inner`.
        if flags.has(Flags::MEMBER) && !modified(node, self.b, "inner") {
            // Keep the outer classifier available to written types, including
            // signatures read from another file, but not its instance members.
            let class = self.b.facts.scopes[around].container;
            let outer = self.b.term(Term::This { class, instance: false });
            self.b.facts.scopes[head].parent = self.b.facts.scopes[around].parent;
            self.b.facts.scopes[head].opening = Some(Opening::MembersOf(outer));
        }
        self.init = Some(ctor);
        for part in parts(node) {
            match part.kind() {
                "identifier" | "modifiers" => {}
                "primary_constructor" => {
                    self.b.stand_in(ctor);
                    for p in parts(part) {
                        if p.kind() == "class_parameters" {
                            let sig = self.parameters(p, Some(ty));
                            if let Some(id) = decl {
                                self.b.facts.decls[id].signature = Some(self.b.facts.signatures.push(sig));
                            }
                        } else {
                            self.node(p);
                        }
                    }
                    self.b.stand_in(ty);
                }
                "delegation_specifiers" => {
                    self.b.stand_in(if node.kind() == "object_literal" { around } else { ctor });
                    for spec in parts(part).filter_map(first_part) {
                        let base = match spec.kind() {
                            "constructor_invocation" => {
                                let called = self.call(spec);
                                if let Term::Call { callee, .. } = self.b.facts.terms[called] {
                                    callee
                                } else {
                                    continue;
                                }
                            }
                            "explicit_delegation" => self.delegation(spec, ty),
                            _ => self.node(spec),
                        };
                        self.b.base(path, BaseKind::Extends, base, decl.map(|_| self.b.span(spec)));
                        self.parents.push(base);
                    }
                    self.b.stand_in(ty);
                }
                "class_body" | "enum_class_body" => self.body(part),
                _ => {
                    self.b.stand_in(head);
                    let base = self.node(part);
                    if kind == DeclKind::Type && is_type(part) {
                        if let Some(decl) = decl {
                            self.b.facts.decls[decl].typing = Typing::Written(base);
                        }
                        self.b.base(path, BaseKind::Same, base, Some(self.b.span(part)));
                    }
                    self.b.stand_in(ty);
                }
            }
        }
        self.b.leave();
        self.b.leave_container();
        self.b.stand_in(around);
        self.init = init;
        self.variant = outer;
        self.companion_of = parent;
        // A public property or function exposes the single supertype, not the
        // anonymous implementation. A local or private one keeps its own type.
        let exposed = || {
            let mut parents = std::iter::successors(node.parent(), |p| p.parent());
            let owner = parents.find(|p| !matches!(p.kind(), "parenthesized_expression" | "function_body" | "getter"))?;
            let declared = matches!(owner.kind(), "property_declaration" | "function_declaration");
            let outside = matches!(owner.parent()?.kind(), "source_file" | "class_body" | "enum_class_body");
            Some(declared && outside && !modified(owner, self.b, "private"))
        };
        let value = if node.kind() != "object_literal" {
            Builder::unknown()
        } else if exposed() == Some(true) {
            match self.parents.as_slice() {
                [base] => self.b.term(Term::Cast(*base)),
                _ => Builder::unknown(),
            }
        } else {
            let ty = self.b.term(Term::This { class: path, instance: false });
            self.b.term(Term::Cast(ty))
        };
        self.parents = enclosing;
        value
    }

    /// The value of `super`, which has what all types above the class have.
    pub(super) fn superclass(&mut self) -> TermId {
        if self.parents.len() > 1 {
            let path = self.b.unnamed_path();
            for &base in &self.parents {
                self.b.base(path, BaseKind::Extends, base, None);
            }
            self.parents = vec![self.b.term(Term::This { class: path, instance: true })];
        }
        self.parents.first().map_or_else(Builder::unknown, |&base| self.b.term(Term::Cast(base)))
    }

    pub(super) fn body(&mut self, node: Node) {
        self.children(node);
    }
    fn delegation(&mut self, spec: Node, ty: ScopeId) -> TermId {
        let mut items = parts(spec);
        let Some(base) = items.next() else {
            return Builder::unknown();
        };
        let term = self.node(base);
        for item in items {
            // `by delegate { ... }` can be parsed as a call with a trailing lambda.
            // The body belongs to the class, not to a call of the constructor parameter.
            let trailing = child(item, "annotated_lambda").and_then(|p| child(p, "lambda_literal"));
            if let Some(body) =
                trailing.filter(|_| item.kind() == "call_expression" && child(item, "value_arguments").is_none())
            {
                if let Some(value) = first_part(item) {
                    self.node(value);
                }
                let before = self.b.stand_in(ty);
                self.body(body);
                self.b.stand_in(before);
            } else {
                self.node(item);
            }
        }
        term
    }
    pub(super) fn entry(&mut self, node: Node) {
        let Some(name) = child(node, "identifier") else {
            return;
        };
        self.documented(node, self.b.scope());
        if let Some(modifiers) = child(node, "modifiers") {
            self.node(modifiers);
        }
        let id = self.b.declare(name, DeclKind::Variable, Flags::MEMBER | Flags::STATIC);
        let base = self.b.term(Term::This { class: self.b.container(), instance: false });
        self.b.facts.decls[id].typing = Typing::Written(base);
        self.project(id, node);
        for part in parts(node) {
            match part.kind() {
                "identifier" | "modifiers" => {}
                "class_body" => {
                    let scope = self.b.enter(ScopeKind::Type, self.b.span(part));
                    self.b.facts.scopes[scope].decl = Some(id);
                    // The body is an anonymous subclass. Its name denotes the value, not the class.
                    let path = self.b.unnamed_path();
                    self.b.base(path, BaseKind::Extends, base, None);
                    self.b.enter_container(path);
                    self.body(part);
                    self.b.leave_container();
                    self.b.leave();
                }
                "value_arguments" => {
                    self.arguments(part, &mut Vec::new(), &mut Vec::new());
                }
                _ => {
                    self.node(part);
                }
            }
        }
    }
    pub(super) fn initializer(&mut self, node: Node) {
        let around = self.b.scope();
        if let Some(init) = self.init {
            self.b.stand_in(init);
        }
        self.children(node);
        self.b.stand_in(around);
    }

    pub(super) fn function(&mut self, node: Node) -> TermId {
        let name = child(node, "identifier");
        let mut flags = self.flags(node);
        if flags.has(Flags::MEMBER) {
            flags |= Flags::METHOD;
            // Overriding a Java getter exposes the same declaration as a property.
            if marks::overrides(flags)
                && name.is_some_and(|name| {
                    ["get", "set", "is"].iter().any(|prefix| {
                        self.b.text(name).strip_prefix(prefix).is_some_and(|s| s.starts_with(char::is_uppercase))
                    })
                })
            {
                flags |= Flags::OPEN_USES;
            }
        }
        let params = child(node, "function_value_parameters");
        let receiver =
            parts(node).find(|p| is_type(*p) && params.is_some_and(|params| p.end_byte() <= params.start_byte()));
        if receiver.is_some() {
            flags |= Flags::EXTENSION;
        }
        let around = self.b.scope();
        // The receiver type is read outside the opening that depends on it.
        let head = receiver.map(|_| self.b.enter(ScopeKind::Head, self.b.span(node)));
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        if let Some(head) = head {
            self.b.stand_in(head);
        }
        self.b.facts.scopes[scope].opening = None;
        self.documented(node, scope);
        let mut recv = None;
        let mut items = parts(node).peekable();
        while items.peek().is_some_and(|p| matches!(p.kind(), "modifiers" | "type_parameters") || Some(*p) == receiver)
        {
            let part = items.next().unwrap();
            let term = self.node(part);
            if Some(part) == receiver {
                recv = Some(term);
            }
        }
        self.b.stand_in(around);
        let decl = if node.kind() == "secondary_constructor" {
            let keyword = (0..node.child_count() as u32).filter_map(|i| node.child(i)).find(|n| n.kind() == "constructor");
            keyword.map(|word| {
                let name = self.b.name_as(super::super::CONSTRUCTOR, self.b.text(word));
                let flags = flags | Flags::UNLISTED | Flags::OUTLINE_HIDDEN;
                self.b.declare_at(word, name, DeclKind::Function, flags, around, self.b.container())
            })
        } else {
            name.map(|name| self.b.declare(name, DeclKind::Function, flags))
        };
        let path = self.b.path_or_unnamed(decl);
        self.b.enter_value(path);
        self.b.stand_in(scope);
        self.b.facts.scopes[scope].container = path;
        // The signature can be selected by a call, but the source never uses
        // its hidden name. A delegation can spell it as this or super.
        self.b.facts.scopes[scope].decl = decl.filter(|_| name.is_some());
        if let Some(head) = head {
            self.b.facts.scopes[head].decl = decl;
        }
        if let Some(receiver) = recv {
            // Default arguments are evaluated with the extension receiver, too.
            let value = self.b.term(Term::Cast(receiver));
            self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(value));
        }
        let mut signature = Signature::default();
        let mut result = None;
        let init = self.init.take();
        for part in items {
            match part.kind() {
                "identifier" => {}
                "function_value_parameters" => signature = self.parameters(part, None),
                "function_body" | "block" => {
                    self.b.facts.scopes[scope].body = self.b.span(part).start;
                    let body = self.node(part);
                    if result.is_none() && has(part, "=") {
                        result = Some(body);
                    }
                }
                _ if is_type(part) => result = Some(self.node(part)),
                _ => {
                    self.node(part);
                }
            }
        }
        self.init = init;
        signature.receiver = recv;
        signature.results = self.b.list(result.as_slice());
        let id = self.b.facts.signatures.push(signature);
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(id);
            if name.is_some() {
                self.project(decl, node);
            }
        }
        self.b.leave();
        if head.is_some() {
            self.b.leave();
        }
        self.b.leave_container();
        self.b.term(Term::Function(id))
    }

    fn parameters(&mut self, node: Node, class: Option<ScopeId>) -> Signature {
        let mut entries = Vec::new();
        let mut required = 0;
        let (mut variadic, mut spread) = (false, false);
        let mut binding = Properties::default();
        for param in parts(node) {
            if param.kind() == "parameter_modifiers" {
                spread = parts(param).any(|part| self.b.text(part) == "vararg");
                binding = framework(self.b, param, true);
                self.children(param);
                continue;
            }
            if !matches!(param.kind(), "class_parameter" | "parameter") {
                self.node(param);
                continue;
            }
            self.documented(param, self.b.scope());
            let Some(name) = child(param, "identifier") else {
                continue;
            };
            spread |= modified(param, self.b, "vararg");
            let default = has(param, "=") || param.next_sibling().is_some_and(|p| p.kind() == "=");
            let property = class.filter(|_| is_property(param));
            let mut pieces = parts(param);
            for part in pieces.by_ref().take_while(|p| *p != name) {
                self.node(part);
            }
            let property = property.map(|scope| {
                let mut flags = self.flags(param) | self.variant | Flags::MEMBER | Flags::PARAMETER | Flags::CHECK_CALLABLE;
                if self.variant.has(Flags::SIGNATURE) {
                    flags |= Flags::VARIANT;
                }
                self.b.declare_in(name, DeclKind::Variable, flags, scope, self.b.container())
            });
            if let Some(modifiers) = child(param, "modifiers") {
                binding |= framework(self.b, modifiers, true);
            }
            let parameter = self.b.declare(name, DeclKind::Variable, Flags::PARAMETER | Flags::LOCAL | binding);
            binding = Properties::default();
            let mut ty = Builder::unknown();
            for part in pieces {
                let term = self.node(part);
                if is_type(part) {
                    ty = term;
                }
            }
            let value = if spread { self.b.term(Term::Sequence(ty)) } else { ty };
            if let Some(field) = property {
                self.b.facts.decls[field].typing = Typing::Written(value);
                self.project(field, param);
            }
            let has_receiver = match self.b.facts.terms[ty] {
                Term::Function(signature) => self.b.facts.signatures[signature].receiver.is_some(),
                _ => ty == Builder::unknown(),
            };
            let local = &mut self.b.facts.decls[parameter];
            // The property already represents this token in symbol lists and searches.
            if property.is_some() {
                local.flags |= Flags::UNLISTED;
            }
            if has_receiver {
                // A parameter of receiver function type can also stand behind a dot.
                local.flags |= Flags::OPEN_USES;
            }
            local.typing = Typing::Written(value);
            let marks = if spread {
                Marks::MANY
            } else if default {
                Marks::OPTIONAL
            } else {
                required += 1;
                Marks::default()
            };
            entries.push((ty, Tag { label: Some(local.name), parameter: Some(parameter), marks }));
            variadic |= spread;
            spread = false;
        }
        Signature {
            params: self.b.tagged(&entries),
            min_args: required,
            max_args: (!variadic).then_some(entries.len() as u16),
            ..Signature::default()
        }
    }

    pub(super) fn function_type(&mut self, node: Node) -> TermId {
        let mut sig = Signature::default();
        let mut params = Vec::new();
        let mut got_params = false;
        for part in parts(node) {
            if part.kind() == "function_type_parameters" {
                self.b.enter(ScopeKind::Head, self.b.span(part));
                got_params = true;
                for param in parts(part) {
                    let mut ty = Builder::unknown();
                    if param.kind() == "parameter" {
                        for p in parts(param) {
                            if p.kind() == "identifier" {
                                self.b.declare(p, DeclKind::Variable, Flags::LOCAL | Flags::OUTLINE_HIDDEN);
                            } else {
                                ty = self.node(p);
                            }
                        }
                    } else {
                        ty = self.node(param);
                    }
                    params.push(ty);
                }
                self.b.leave();
            } else {
                let term = self.node(part);
                if is_type(part) {
                    if got_params {
                        let nullable = node.parent().is_some_and(|parent| parent.kind() == "nullable_type");
                        let result = if nullable { self.b.term(Term::Pointer(term)) } else { term };
                        sig.results = self.b.list(&[result]);
                    } else {
                        sig.receiver = Some(term);
                    }
                }
            }
        }
        sig.params = self.b.list(&params);
        sig.min_args = params.len() as u16;
        sig.max_args = Some(sig.min_args);
        let id = self.b.facts.signatures.push(sig);
        self.b.term(Term::Function(id))
    }

    pub(super) fn property(&mut self, node: Node) {
        let Some(binding) = parts(node).find(|part| is_binding(*part)) else {
            return;
        };
        let around = self.b.scope();
        let mut flags = self.flags(node);
        if flags.has(Flags::MEMBER) {
            flags |= Flags::CHECK_CALLABLE;
        }
        let mut receiver = None;
        let head = self.b.enter(ScopeKind::Head, self.b.span(node));
        self.documented(node, head);
        for part in parts(node).take_while(|p| *p != binding) {
            let term = self.node(part);
            if is_type(part) {
                receiver = Some(term);
                flags |= Flags::EXTENSION;
            }
        }
        self.b.stand_in(around);
        let local = matches!(self.b.facts.scopes[around].kind, ScopeKind::Function | ScopeKind::Block);
        let start = if local { self.b.span(node).end } else { 0 };
        // A destructuring declaration has one initializer and a separate
        // slot for each binding, including an ignored slot before a name.
        if local && binding.kind() == "multi_variable_declaration" {
            self.pattern(binding, flags, start, head, |this| {
                this.b.stand_in(head);
                parts(node).skip_while(|p| *p != binding).nth(1).map_or_else(Builder::unknown, |n| this.node(n))
            });
            self.b.leave();
            return;
        }
        let field = self.binding(binding, flags, start, head);
        if let (Some(decl), Some(ty)) = (field, receiver) {
            self.b.facts.scopes[head].decl = Some(decl);
            let signature = Signature { receiver: Some(ty), ..Signature::default() };
            self.b.facts.decls[decl].signature = Some(self.b.facts.signatures.push(signature));
        }
        let mutable = has(node, "var");
        let mut value = None;
        self.b.stand_in(head);
        for part in parts(node).skip_while(|p| *p != binding).skip(1) {
            if matches!(part.kind(), "getter" | "setter") {
                let scope = self.b.enter(ScopeKind::Function, self.b.span(part));
                self.b.facts.scopes[scope].decl = field;
                self.b.facts.scopes[scope].opening = receiver.map(|ty| Opening::MembersOf(self.b.term(Term::Cast(ty))));
                for p in parts(part) {
                    if p.kind() == "identifier" {
                        self.b.declare(p, DeclKind::Variable, Flags::PARAMETER | Flags::OUTLINE_HIDDEN);
                    } else {
                        let term = self.node(p);
                        if part.kind() == "getter" && p.kind() == "function_body" && has(p, "=") {
                            value = Some(term);
                        }
                    }
                }
                self.b.leave();
            } else {
                if flags.has(Flags::MEMBER) {
                    if let Some(init) = self.init {
                        self.b.stand_in(init);
                    }
                }
                value = Some(match (part.kind(), field.map(|id| self.b.facts.decls[id].typing)) {
                    ("lambda_literal", Some(Typing::Written(ty))) => self.lambda(part, Some(ty)),
                    _ => self.node(part),
                });
                self.b.stand_in(head);
            }
        }
        if let Some(id) = field {
            if !local {
                self.project(id, node);
            }
            let item = &mut self.b.facts.decls[id];
            if mutable && local {
                self.flow.mutable.insert(id);
            }
            if item.typing == Typing::Unknown && !flags.has(Flags::OVERRIDABLE) {
                if let Some(term) = value {
                    item.typing = Typing::Value(term);
                }
            }
        }
        self.b.leave();
    }

    /// Declare names in source order, then read their one initializer in the right scope.
    pub(super) fn pattern(
        &mut self,
        node: Node,
        flags: Properties,
        start: u32,
        written: ScopeId,
        input: impl FnOnce(&mut Self) -> TermId,
    ) {
        if node.kind() != "multi_variable_declaration" {
            let decl = self.binding(node, flags, start, written);
            let value = input(self);
            if let Some(id) = decl.filter(|&id| self.b.facts.decls[id].typing == Typing::Unknown) {
                self.b.facts.decls[id].typing = Typing::Value(value);
            }
            return;
        }
        let mut slots = Vec::new();
        let mutable = node.parent().is_some_and(|p| has(p, "var"));
        for (i, part) in parts(node).filter(|p| is_binding(*p)).enumerate() {
            let Some(id) = self.binding(part, flags, start, written) else { continue };
            if mutable {
                self.flow.mutable.insert(id);
            }
            if self.b.facts.decls[id].typing == Typing::Unknown {
                slots.push((i, id));
            }
        }
        let of = input(self);
        for (i, id) in slots {
            let term = self.b.term(Term::Element { of, part: Part::Nth(i as u32) });
            self.b.facts.decls[id].typing = Typing::Value(term);
        }
    }

    pub(super) fn binding(&mut self, node: Node, flags: Properties, start: u32, written: ScopeId) -> Option<DeclId> {
        let name = child(node, "identifier")?;
        let mut pieces = parts(node);
        for part in pieces.by_ref().take_while(|p| *p != name) {
            self.node(part);
        }
        let decl = self.b.declare(name, DeclKind::Variable, flags);
        self.b.facts.decls[decl].visible_from = start;
        if flags.has(Flags::PARAMETER) {
            self.b.facts.decls[decl].flags |= Flags::OUTLINE_HIDDEN;
        }
        let scope = self.b.stand_in(written);
        for part in pieces {
            let term = self.node(part);
            if is_type(part) {
                self.b.facts.decls[decl].typing = Typing::Written(term);
            }
        }
        self.b.stand_in(scope);
        Some(decl)
    }
}

/// Some annotations promise to use the name of a parameter or field unless
/// there is a literal key. A route or test name does not make that promise.
fn framework(b: &Builder, modifiers: Node, parameter: bool) -> Properties {
    let mut flags = Properties::default();
    for annotation in parts(modifiers).filter(|n| n.kind() == "annotation") {
        let ctor = child(annotation, "constructor_invocation").unwrap_or(annotation);
        let Some(name) = child(ctor, "user_type").and_then(|ty| parts(ty).last()) else { continue };
        let key = child(ctor, "value_arguments").is_some_and(|args| {
            parts(args).any(|arg| {
                let Some(value) = child(arg, "string_literal") else { return false };
                let named = child(arg, "identifier");
                named.is_none_or(|key| matches!(b.text(key), "name" | "value"))
                    && value.named_child_count() == 1
                    && first_part(value).is_some_and(|v| v.kind() == "string_content" && !b.text(v).is_empty())
            })
        });
        match b.text(name) {
            "RequestParam" | "PathVariable" | "RequestHeader" | "CookieValue" | "RequestPart" | "Query" | "Path"
            | "Header" | "QueryParameter" | "PathParameter"
                if parameter && !key =>
            {
                flags |= marks::MAPPED
            }
            "Entity"
            | "Resource"
            | "Embeddable"
            | "MappedSuperclass"
            | "Serializable"
            | "JsonClass"
            | "JsonIgnoreProperties"
            | "JsonInclude"
            | "JsonNaming"
                if !parameter =>
            {
                flags |= marks::MAPPED
            }
            "SerialName" | "SerializedName" | "JsonProperty" | "Json" | "ColumnInfo" | "Column" if !parameter => {
                if key {
                    flags |= marks::MAPPED;
                } else {
                    flags |= Flags::OPEN_USES;
                }
            }
            _ => {}
        }
    }
    flags
}
