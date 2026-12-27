//! Python functions, classes and types. A definition gives its name a value when the code comes to it.

use super::*;

impl Python<'_, '_> {
    pub(super) fn decorated(&mut self, node: Node) {
        let decorators: Vec<_> = parts(node).filter(|part| part.kind() == "decorator").collect();
        for decorator in &decorators {
            self.content(*decorator);
        }
        let Some(definition) = node.child_by_field_name("definition") else { return };
        match definition.kind() {
            "function_definition" => self.function(definition, &decorators),
            _ => drop(self.node(definition)),
        }
    }

    pub(super) fn function(&mut self, node: Node, decorators: &[Node]) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let whole = self.b.span(node);
        let around = self.b.scope();
        let class = (self.b.facts.scopes[around].kind == ScopeKind::Type).then(|| self.b.container());
        let is_decorated = |by: &[&str]| {
            let name = |decorator: &Node| first_part(*decorator).map_or("", |inner| last_name(self.b, inner));
            decorators.iter().map(name).any(|name| by.contains(&name))
        };
        let (is_overload, is_property) = (is_decorated(&["overload"]), is_decorated(&["property", "cached_property"]));
        let is_static = is_decorated(&["staticmethod"]);
        let own_name = self.name_at(name);
        let is_code_behind = self.overloads.remove(&(around, own_name));
        let is_part = self.is_accessor(name, decorators) || is_code_behind || is_overload;
        let mut flags = if class.is_some() { Flags::METHOD } else { Flags::default() };
        if is_part {
            flags |= Flags::PART;
        }
        if is_overload {
            flags |= Flags::SIGNATURE;
        }
        // The name counts only behind whatever stands in front of the code.
        let (decl, held) = self.held(|python| python.declare(name, DeclKind::Function, flags));
        if is_overload {
            self.overloads.insert((around, own_name));
        }
        let parameters = node.child_by_field_name("parameters");
        let has_head = node.child_by_field_name("type_parameters").is_some()
            || node.child_by_field_name("return_type").is_some()
            || parameters
                .into_iter()
                .flat_map(parts)
                .any(|part| part.kind().contains("typed") || part.kind().contains("default"));
        if has_head {
            let head = self.b.enter(ScopeKind::Head, whole);
            self.b.facts.scopes[head].decl = decl;
            self.type_parameters(node);
        }
        let scope = self.b.open(ScopeKind::Function, whole);
        let class = class.filter(|_| !is_static);
        let (signature, own) = self.held(|python| python.signature(parameters, scope, class));
        if is_code_behind {
            // A label in a call names a parameter of one of the overloads.
            let own = self.b.facts.tags.iter_mut().rev().take_while(|(at, _)| *at >= signature.params.start);
            own.for_each(|(_, tag)| tag.parameter = None);
        }
        let results = node.child_by_field_name("return_type").map(|ty| self.annotation(ty));
        let results = self.b.list(results.as_slice());
        let signature = self.b.facts.signatures.push(Signature { results, ..signature });
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(signature);
            if let (true, [result]) = (is_property, self.b.facts.list(results)) {
                let result = *result;
                self.typing(decl, Typing::Written(result));
            }
        }
        self.b.release(held);
        let body = node.child_by_field_name("body");
        self.b.step_into(scope);
        self.b.facts.scopes[scope].decl = decl;
        self.b.facts.scopes[scope].body = body.map_or(whole.end, |body| self.b.span(body).start);
        self.b.release(own);
        let receiver = self.receiver_of(parameters, class, around);
        let outer = std::mem::replace(&mut self.receiver, receiver);
        self.body(decl, body);
        self.receiver = outer;
        self.b.leave();
        if has_head {
            self.b.leave();
        }
    }

    /// Reads the code of a definition, whose names belong to it.
    fn body(&mut self, decl: Option<DeclId>, body: Option<Node>) {
        let path = self.b.path_or_unnamed(decl);
        self.b.enter_container(path);
        if let (Some(decl), Some(text)) = (decl, body.and_then(|body| self.docstring(body))) {
            self.b.facts.decls[decl].doc = Some(text);
        }
        self.each(body);
        self.b.leave_container();
    }

    /// Whether a function is another accessor of the property before it, so that the two are one thing.
    fn is_accessor(&mut self, name: Node, decorators: &[Node]) -> bool {
        let own = self.b.text(name);
        let is_accessor = |decorator: &Node| {
            let Some(inner) = first_part(*decorator).filter(|inner| inner.kind() == "attribute") else { return false };
            let object = inner.child_by_field_name("object").map(|object| self.b.text(object));
            object == Some(own) && matches!(last_name(self.b, inner), "setter" | "getter" | "deleter")
        };
        if !decorators.iter().any(is_accessor) {
            return false;
        }
        let first = self.b.bound_here(own);
        for decl in first.map_or(Vec::new(), |first| self.b.bound_from(first)) {
            self.b.facts.decls[decl].flags |= Flags::PART;
        }
        true
    }

    /// The first parameter of a method. A function inside of the method sees it too, unless it has one of that name.
    fn receiver_of(&self, list: Option<Node>, class: Option<TypePath>, body: ScopeId) -> Option<Receiver> {
        let name_of = |part: Node| {
            let part = part.child_by_field_name("name").unwrap_or(part);
            let name = if part.kind() == "identifier" { Some(part) } else { first_part(part) };
            name.and_then(|name| self.b.known(self.b.text(name)))
        };
        let mut names = list.into_iter().flat_map(parts).filter_map(name_of);
        match class {
            Some(class) => names.next().map(|name| Receiver { name, class, body }),
            None => self.receiver.filter(|receiver| names.all(|name| name != receiver.name)),
        }
    }

    pub(super) fn lambda(&mut self, node: Node) -> TermId {
        let whole = self.b.span(node);
        let scope = self.b.open(ScopeKind::Function, whole);
        let (signature, own) =
            self.held(|python| python.signature(node.child_by_field_name("parameters"), scope, None));
        self.b.step_into(scope);
        self.b.release(own);
        let result = self.field(node, "body").unwrap_or(Builder::unknown());
        self.b.leave();
        let results = self.b.list(&[result]);
        let signature = self.b.facts.signatures.push(Signature { results, ..signature });
        self.b.term(Term::Function(signature))
    }

    /// Declares the parameters in the scope of a function. What they are set to and written with is read outside of it.
    fn signature(&mut self, list: Option<Node>, scope: ScopeId, class: Option<TypePath>) -> Signature {
        let mut params: Vec<(TermId, Tag)> = Vec::new();
        let mut only_named = Marks::default();
        for each in list.into_iter().flat_map(parts) {
            let (name, own) = match each.kind() {
                "positional_separator" => {
                    // No call can name those before it.
                    params.iter_mut().for_each(|(_, tag)| *tag = Tag { marks: tag.marks, ..Tag::default() });
                    continue;
                }
                "keyword_separator" => {
                    only_named = Marks::ONLY_NAMED;
                    continue;
                }
                "default_parameter" | "typed_default_parameter" => {
                    (each.child_by_field_name("name"), Marks::OPTIONAL | only_named)
                }
                "typed_parameter" => (first_part(each), only_named),
                _ => (Some(each), only_named),
            };
            let Some(name) = name else { continue };
            let (name, marks) = match name.kind() {
                "list_splat_pattern" => (first_part(name), Marks::MANY),
                "dictionary_splat_pattern" => (first_part(name), Marks::ANY_NAME),
                _ => (Some(name), own),
            };
            let Some(name) = name.filter(|name| name.kind() == "identifier") else { continue };
            let is_one = !marks.has(Marks::MANY | Marks::ANY_NAME);
            only_named = if is_one { only_named } else { Marks::ONLY_NAMED };
            params.push(self.parameter(each, name, scope, (marks, is_one), class.filter(|_| params.is_empty())));
        }
        let can_lack = Marks::OPTIONAL | Marks::MANY | Marks::ANY_NAME;
        let least = params.iter().filter(|(_, tag)| !tag.marks.has(can_lack)).count();
        let is_open = params.iter().any(|(_, tag)| tag.marks.has(Marks::MANY | Marks::ANY_NAME));
        Signature {
            receiver: None,
            params: self.b.tagged(&params),
            results: List::default(),
            min_args: count(least).unwrap_or(u16::MAX),
            max_args: count(params.len()).filter(|_| !is_open),
        }
    }

    /// Declares one parameter, which is the receiver if there is a `class`.
    fn parameter(
        &mut self,
        node: Node,
        name: Node,
        scope: ScopeId,
        (marks, is_one): (Marks, bool),
        class: Option<TypePath>,
    ) -> (TermId, Tag) {
        let container = self.b.container();
        let decl = self.b.declare_in(name, DeclKind::Variable, Flags::PARAMETER, scope, container);
        let spot = (scope, self.name_at(name));
        self.variables.insert(spot, decl);
        let ty = node.child_by_field_name("type").map(|ty| self.annotation(ty));
        self.field(node, "value");
        let (ty, marks) = match (ty, class) {
            (None, Some(class)) => (self.b.term(Term::This { class, instance: true }), marks | Marks::RECEIVER),
            (Some(ty), class) => (ty, if class.is_some() { marks | Marks::RECEIVER } else { marks }),
            (None, None) => (Builder::unknown(), marks),
        };
        self.typing(decl, if ty == Builder::unknown() { Typing::Unknown } else { Typing::Written(ty) });
        let label = self.b.facts.decls[decl].name;
        (ty, Tag { label: is_one.then_some(label), parameter: is_one.then_some(decl), marks })
    }

    /// `[T: Bound, *Ts, **P]`
    fn type_parameters(&mut self, node: Node) {
        for ty in node.child_by_field_name("type_parameters").into_iter().flat_map(parts) {
            self.type_parameter(ty);
        }
    }

    fn type_parameter(&mut self, ty: Node) {
        let mut inside = first_part(ty).unwrap_or(ty);
        let mut bound = None;
        if inside.kind() == "constrained_type" {
            bound = inside.named_child(1);
            let Some(own) = first_part(inside).and_then(first_part) else { return };
            inside = own;
        }
        if inside.kind() == "splat_type" {
            let Some(own) = first_part(inside) else { return };
            inside = own;
        }
        if inside.kind() == "identifier" {
            let decl = self.b.declare(inside, DeclKind::Type, Flags::TYPE_PARAMETER);
            if let Some(bound) = bound.map(|bound| self.annotation(bound)) {
                self.typing(decl, Typing::Written(bound));
            }
        }
    }

    pub(super) fn class(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        // The name counts only when the body has run.
        let (decl, held) = self.held(|python| python.declare(name, DeclKind::Class, Flags::default()));
        let has_head = node.child_by_field_name("type_parameters").is_some();
        if has_head {
            let head = self.b.enter(ScopeKind::Head, self.b.span(node));
            self.b.facts.scopes[head].decl = decl;
            self.type_parameters(node);
        }
        let path = self.b.path_or_unnamed(decl);
        for base in node.child_by_field_name("superclasses").into_iter().flat_map(parts) {
            self.base(base, path);
        }
        let body = node.child_by_field_name("body");
        let scope = self.b.enter(ScopeKind::Type, self.b.span(body.unwrap_or(node)));
        self.b.facts.scopes[scope].decl = decl;
        let receiver = self.receiver.take();
        self.body(decl, body);
        self.receiver = receiver;
        self.b.leave();
        if has_head {
            self.b.leave();
        }
        self.b.release(held);
    }

    fn base(&mut self, node: Node, class: TypePath) {
        if node.kind() != "keyword_argument" {
            let term = self.node(node);
            return self.b.base(class, BaseKind::Extends, term, Some(self.b.span(node)));
        }
        if let Some(name) = node.child_by_field_name("name") {
            // Whatever creates the class takes the others.
            let is_meta = self.b.text(name) == "metaclass";
            let other = Place::Member(Builder::unknown());
            self.b.add_use(name, if is_meta { Place::Excluded(Exclusion::Description) } else { other }, Usage::Read);
        }
        self.field(node, "value");
    }

    /// `type Name[T] = value`
    pub(super) fn type_alias(&mut self, node: Node) {
        let Some((left, right)) = node.child_by_field_name("left").zip(node.child_by_field_name("right")) else {
            return;
        };
        let Some(written) = first_part(left) else { return };
        let generic = Some(written).filter(|written| written.kind() == "generic_type");
        let Some(name) = generic.map_or(Some(written), first_part) else { return };
        if name.kind() != "identifier" {
            // To the grammar, `type(value).name = 1` is an alias as well.
            self.node(written);
            self.node(right);
            return;
        }
        let (decl, held) = self.held(|python| python.declare(name, DeclKind::Type, Flags::ALIAS));
        self.b.enter(ScopeKind::Head, self.b.span(node));
        for ty in generic.into_iter().flat_map(|generic| parts(generic).skip(1).collect::<Vec<_>>()).flat_map(parts) {
            self.type_parameter(ty);
        }
        let ty = self.annotation(right);
        decl.into_iter().for_each(|decl| self.typing(decl, Typing::Written(ty)));
        self.b.leave();
        self.b.release(held);
    }

    /// The text at the start of a body that describes what has it.
    fn docstring(&self, body: Node) -> Option<Arc<str>> {
        let first = first_part(body).filter(|first| first.kind() == "expression_statement").and_then(first_part)?;
        let text = &self.b.source[quoted(first)?];
        let mut lines = text.trim_end().lines();
        let head = lines.next()?.trim();
        let rest: Vec<_> = lines.collect();
        let depth = |line: &&str| (!line.trim().is_empty()).then(|| line.len() - line.trim_start().len());
        let least = rest.iter().filter_map(depth).min().unwrap_or(0);
        let rest = rest.iter().map(|line| line.get(least..).unwrap_or_default().trim_end());
        let text = std::iter::once(head).chain(rest).collect::<Vec<_>>().join("\n");
        Some(text.trim()).filter(|text| !text.is_empty()).map(Arc::from)
    }
}
