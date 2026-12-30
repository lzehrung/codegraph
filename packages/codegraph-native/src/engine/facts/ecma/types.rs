//! Written types, and the declarations that only name one.

use super::*;

impl Ecma<'_, '_> {
    /// An interface or a type alias. An object type behind an alias has the alias as its container, like an interface.
    pub(super) fn named_type(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let whole = self.b.span(node);
        let is_alias = node.kind() == "type_alias_declaration";
        let (kind, flags) = if is_alias { (DeclKind::Type, Flags::ALIAS) } else { (DeclKind::Interface, Flags::PART) };
        let decl = self.b.declare(name, kind, flags);
        let path = self.b.facts.decls[decl].path;
        self.b.enter(ScopeKind::Head, whole);
        self.b.enter_container(path);
        self.type_parameters(node);
        for clause in parts(node).filter(|part| part.kind() == "extends_type_clause") {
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
        self.b.leave_container();
        self.b.leave();
    }

    pub(super) fn enumeration(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let decl = self.b.declare(name, DeclKind::Enum, Flags::PART);
        let Some(body) = node.child_by_field_name("body") else { return };
        let scope = self.b.enter(ScopeKind::Type, self.b.span(body));
        self.b.facts.scopes[scope].decl = Some(decl);
        self.b.enter_container(self.b.facts.decls[decl].path);
        let number = self.b.term(Term::Literal(Literal::Number));
        for part in parts(body) {
            if let Some(name) = key_name(part.child_by_field_name("name").unwrap_or(part)) {
                let member = self.b.declare(name, DeclKind::Variable, Flags::MEMBER);
                // The values behind it read it by its bare name.
                self.b.bind(member);
                self.b.facts.decls[member].meaning = Meaning::VALUE | Meaning::TYPE;
                self.b.facts.decls[member].typing = Typing::Written(number);
            }
            self.field(part, "value");
        }
        self.b.leave_container();
        self.b.leave();
    }

    /// `declare module "x" {}`, and `namespace A.B {}`, which is short for `namespace A { export namespace B {} }`.
    pub(super) fn namespace(&mut self, node: Node) {
        let (name, body) = (node.child_by_field_name("name"), namespace_body(node));
        if let Some(from) = name.filter(|name| name.kind() == "string") {
            // What stands in `declare module "./other"` belongs to that module, so the file depends on it.
            let module = self.load(self.string(from), ImportKind::Effect, Form::clause(true));
            self.address(Some(from), Some(module));
            let module = self.b.term(Term::Loaded(module));
            // A string that is no path can name a module that only such blocks declare.
            let far = Some(self.string(from)).filter(|from| !from.starts_with('.'));
            let far = far.map(|from| of_name(path_of(GLOBAL_PATH, Name::new(&format!("\"{from}\"")))));
            let path = far.unwrap_or_else(|| self.b.unnamed_path());
            if let Some(body) = body {
                self.block(node, body, path, module);
            }
            return;
        }
        let outwards = std::iter::successors(name, |name| name.child_by_field_name("object"));
        let mut names: Vec<_> = outwards.map(|name| name.child_by_field_name("property").unwrap_or(name)).collect();
        names.reverse();
        for name in &names {
            let decl = self.b.declare(*name, DeclKind::Namespace, Flags::PART);
            if body.is_none_or(holds_types_only) {
                self.b.facts.decls[decl].meaning = Meaning::NAMESPACE;
                if let Some(added) = self.b.last_added() {
                    self.b.facts.uses[added].usage = Usage::Qualifier;
                }
            }
            let whole = Span { end: self.b.span(body.unwrap_or(node)).end, ..self.b.span(node) };
            let scope = self.b.enter(ScopeKind::Namespace, whole);
            self.b.facts.scopes[scope].decl = Some(decl);
            self.b.enter_container(self.b.facts.decls[decl].path);
        }
        if let Some(body) = body {
            self.names_in(node, body);
            self.last_body = Some(body.id());
        }
        for _ in names {
            self.b.leave_container();
            self.b.leave();
        }
    }

    /// A block that adds to what `module` stands for, which can be something that nobody knows.
    pub(super) fn block(&mut self, node: Node, body: Node, path: TypePath, module: TermId) {
        self.b.enter(ScopeKind::Namespace, self.b.span(node));
        self.b.enter_block(path, Some(module));
        self.names_in(node, body);
        self.b.leave_container();
        self.b.leave();
    }

    /// Reads the body of the namespace or the block `node`, whose scope was just entered.
    fn names_in(&mut self, node: Node, body: Node) {
        let scope = self.b.scope();
        // In code the other parts only see what this one exports. A file that describes code from elsewhere has `declare`
        // somewhere around the names, or `export` in front of the whole statement.
        let around: Vec<_> = std::iter::successors(Some(node), Node::parent).map(|each| each.kind()).collect();
        let is_code = !around.contains(&"ambient_declaration") && !around.ends_with(&["export_statement", "program"]);
        for part in parts(body) {
            let first = self.b.facts.decls.len();
            self.node(part);
            let is_private = is_code && part.kind() != "export_statement";
            let own = self.b.facts.decls.as_mut_slice()[first..].iter_mut();
            own.filter(|decl| is_private && decl.scope == scope).for_each(|decl| decl.flags.remove(Flags::EXPORTED));
        }
    }

    pub(super) fn type_parameters(&mut self, node: Node) {
        for parameter in node.child_by_field_name("type_parameters").into_iter().flat_map(parts) {
            let Some(name) = parameter.child_by_field_name("name") else { continue };
            let decl = self.b.declare(name, DeclKind::Type, Flags::TYPE_PARAMETER | Flags::UNLISTED);
            if let Some(constraint) = self.keyed(Some(name), parameter.child_by_field_name("constraint")) {
                self.b.facts.decls[decl].typing = Typing::Written(constraint);
            }
            self.field(parameter, "value");
        }
    }

    pub(super) fn written_type(&mut self, node: Node) -> TermId {
        let term = match node.kind() {
            "type_identifier" => {
                let of = self.keys.iter().rev().find(|(name, _)| self.is_spelling && *name == self.b.text(node));
                self.b.facts.derived.extend(of.map(|(_, of)| *of));
                return self.b.name_term(node, Place::Bare, Usage::Type);
            }
            "nested_type_identifier" => {
                let module = node.child_by_field_name("module");
                let of = module.map_or(Builder::unknown(), |module| self.qualifier(module));
                let Some(name) = node.child_by_field_name("name") else { return of };
                return self.b.name_term(name, Place::Member(of), Usage::Type);
            }
            "type_annotation" | "parenthesized_type" | "readonly_type" | "constraint" | "default_type"
            | "optional_type" => return self.content(node),
            "generic_type" => {
                let base = node.child_by_field_name("name");
                const CHANGES: [&str; 4] = ["Capitalize", "Lowercase", "Uncapitalize", "Uppercase"];
                let is_changed = base.is_some_and(|base| CHANGES.contains(&self.b.text(base)));
                let base = base.map_or(Builder::unknown(), |base| self.node(base));
                let outer = self.is_spelling;
                self.is_spelling |= is_changed;
                let ty = self.applied(node.child_by_field_name("type_arguments"), base);
                self.is_spelling = outer;
                return ty;
            }
            "template_literal_type" => {
                self.text(node);
                let outer = std::mem::replace(&mut self.is_spelling, true);
                self.children(node);
                self.is_spelling = outer;
                return Builder::unknown();
            }
            "index_type_query" => {
                let of = self.content(node);
                self.b.facts.derived.extend(self.is_spelling.then_some(of));
                self.key_owner = Some(of);
                return Builder::unknown();
            }
            "array_type" => Term::Sequence(self.content(node)),
            "union_type" => {
                let parts: Vec<_> = parts(node).map(|part| self.node(part)).collect();
                Term::Union(self.b.list(&parts))
            }
            // A value of `A & B` has the members of both.
            "intersection_type" => {
                let path = self.b.unnamed_path();
                for part in parts(node) {
                    let term = self.node(part);
                    self.b.base(path, BaseKind::Joins, term, None);
                }
                Term::Inline(path)
            }
            "object_type" => {
                let path = self.b.unnamed_path();
                self.naming(None, |ecma| ecma.members(node, path, None, None));
                Term::Inline(path)
            }
            "function_type" | "constructor_type" => {
                Term::Function(self.naming(None, |ecma| ecma.callable(node, None, ecma.receiver)))
            }
            "type_query" => Term::TypeOf(self.content(node)),
            "this_type" => return self.this(),
            "literal_type" => {
                first_part(node).into_iter().for_each(|value| self.text(value));
                Term::Literal(Literal::Other)
            }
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
                if let Some(name) = first_part(node) {
                    let (scope, container) = self.conditional.unwrap_or((self.b.scope(), self.b.container()));
                    self.b.declare_in(name, DeclKind::Type, Flags::TYPE_PARAMETER | Flags::UNLISTED, scope, container);
                }
                for constraint in parts(node).skip(1) {
                    self.node(constraint);
                }
                return Builder::unknown();
            }
            "mapped_type_clause" => {
                if let Some(name) = node.child_by_field_name("name") {
                    let (scope, path) = (self.b.scope(), self.b.unnamed_path());
                    self.b.declare_in(name, DeclKind::Type, Flags::TYPE_PARAMETER | Flags::UNLISTED, scope, path);
                }
                self.keyed(node.child_by_field_name("name"), node.child_by_field_name("type"));
                self.field(node, "alias");
                return Builder::unknown();
            }
            // The name in `[key: string]` only describes the key.
            "index_signature" => {
                self.described(node, "name");
                return Builder::unknown();
            }
            "tuple_type" => {
                let mut items = Vec::new();
                for part in parts(node) {
                    let item = match part.kind() {
                        "required_parameter" | "optional_parameter" => self.described(part, "name"),
                        _ => self.node(part),
                    };
                    items.push(item);
                }
                let name = self.b.name("[tuple]");
                let base = self.b.term(Term::BuiltIn(name));
                let args = self.b.list(&items);
                let term = self.b.term(Term::Unknown);
                self.b.facts.hints.push((term, Term::Applied { base, args }));
                return term;
            }
            "conditional_type" => {
                let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
                let path = self.b.unnamed_path();
                let outer = self.conditional.replace((scope, path));
                self.children(node);
                self.conditional = outer;
                self.b.leave();
                return Builder::unknown();
            }
            // `Type["name"]` is the type of a member.
            "lookup_type" => {
                let mut parts = parts(node);
                let of = parts.next().map_or(Builder::unknown(), |of| self.node(of));
                let of = self.b.term(Term::Cast(of));
                let index = parts.next();
                let name = index.filter(|index| index.kind() == "literal_type").and_then(first_part);
                if let Some(name) = name.or(index).filter(|name| quoted(*name).is_some()) {
                    let member = self.b.name_term(name, Place::Member(of), Usage::Read);
                    return self.b.term(Term::TypeOf(member));
                }
                if let Some(index) = index {
                    self.naming(Some(Place::Member(of)), |ecma| ecma.node(index));
                }
                return Builder::unknown();
            }
            _ => return Builder::unknown(),
        };
        self.b.term(term)
    }

