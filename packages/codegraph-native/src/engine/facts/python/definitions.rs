//! Python functions, classes and types. A definition gives its name a value when the code comes to it.

use super::*;

/// Decorators whose function is still the one that the text writes.
const DECORATORS: &str =
    "abstractmethod abstractproperty asynccontextmanager cached_property classmethod contextmanager \
                          deleter final getter overload override property setter staticmethod";
// The shared static callable bit read by the column decoder.
const STATIC_METHOD: Flags = Flags(1 << 26);


/// The same for a class.
const CLASS_DECORATORS: &str =
    "attrs dataclass dataclass_transform define deprecated final frozen runtime_checkable s total_ordering unique";

/// Methods by which a class decides itself what its attributes hold.
const HOOKS: [&str; 5] = ["__delattr__", "__getattr__", "__getattribute__", "__init_subclass__", "__setattr__"];

/// Methods that get the class without saying so.
const CLASS_METHODS: [&str; 3] = ["__class_getitem__", "__init_subclass__", "__new__"];

impl<'s> Python<'_, 's> {
    pub(super) fn decorated(&mut self, node: Node) {
        let decorators: Vec<_> = parts(node).filter(|part| part.kind() == "decorator").collect();
        for decorator in &decorators {
            let of = self.content(*decorator);
            // The one of `@name(value)` is whatever the call gives.
            if let Term::Name(id) = self.b.facts.terms[of] {
                self.b.facts.uses[id].usage = Usage::Decorator;
            }
        }
        let Some(definition) = node.child_by_field_name("definition") else { return };
        match definition.kind() {
            "function_definition" => self.function(definition, &decorators),
            _ => self.class(definition, &decorators),
        }
    }

    /// The names of what decorates a definition.
    fn names_of(&self, decorators: &[Node]) -> Vec<&'s str> {
        decorators.iter().map(|each| first_part(*each).map_or("", |inner| last_name(self.b, inner))).collect()
    }

    pub(super) fn function(&mut self, node: Node, decorators: &[Node]) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let whole = self.b.span(node);
        let around = self.b.scope();
        let class = (self.b.facts.scopes[around].kind == ScopeKind::Type).then(|| self.b.container());
        let decorated_by = self.names_of(decorators);
        let is_decorated = |by: &[&str]| decorated_by.iter().any(|name| by.contains(name));
        let is_overload = is_decorated(&["overload"]);
        let is_property = is_decorated(&["abstractproperty", "cached_property", "property"]);
        // Code can put another value in its place.
        let is_replaceable = is_decorated(&["cached_property"]);
        let is_known = decorated_by.iter().all(|by| has_word(DECORATORS, by));
        let is_static = is_decorated(&["staticmethod"]);
        let is_class = is_decorated(&["classmethod"]) || CLASS_METHODS.contains(&self.b.text(name));
        let own_name = self.name_at(name);
        let is_code_behind = self.overloads.remove(&(around, own_name));
        let accessed = self.accessed(name, decorators);
        let is_part = accessed.is_some() || is_code_behind || is_overload;
        let is_plain = class.is_some() && !is_static && !is_class;
        let mut flags = if is_plain { Flags::METHOD } else { Flags::default() };
        if class.is_some() && is_known {
            if is_static {
                flags |= STATIC_METHOD;
            } else if is_class {
                flags |= Flags::CLASS_METHOD;
            }
        }
        if is_part {
            flags |= Flags::PART;
        }
        if is_overload {
            flags |= Flags::SIGNATURE;
        }
        if is_replaceable {
            flags |= Flags::LOOSE;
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
        let class = class.filter(|_| !is_static).map(|class| (class, is_class));
        self.is_generic = node.child_by_field_name("type_parameters").is_some();
        let own = parameters.and_then(first_part).filter(|_| class.is_some()).and_then(|own| self.variable_of(own));
        let own = own.map(|(name, _)| name).or(self.own_variable.filter(|_| class.is_none()));
        let around_variable = std::mem::replace(&mut self.own_variable, own);
        let (signature, own) = self.held(|python| python.signature(parameters, scope, class));
        self.is_generic = false;
        if is_code_behind {
            // A label in a call names a parameter of one of the overloads.
            let own = self.b.facts.tags.iter_mut().rev().take_while(|(at, _)| *at >= signature.params.start);
            own.for_each(|(_, tag)| tag.parameter = None);
        }
        let result = node.child_by_field_name("return_type").map(|ty| self.annotation(ty));
        let result = result.unwrap_or(Builder::unknown());
        let results = self.b.list(&[result]);
        let signature = self.b.facts.signatures.push(Signature { results, ..signature });
        if let Some(own) = class.and_then(|(class, _)| self.classes.get_mut(&class)) {
            own.has_init |= self.b.text(name) == "__init__";
            own.new = own.new.or(Some(signature).filter(|_| self.b.text(name) == "__new__"));
        }
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(signature);
            if is_plain && !is_property {
                let params = self.b.facts.signatures[signature].params;
                if let Some(parameter) = tags_in(&self.b.facts.tags, params).first().and_then(|(_, tag)| tag.parameter)
                {
                    if let Typing::Written(value) = self.b.facts.decls[parameter].typing {
                        let (name, method) = (self.b.facts.decls[decl].name, self.b.facts.decls[decl].stable);
                        let class = self.b.facts.decls[decl].container;
                        let guarded = self.b.term(Term::Receiver { class, name, method, value });
                        self.typing(parameter, Typing::Written(guarded));
                    }
                }
            }
            let of_property = accessed.map(|first| self.b.facts.decls[first].typing);
            if let Some(typing) = of_property.filter(|typing| *typing != Typing::Unknown) {
                self.typing(decl, typing);
            } else if is_property || !is_known {
                // Nobody here knows what another decorator makes of the function.
                self.typing(decl, Typing::Written(if is_property { result } else { Builder::unknown() }));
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
        let narrowed = std::mem::take(&mut self.narrowed);
        self.body(decl, body);
        (self.receiver, self.narrowed, self.own_variable) = (outer, narrowed, around_variable);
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

    /// The property before a function that is another accessor of it, so that the two are one thing.
    fn accessed(&mut self, name: Node, decorators: &[Node]) -> Option<DeclId> {
        let own = self.b.text(name);
        let is_accessor = |decorator: &Node| {
            let Some(inner) = first_part(*decorator).filter(|inner| inner.kind() == "attribute") else { return false };
            let object = inner.child_by_field_name("object").map(|object| self.b.text(object));
            object == Some(own) && matches!(last_name(self.b, inner), "setter" | "getter" | "deleter")
        };
        let first = self.b.bound_here(own).filter(|_| decorators.iter().any(is_accessor))?;
        for decl in self.b.bound_from(first) {
            self.b.facts.decls[decl].flags |= Flags::PART;
        }
        Some(first)
    }

    /// The first parameter of a method. A function inside of the method sees it too, unless it has one of that name.
    fn receiver_of(&self, list: Option<Node>, class: Option<(TypePath, bool)>, body: ScopeId) -> Option<Receiver> {
        let name_of = |part: Node| {
            let part = part.child_by_field_name("name").unwrap_or(part);
            let name = if part.kind() == "identifier" { Some(part) } else { first_part(part) };
            name.and_then(|name| self.b.known(self.b.text(name)))
        };
        let mut names = list.into_iter().flat_map(parts).filter_map(name_of);
        match class {
            Some((class, is_class)) => names.next().map(|name| Receiver { name, class, body, is_class }),
            None => self.receiver.filter(|receiver| names.all(|name| name != receiver.name)),
        }
    }

    pub(super) fn lambda(&mut self, node: Node) -> TermId {
        let whole = self.b.span(node);
        let scope = self.b.open(ScopeKind::Function, whole);
        self.b.facts.scopes[scope].unnamed = Unnamed::Lambda;
        let (signature, own) =
            self.held(|python| python.signature(node.child_by_field_name("parameters"), scope, None));
        self.b.step_into(scope);
        self.b.release(own);
        let result = self.field(node, "body").unwrap_or(Builder::unknown());
        let result = self.b.kept(result);
        self.b.leave();
        let results = self.b.list(&[result]);
        let signature = self.b.facts.signatures.push(Signature { results, ..signature });
        self.b.term(Term::Function(signature))
    }

    /// Declares the parameters in the scope of a function. What they are set to and written with is read outside of it.
    fn signature(&mut self, list: Option<Node>, scope: ScopeId, class: Option<(TypePath, bool)>) -> Signature {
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
            let param = self.parameter(each, name, scope, (marks, is_one), class.filter(|_| params.is_empty()));
            params.push(param);
        }
        if class.is_some_and(|(_, is_class)| is_class) && !params.is_empty() {
            // No call passes the class.
            params.remove(0);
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

    /// The variable of types that a parameter is written with, `self: T` or `cls: type[T]`, and what a value of `T` has.
    fn variable_of(&self, parameter: Node) -> Option<(&'s str, Option<TermId>)> {
        let ty = parameter.child_by_field_name("type").and_then(first_part)?;
        let inside =
            if ty.kind() == "generic_type" { parts(ty).nth(1).and_then(first_part).and_then(first_part)? } else { ty };
        let (facts, name) = (&self.b.facts, self.b.text(inside).trim_matches(['"', '\'']));
        if self.b.bound_here(name).is_some_and(|own| facts.decls[own].flags.has(Flags::TYPE_PARAMETER)) {
            return Some((name, None));
        }
        let known = self.b.known(name)?;
        let known = self.variables.get(&(Builder::module_scope(), facts.name(known)))?;
        let Typing::Value(value) = facts.decls[*known].typing else { return None };
        let Term::Call { callee, args } = facts.terms[value] else { return None };
        let Term::Name(made) = facts.terms[callee] else { return None };
        let is_bound = |tag: &Tag| tag.label.is_some_and(|label| facts.text(label) == "bound");
        let bound = tags_in(&facts.tags, args).iter().find(|(_, tag)| is_bound(tag) && inside == ty);
        let bound = bound.map(|(at, _)| facts.lists[*at as usize]);
        (facts.text(facts.uses[made].name) == "TypeVar").then_some((name, bound))
    }

    /// Declares one parameter, which is the receiver if there is a `class`.
    fn parameter(
        &mut self,
        node: Node,
        name: Node,
        scope: ScopeId,
        (marks, is_one): (Marks, bool),
        class: Option<(TypePath, bool)>,
    ) -> (TermId, Tag) {
        let container = self.b.container();
        let decl = self.b.declare_in(name, DeclKind::Variable, Flags::PARAMETER | Flags::UNLISTED, scope, container);
        let spot = (scope, self.name_at(name));
        self.variables.insert(spot, decl);
        let ty = node.child_by_field_name("type").map(|ty| self.annotation(ty));
        let variable = self.variable_of(node).filter(|(name, _)| class.is_none() && self.own_variable != Some(name));
        // `self: T` is a value of the class all the same.
        let ty = ty.filter(|_| class.is_none() || self.own_variable.is_none());
        let ty = variable.and_then(|(_, bound)| bound).or(ty);
        if self.is_generic {
            // What it is set to does not see the type parameters.
            let around = self.b.facts.scopes[self.b.scope()].parent.unwrap_or(Builder::module_scope());
            let head = self.b.stand_in(around);
            self.field(node, "value");
            self.b.stand_in(head);
        } else {
            self.field(node, "value");
        }
        let (ty, marks) = match (ty, class) {
            (None, Some((class, is_class))) => {
                (self.b.term(Term::This { class, instance: !is_class }), marks | Marks::RECEIVER)
            }
            (Some(ty), class) => (ty, if class.is_some() { marks | Marks::RECEIVER } else { marks }),
            (None, None) => (Builder::unknown(), marks),
        };
        self.typing(
            decl,
            match self.b.facts.terms[ty] {
                Term::Unknown => Typing::Unknown,
                // The class itself, and no value of it.
                Term::This { instance: false, .. } => Typing::Value(ty),
                _ => Typing::Written(ty),
            },
        );
        if class.is_none() {
            self.b.written_value(decl, self.b.facts.decls[decl].typing);
        }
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

    pub(super) fn class(&mut self, node: Node, decorators: &[Node]) {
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
        let own = Class { name: self.b.text(name), ..Class::default() };
        self.classes.insert(path, own);
        // One inside of a function has members of its own.
        let is_shared = |decl: &Decl| !decl.flags.has(Flags::LOCAL) && decl.stable != FileFacts::first_stable(path);
        if decl.is_some_and(|decl| is_shared(&self.b.facts.decls[decl])) {
            // Another class before it has the name, and shares its members.
            self.b.base(path, BaseKind::Joins, Builder::unknown(), None);
        }
        for base in node.child_by_field_name("superclasses").into_iter().flat_map(parts) {
            self.base(base, path);
        }
        let body = node.child_by_field_name("body");
        let scope = self.b.enter(ScopeKind::Type, self.b.span(body.unwrap_or(node)));
        self.b.facts.scopes[scope].decl = decl;
        let (receiver, class) = (self.receiver.take(), self.class.replace(path));
        self.body(decl, body);
        (self.receiver, self.class) = (receiver, class);
        self.b.leave();
        if has_head {
            self.b.leave();
        }
        self.b.release(held);
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = self.created(node, decorators, path);
            if HOOKS.iter().any(|hook| self.b.has_declared(path_of(path, Name::new(hook)))) {
                self.opens(Term::This { class: path, instance: true });
            }
            if !self.names_of(decorators).iter().all(|by| has_word(CLASS_DECORATORS, by)) {
                // The name can stand for another class, and the code inside still belongs to this one.
                self.b.facts.decls[decl].flags |= Flags::LOOSE;
                self.classes.entry(path).and_modify(|own| own.is_open = true);
            }
        }
    }

    /// What a call of a class takes that has no `__init__`, if the class says that itself.
    fn created(&mut self, node: Node, decorators: &[Node], path: TypePath) -> Option<SignatureId> {
        let own = self.classes.get_mut(&path).filter(|own| !own.has_init)?;
        let fields = std::mem::take(&mut own.fields);
        let bases: Vec<_> = node.child_by_field_name("superclasses").into_iter().flat_map(parts).collect();
        let are = |names: &[&str]| bases.iter().all(|base| names.contains(&last_name(self.b, *base)));
        if own.new.is_some() {
            return own.new.filter(|_| are(&["bytes", "float", "int", "object", "str", "tuple", "type"]));
        }
        let is_made = !bases.is_empty() && are(&["NamedTuple", "TypedDict"]);
        if !is_made
            && !(self.names_of(decorators).contains(&"dataclass") && are(&["ABC", "Generic", "Protocol", "object"]))
        {
            return None;
        }
        let least = fields.iter().filter(|(_, tag)| !tag.marks.has(Marks::OPTIONAL)).count();
        let (params, max_args) = (self.b.tagged(&fields), count(fields.len()));
        let min_args = count(least).unwrap_or(u16::MAX);
        let signature = Signature { receiver: None, params, results: List::default(), min_args, max_args };
        Some(self.b.facts.signatures.push(signature))
    }

    /// Takes note of `name: Type` in the body of a class, which can be what a call of the class takes.
    pub(super) fn field_of_class(&mut self, decl: DeclId, (written, ty): (Node, TermId), value: Option<Node>) {
        let Decl { name, scope, container, .. } = self.b.facts.decls[decl];
        let is_field = scope == self.b.scope() && self.b.facts.scopes[scope].kind == ScopeKind::Type;
        let value = value.map(|value| (value, last_name(self.b, value) == "field"));
        let says = |word: &str| value.is_some_and(|(value, is_field)| is_field && self.b.text(value).contains(word));
        if !is_field || self.b.text(written).contains("ClassVar") {
            return;
        }
        // `field()` without a default says nothing about one.
        let has_default = value.is_some_and(|(_, is_field)| !is_field) || says("default");
        let marks = if has_default { Marks::OPTIONAL } else { Marks::default() };
        let own = self.classes.get_mut(&container);
        own.into_iter().for_each(|own| {
            own.fields.push((ty, Tag { label: Some(name), parameter: Some(decl), marks }));
        });
    }

    fn base(&mut self, node: Node, class: TypePath) {
        if node.kind() != "keyword_argument" {
            // `Base[Row]` is a written type.
            let strings = if node.kind() == "subscript" { Strings::Types } else { self.strings };
            let term = self.within(strings, |python| python.node(node));
            let name = last_name(self.b, node.child_by_field_name("value").unwrap_or(node));
            // These only say what kind of class it is.
            let is_protocol = name == "Protocol" || self.known_as(node) == Some("Protocol");
            let is_mark = is_protocol || matches!(name, "ABC" | "Generic" | "object");
            if let Some(own) = self.classes.get_mut(&class) {
                own.is_enum |= name.ends_with("Enum") || name.ends_with("Flag");
                own.is_protocol |= is_protocol;
                own.bases.extend((!is_mark).then_some(term));
            }
            if !is_mark {
                self.b.base(class, BaseKind::Extends, term, Some(self.b.span(node)));
            }
            return;
        }
        if let Some(name) = node.child_by_field_name("name") {
            // Whatever creates the class takes the others.
            let is_meta = self.b.text(name) == "metaclass";
            let by = node.child_by_field_name("value").map_or("", |by| last_name(self.b, by));
            if is_meta && !["ABCMeta", "EnumMeta", "EnumType", "type"].contains(&by) {
                self.opens(Term::This { class, instance: true });
            }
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
            self.target(written, Builder::unknown());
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
