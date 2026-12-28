//! Python expressions and the terms they reduce to.

use super::*;

/// Forms with a value of which nobody asks for more than its parts.
const PLAIN: [(&str, Literal); 7] = [
    ("ellipsis", Literal::Other),
    ("false", Literal::Bool),
    ("float", Literal::Number),
    ("integer", Literal::Number),
    ("none", Literal::Nothing),
    ("not_operator", Literal::Bool),
    ("true", Literal::Bool),
];

/// What takes types between brackets wherever it stands.
const TYPE_FORMS: [&str; 30] = [
    "Annotated",
    "AsyncGenerator",
    "AsyncIterable",
    "AsyncIterator",
    "Awaitable",
    "Callable",
    "ClassVar",
    "Coroutine",
    "Dict",
    "Final",
    "FrozenSet",
    "Generator",
    "Iterable",
    "Iterator",
    "List",
    "Literal",
    "Mapping",
    "MutableMapping",
    "Optional",
    "Sequence",
    "Set",
    "Tuple",
    "Type",
    "Union",
    "dict",
    "frozenset",
    "list",
    "set",
    "tuple",
    "type",
];

/// Others that hold what code gives them.
const HOLDING: [&str; 10] = [
    "Collection",
    "ContextVar",
    "DefaultDict",
    "Deque",
    "Namespace",
    "OrderedDict",
    "Queue",
    "SimpleNamespace",
    "defaultdict",
    "deque",
];

/// What sets or deletes an attribute by its name.
const SETTERS: [&str; 4] = ["__delattr__", "__setattr__", "delattr", "setattr"];

/// Methods that say what a copy of a value is, or what somebody stores and loads of it.
pub(crate) const COPY_HOOKS: &str = "__copy__ __deepcopy__ __getnewargs__ __getnewargs_ex__ __getstate__ __reduce__ \
                                  __reduce_ex__ __replace__ __setstate__";