    /// Reads what a type parameter stands for, and takes note of the type whose keys it means: `K` in
    /// `[K in keyof Model]` and in `<K extends keyof Model>`.
    fn keyed(&mut self, name: Option<Node>, written: Option<Node>) -> Option<TermId> {
        self.key_owner = None;
        let term = self.node(written?);
        let owner = self.key_owner.take();
        self.keys.extend(name.zip(owner).map(|(name, of)| (self.b.text(name), of)));
        Some(term)
    }

    /// Reads a form in which the name in `field` only describes a part of a type.
    fn described(&mut self, node: Node, field: &str) -> TermId {
        let name = node.child_by_field_name(field);
        let mut ty = Builder::unknown();
        for part in parts(node) {
            if Some(part) != name {
                ty = self.node(part);
            } else if part.kind() == "identifier" {
                self.b.add_use(part, Place::Excluded(Exclusion::Description), Usage::Read);
            }
        }
        ty
    }

    /// What stands before the dot in a written type.
    fn qualifier(&mut self, node: Node) -> TermId {
        let names = node.child_by_field_name("object").zip(node.child_by_field_name("property"));
        let Some((object, name)) = names else {
            let term = self.node(node);
            self.b.set_usage(term, Usage::Qualifier);
            return term;
        };
        let of = self.qualifier(object);
        self.b.name_term(name, Place::Member(of), Usage::Qualifier)
    }

    pub(super) fn this(&mut self) -> TermId {
        let Some(class) = self.receiver.class else { return Builder::unknown() };
        self.b.term(Term::This { class, instance: !self.receiver.is_static })
    }
}