impl<'s> Python<'_, 's> {
    pub(super) fn expression(&mut self, node: Node) -> TermId {
        let term = match node.kind() {
            "identifier" => {
                let usage = if self.strings == Strings::Types { Usage::Type } else { Usage::Read };
                self.reflects(node, node, None);
                let name = self.b.name_term(node, Place::Bare, usage);
                return self.own_class(node).unwrap_or_else(|| self.of_anything(node, name));
            }
            "attribute" => return self.attribute(node),
            "call" => return self.call(node),
            "subscript" => return self.subscript(node),
            "generic_type" => return self.generic(node),
            "string" => return self.string(node),
            "concatenated_string" => {
                self.children(node);
                Term::Literal(Literal::String)
            }
            "type" | "parenthesized_expression" => return self.content(node),
            "splat_type" | "constrained_type" => {
                self.children(node);
                return Builder::unknown();
            }
            "union_type" => self.union(node),
            "member_type" => return self.member_type(node),
            "dotted_name" => return self.dotted(node),
            "named_expression" => return self.walrus(node),
            "lambda" => return self.lambda(node),
            "list_comprehension" | "set_comprehension" | "generator_expression" => {
                let each = self.comprehension(node);
                Term::Sequence(self.b.kept(each))
            }
            "dictionary_comprehension" => {
                self.comprehension(node);
                Term::Map(Builder::unknown(), Builder::unknown())
            }
            "list" | "set" | "tuple" | "expression_list" => {
                let each: Vec<_> = parts(node).map(|part| self.part(part)).collect();
                let list = Term::Sequence(self.any(&each));
                if each.is_empty() || matches!(node.kind(), "list" | "set") {
                    list
                } else {
                    // Each place has a value of its own, and nothing can change which one that is.
                    Term::Applied { base: self.b.term(list), args: self.b.list(&each) }
                }
            }
            "dictionary" => {
                let (mut keys, mut values) = (Vec::new(), Vec::new());
                for part in parts(node) {
                    let [key, value] = ["key", "value"].map(|side| part.child_by_field_name(side));
                    // `**others`
                    let Some((key, value)) = key.zip(value) else {
                        keys.push(Builder::unknown());
                        values.push(Builder::unknown());
                        self.node(part);
                        continue;
                    };
                    keys.push(self.part(key));
                    values.push(self.part(value));
                }
                Term::Map(self.any(&keys), self.any(&values))
            }
            "binary_operator" if self.strings == Strings::Types => self.union(node),
            "binary_operator" | "unary_operator" | "comparison_operator" => self.operator(node),
            "boolean_operator" => self.alternatives(node, 1),
            "conditional_expression" => return self.conditional(node),
            "await" => Term::Await(self.content(node)),
            kind => {
                let Some((_, literal)) = PLAIN.iter().find(|(plain, _)| *plain == kind) else {
                    // No rule knows the form.
                    return Builder::unknown();
                };
                self.children(node);
                Term::Literal(*literal)
            }
        };
        self.b.term(term)
    }

    /// A class can say what each operator gives for its values, so only one between literals is known.
    fn operator(&mut self, node: Node) -> Term {
        let values: Vec<_> = parts(node).map(|part| self.node(part)).collect();
        let literal = |value: &TermId| match self.b.facts.terms[*value] {
            Term::Literal(literal) => Some(literal),
            _ => None,
        };
        let has = |signs: &[&str]| {
            let mut cursor = node.walk();
            let found = node.children(&mut cursor).any(|sign| !sign.is_named() && signs.contains(&sign.kind()));
            found
        };
        let first = values.first().and_then(literal);
        match (node.kind(), first) {
            // `is` and `in` give a truth value, whatever stands there.
            ("comparison_operator", _) if !has(&["<", "<=", "==", "!=", ">=", ">", "<>"]) => {
                Term::Literal(Literal::Bool)
            }
            // `"text %s" % value`
            ("binary_operator", Some(Literal::String)) if has(&["%"]) => Term::Literal(Literal::String),
            (kind, Some(first)) if values.iter().all(|value| literal(value).is_some()) => {
                Term::Literal(if kind == "comparison_operator" { Literal::Bool } else { first })
            }
            _ => Term::Unknown,
        }
    }

    /// A value inside of another one.
    fn part(&mut self, node: Node) -> TermId {
        let value = self.node(node);
        self.b.kept(value)
    }

    fn attribute(&mut self, node: Node) -> TermId {
        let object = node.child_by_field_name("object");
        let Some((object, name)) = object.zip(node.child_by_field_name("attribute")) else { return Builder::unknown() };
        let of = self.before_dot(object, name);
        let usage = if self.strings == Strings::Types { Usage::Type } else { Usage::Read };
        let term = self.b.name_term(name, Place::Member(of), usage);
        self.own_class(name).unwrap_or_else(|| self.of_anything(name, term))
    }

    /// The class around the code, if a written type stands for it: `Self`, or `T` where the method has `self: T`.
    fn own_class(&mut self, name: Node) -> Option<TermId> {
        let name = Some(self.b.text(name)).filter(|_| self.strings == Strings::Types)?;
        let class = self.class.filter(|_| name == "Self" || self.own_variable == Some(name))?;
        Some(self.b.term(Term::This { class, instance: true }))
    }

    /// `list` as a written type is one of anything: `list[Any]`.
    fn of_anything(&mut self, name: Node, term: TermId) -> TermId {
        let name = self.b.text(name);
        if self.strings != Strings::Types || !TYPE_FORMS.contains(&name) && !HOLDING.contains(&name) {
            return term;
        }
        let args = self.b.list(&[Builder::unknown()]);
        self.b.term(Term::Applied { base: term, args })
    }

    /// Reads what stands before the dot of a name.
    pub(super) fn before_dot(&mut self, object: Node, name: Node) -> TermId {
        let of = self.node(object);
        self.reflects(name.parent().unwrap_or(name), name, Some(of));
        if behind_class(self.b.text(name)).is_some() {
            // Whose member it is says the name, and nobody here looks a class up by its text.
            return Builder::unknown();
        }
        match self.class.filter(|_| is_private(self.b.text(name))) {
            // Python puts the name of the class around the code into the name.
            Some(class) => self.b.term(Term::This { class, instance: true }),
            None if self.narrowed.contains(&self.b.text(object)) => Builder::unknown(),
            None => of,
        }
    }

    /// `a.b.c` where the syntax has it as one name.
    pub(super) fn dotted(&mut self, node: Node) -> TermId {
        let mut of = None;
        for part in parts(node) {
            let place = of.map_or(Place::Bare, Place::Member);
            of = Some(self.b.name_term(part, place, Usage::Read));
        }
        of.unwrap_or(Builder::unknown())
    }

    fn member_type(&mut self, node: Node) -> TermId {
        let mut of = Builder::unknown();
        for (index, part) in parts(node).enumerate() {
            of = if index > 0 && part.kind() == "identifier" {
                self.b.name_term(part, Place::Member(of), Usage::Type)
            } else {
                self.node(part)
            };
        }
        of
    }

    fn union(&mut self, node: Node) -> Term {
        let each: Vec<_> = parts(node).map(|part| self.node(part)).collect();
        Term::Union(self.b.list(&each))
    }

    /// Reads parts of which those behind the first `certain` ones need not run.
    fn alternatives(&mut self, node: Node, certain: usize) -> Term {
        let mut values = Vec::new();
        for (index, part) in parts(node).enumerate() {
            let branch = (self.has_walrus && index >= certain).then(|| self.b.flow.branch());
            values.push(self.node(part));
            if let Some(mut branch) = branch {
                self.b.flow.end_way(&mut branch);
                self.b.flow.join(branch, false);
            }
        }
        // The test of `one if test else other` is no value of it.
        if let [first, _, last] | [first, last] = values[..] {
            Term::OneOf(self.b.list(&[first, last]))
        } else {
            Term::Unknown
        }
    }

    /// `one if test else other`
    fn conditional(&mut self, node: Node) -> TermId {
        let all: Vec<_> = parts(node).collect();
        let value = self.alternatives(node, 0);
        // The test always runs, although the text has it in the middle.
        if let Some(name) = all.get(1).filter(|test| self.has_walrus && test.kind() == "named_expression") {
            if let Some(target) = name.child_by_field_name("name") {
                let name = self.b.spelled(target).1;
                let known = self.home(name).and_then(|home| {
                    let spot = (home.scope, self.b.facts.name(name));
                    Some((home.scope, *self.variables.get(&spot)?))
                });
                known.into_iter().for_each(|(scope, variable)| self.b.bind_in(scope, variable));
            }
        }
        self.b.term(value)
    }

    /// `name := value`
    fn walrus(&mut self, node: Node) -> TermId {
        let Some(name) = node.child_by_field_name("name") else { return Builder::unknown() };
        let source = self.b.term(Term::Unknown);
        let (_, held) = self.held(|python| python.target(name, source));
        let right = node.child_by_field_name("value");
        let value = right.map_or(Builder::unknown(), |right| {
            let value = self.node(right);
            self.b.kept(value)
        });
        self.b.facts.terms[source] = self.b.facts.terms[value];
        self.b.release(held);
        value
    }

    /// The values that it goes through, except those of its first loop, are worked out in a scope of its own.
    fn comprehension(&mut self, node: Node) -> TermId {
        let outer = self.b.scope();
        let own = self.b.enter(ScopeKind::Block, self.b.span(node));
        let element = self.field(node, "body").unwrap_or(Builder::unknown());
        let mut is_first = true;
        for clause in parts(node).skip(1) {
            let (left, right) = (clause.child_by_field_name("left"), clause.child_by_field_name("right"));
            let Some((left, right)) = left.zip(right).filter(|_| clause.kind() == "for_in_clause") else {
                self.node(clause);
                continue;
            };
            let source = self.b.term(Term::Unknown);
            self.comprehended(left, own, source);
            if std::mem::take(&mut is_first) {
                self.b.scope = outer;
            }
            let of = self.node(right);
            self.each(parts_of(clause, "right").into_iter().skip(1));
            self.b.scope = own;
            self.b.facts.terms[source] = Term::Element { of, part: Part::Each };
        }
        self.b.leave();
        element
    }

    /// Declares the names of a loop in the scope of the comprehension itself.
    fn comprehended(&mut self, node: Node, own: ScopeId, source: TermId) {
        if node.kind() == "identifier" {
            let spot = (own, self.name_at(node));
            if let Some(&known) = self.variables.get(&spot) {
                self.write_known(node, known);
                return self.b.bind_in(own, known);
            }
            let decl = self.b.declare(node, DeclKind::Variable, Flags::default());
            self.variables.insert(spot, decl);
            return self.typing(decl, Typing::Value(source));
        }
        if !node.kind().contains("pattern") && !matches!(node.kind(), "tuple" | "list" | "list_splat") {
            self.target(node, source);
            return;
        }
        for (index, part) in (0..).zip(parts(node)) {
            let item = self.b.term(Term::Element { of: source, part: Part::Nth(index) });
            self.comprehended(part, own, item);
        }
    }

    fn subscript(&mut self, node: Node) -> TermId {
        let Some(value) = node.child_by_field_name("value") else { return Builder::unknown() };
        if self.strings == Strings::Types {
            let base = self.node(value);
            let args = parts_of(node, "subscript");
            return self.type_arguments(value, base, args);
        }
        let of = self.node(value);
        let args = parts_of(node, "subscript");
        if value.kind() != "call" && TYPE_FORMS.contains(&last_name(self.b, value)) {
            // `Handler = Callable[["Request"], None]` is a written type as well.
            return self.within(Strings::Types, |python| python.type_arguments(value, of, args));
        }
        let is_slice = args.first().is_some_and(|arg| arg.kind() == "slice");
        self.each(args);
        if is_slice {
            return Builder::unknown();
        }
        self.b.term(Term::Element { of, part: Part::Value })
    }

    fn generic(&mut self, node: Node) -> TermId {
        let mut inside = parts(node);
        let Some(name) = inside.next() else { return Builder::unknown() };
        let base = self.node(name);
        let args = inside.flat_map(parts).collect();
        self.type_arguments(name, base, args)
    }

    /// What `Literal` gets are values, and what `Annotated` gets behind the first are.
    fn type_arguments(&mut self, name: Node, base: TermId, args: Vec<Node>) -> TermId {
        let (own, form) = (self.strings, last_name(self.b, name));
        let context = |index: usize| match form {
            "Literal" => Strings::Words,
            "Annotated" if index > 0 => Strings::Words,
            _ => own,
        };
        // `tuple[Row, ...]`
        let source = self.b.source;
        let args = args.into_iter().filter(|arg| source[arg.byte_range()] != *"...");
        let read = |(index, arg): (usize, Node)| self.within(context(index), |python| python.node(arg));
        let args: Vec<_> = args.enumerate().map(read).collect();
        let base = if let Term::Applied { base, .. } = self.b.facts.terms[base] { base } else { base };
        let args = self.b.list(&args);
        self.b.term(Term::Applied { base, args })
    }

    fn call(&mut self, node: Node) -> TermId {
        let Some((function, list)) = node.child_by_field_name("function").zip(node.child_by_field_name("arguments"))
        else {
            return Builder::unknown();
        };
        self.within(Strings::Values, |python| {
            let callee = python.node(function);
            if python.is_list_method(function) {
                return python.extend_list(function, list);
            }
            // The labels need the call before it is read to its end.
            let call = python.b.term(Term::Unknown);
            let form = last_name(python.b, function);
            // `f(x for x in y)`
            let is_one = list.kind() != "argument_list";
            let given: Vec<_> = if is_one { vec![list] } else { parts(list).collect() };
            let mut copied = python.copied(function, callee);
            let mut args = Vec::with_capacity(given.len());
            for (at, arg) in given.iter().enumerate() {
                // The labels name what the copied value has, or a parameter.
                let label = copied.flatten().map_or(Place::Argument(call), Place::Member);
                let (term, tag) = python.argument(*arg, label, (form, at));
                copied = copied.map(|of| of.or(Some(term)));
                args.push((term, tag));
            }
            let is_spread = args.iter().any(|(_, tag)| tag.marks.has(Marks::MANY));
            python.b.set_usage(callee, Usage::Call(count(args.len()).filter(|_| !is_spread)));
            let args = python.b.tagged(&args);
            let above = python.above(function, &given);
            python.b.facts.terms[call] = above.unwrap_or(Term::Call { callee, args });
            let first = python.b.facts.list(args).first().copied();
            // Outside of a class, `locals()` has no attributes.
            if matches!(form, "locals" | "vars") && (first.is_some() || python.class.is_some()) {
                python.sets(first, None);
            } else if SETTERS.contains(&form) {
                // `setattr(box, name, value)`, `box.__setattr__(name, value)` or `object.__setattr__(box, name, value)`
                let behind = if form.contains("set") { 2 } else { 1 };
                let place = if let Term::Name(id) = python.b.facts.terms[callee] {
                    python.b.facts.uses[id].place
                } else {
                    Place::Bare
                };
                let own = if let Place::Member(of) = place { Some(of) } else { None };
                let object = own.filter(|_| given.len() <= behind).or(first);
                python.sets(object, given.len().checked_sub(behind).map(|at| given[at]));
            }
            if let ("isinstance" | "issubclass", Some(asked)) = (form, given.first()) {
                python.narrowed.push(python.b.text(*asked));
            }
            call
        })
    }

    /// Takes note of an attribute that code sets by a string, or by a name that it works out, for an object or for one
    /// that nobody knows.
    pub(super) fn sets(&mut self, object: Option<TermId>, name: Option<Node>) {
        if let Some(name) = name.and_then(quoted) {
            let name = self.b.name(&self.b.source[name]);
            return self.given.push((name, Builder::unknown()));
        }
        let facts = &self.b.facts;
        let is_copying = |decl: DeclId| COPY_HOOKS.split(' ').any(|name| name == facts.text(facts.decls[decl].name));
        // What a copy holds is up to whoever makes one.
        if facts.scopes_from(self.b.scope()).filter_map(|(_, scope)| scope.decl).any(is_copying) {
            return;
        }
        let term = object.map_or(Term::Unknown, |object| self.outward(object, 0));
        // `super()` stands for the same value.
        let own = self.receiver.filter(|_| object.is_none() || matches!(term, Term::This { .. }));
        if let Some(Receiver { class, .. }) = own {
            self.opens(Term::This { class, instance: true });
        }
        if own.is_none() || object.is_none() {
            self.opens(term);
        }
    }

    /// Takes note that some code can give the values of a type any attribute.
    pub(super) fn opens(&mut self, of: Term) {
        let (path, term) = (self.b.unnamed_path(), self.b.term(of));
        self.b.base(path, BaseKind::Opens, term, None);
    }

    /// `box.__dict__`, or `setattr` where nobody calls it: whoever gets one of them can set any attribute.
    fn reflects(&mut self, node: Node, name: Node, of: Option<TermId>) {
        let up = |field: &str| node.parent().and_then(|up| up.child_by_field_name(field));
        let is_read =
            || up("attribute").is_some_and(|name| matches!(self.b.text(name), "get" | "items" | "keys" | "values"));
        let is_setter = || SETTERS.contains(&self.b.text(name)) && up("function") != Some(node);
        if self.b.text(name) == "__dict__" && !is_read() || is_setter() {
            self.sets(of, None);
        }
    }

    /// The value that a call copies with other fields: `row._replace(size=1)`, or the first argument of `replace(row, size=1)`,
    /// which nobody has read yet. Nothing for any other call.
    fn copied(&self, function: Node, callee: TermId) -> Option<Option<TermId>> {
        match (last_name(self.b, function), self.b.facts.terms[callee]) {
            ("_replace", Term::Name(id)) => match self.b.facts.uses[id].place {
                Place::Member(of) => Some(Some(of)),
                _ => None,
            },
            _ => self.known_as(function).filter(|name| COPYING.contains(name)).map(|_| None),
        }
    }

    /// `super()` and `super(Class, self)` in a method: a value that only has what the class gets from others. What
    /// `object.__new__(cls)` gives is a value of the class itself.
    fn above(&mut self, function: Node, given: &[Node]) -> Option<Term> {
        if let (Some(receiver), "__new__") =
            (self.receiver.filter(|receiver| receiver.is_class), last_name(self.b, function))
        {
            let is_own = given.first().is_some_and(|first| self.b.known(self.b.text(*first)) == Some(receiver.name));
            return is_own.then_some(Term::This { class: receiver.class, instance: true });
        }
        let class = self.receiver.filter(|_| self.b.text(function) == "super" && !self.has_other_super())?.class;
        let name = self.classes.get(&class)?.name;
        let is_own = given.is_empty() || matches!(given, [first, _] if self.b.text(*first) == name);
        is_own.then(|| self.super_of(class))
    }

    /// Whether the text gives `super` a meaning of its own.
    fn has_other_super(&self) -> bool {
        let Some(id) = self.b.known("super") else { return false };
        let name = self.b.facts.name(id);
        // A method does not see the names of its class.
        let around = self.b.facts.scopes_from(self.b.scope()).filter(|(_, scope)| scope.kind != ScopeKind::Type);
        around.map(|(scope, _)| scope).any(|scope| self.variables.contains_key(&(scope, name)))
            || self.b.has_declared(path_of(ROOT_PATH, name))
            || self.b.facts.imports.iter().any(|(_, import)| import.local == Some(id))
    }

    /// A value that only has what a class gets from others.
    pub(super) fn super_of(&mut self, class: TypePath) -> Term {
        let above = self.supers.get(&class).copied().unwrap_or_else(|| {
            let path = self.b.unnamed_path();
            let bases = self.classes.get(&class).map_or(Vec::new(), |class| class.bases.clone());
            bases.into_iter().for_each(|base| self.b.base(path, BaseKind::Extends, base, None));
            self.supers.insert(class, path);
            path
        });
        Term::This { class: above, instance: true }
    }

    /// Reads an argument of a call. Two functions of `typing` take types also between quotes.
    fn argument(&mut self, node: Node, label: Place, (form, at): (&str, usize)) -> (TermId, Tag) {
        let is_type = |label: &str| match form {
            "cast" => at == 0,
            "TypeVar" => at > 0 && matches!(label, "" | "bound"),
            _ => false,
        };
        let context = |label| if is_type(label) { Strings::Types } else { Strings::Values };
        match node.kind() {
            "keyword_argument" => {
                let Some((name, value)) = node.child_by_field_name("name").zip(node.child_by_field_name("value"))
                else {
                    return (Builder::unknown(), Tag::default());
                };
                let id = self.b.add_use(name, label, Usage::Read);
                let Use { name: label, span, .. } = self.b.facts.uses[id];
                if matches!(form, "dict" | "update") {
                    // It is a key, which code can have as a string: `vars(box).update(size=1)`.
                    self.b.facts.quotes.push((label, span));
                }
                let label = Some(label);
                let context = context(self.b.text(name));
                (self.within(context, |python| python.node(value)), Tag { label, ..Tag::default() })
            }
            "list_splat" | "dictionary_splat" => (self.node(node), Tag { marks: Marks::MANY, ..Tag::default() }),
            _ => (self.within(context(""), |python| python.node(node)), Tag::default()),
        }
    }
}
