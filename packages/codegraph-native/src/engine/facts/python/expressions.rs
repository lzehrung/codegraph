//! Python expressions and the terms they reduce to.

use super::*;

/// Forms with a value of which nobody asks for more than its parts.
const PLAIN: [(&str, Literal); 9] = [
    ("comparison_operator", Literal::Bool),
    ("ellipsis", Literal::Other),
    ("false", Literal::Bool),
    ("float", Literal::Number),
    ("integer", Literal::Number),
    ("none", Literal::Nothing),
    ("not_operator", Literal::Bool),
    ("true", Literal::Bool),
    ("unary_operator", Literal::Number),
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

impl Python<'_, '_> {
    pub(super) fn expression(&mut self, node: Node) -> TermId {
        let term = match node.kind() {
            "identifier" => {
                let usage = if self.strings == Strings::Types { Usage::Type } else { Usage::Read };
                return self.b.name_term(node, Place::Bare, usage);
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
                Term::Sequence(self.comprehension(node))
            }
            "dictionary_comprehension" => {
                self.comprehension(node);
                Term::Map(Builder::unknown(), Builder::unknown())
            }
            "list" | "set" | "tuple" | "expression_list" => {
                self.children(node);
                Term::Sequence(Builder::unknown())
            }
            "dictionary" => {
                self.children(node);
                Term::Map(Builder::unknown(), Builder::unknown())
            }
            "binary_operator" if self.strings == Strings::Types => self.union(node),
            "binary_operator" => self.either(node),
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

    fn attribute(&mut self, node: Node) -> TermId {
        let of = self.field(node, "object").unwrap_or(Builder::unknown());
        let Some(name) = node.child_by_field_name("attribute") else { return Builder::unknown() };
        self.b.name_term(name, Place::Member(of), Usage::Read)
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

    fn either(&mut self, node: Node) -> Term {
        let [left, right] = ["left", "right"].map(|side| self.field(node, side).unwrap_or(Builder::unknown()));
        Term::Either(left, right)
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
        match values[..] {
            [first, second] => Term::Either(first, second),
            _ => Term::Unknown,
        }
    }

    /// `one if test else other`
    fn conditional(&mut self, node: Node) -> TermId {
        let all: Vec<_> = parts(node).collect();
        self.alternatives(node, 0);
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
        Builder::unknown()
    }

    /// `name := value`
    fn walrus(&mut self, node: Node) -> TermId {
        let Some(name) = node.child_by_field_name("name") else { return Builder::unknown() };
        let source = self.b.term(Term::Unknown);
        let (_, held) = self.held(|python| python.target(name, source));
        let value = self.field(node, "value").unwrap_or(Builder::unknown());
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
            self.b.facts.terms[source] = Term::Element { of, part: Part::Value };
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
            self.node(node);
            return;
        }
        let count = parts(node).count() as u32;
        for (index, part) in (0..).zip(parts(node)) {
            let item = self.b.term(Term::Item { of: source, index, count });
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
        if TYPE_FORMS.contains(&last_name(self.b, value)) {
            // `Handler = Callable[["Request"], None]` is a written type as well.
            return self.within(Strings::Types, |python| python.type_arguments(value, of, args));
        }
        self.each(args);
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
        let read = |(index, arg): (usize, Node)| self.within(context(index), |python| python.node(arg));
        let args: Vec<_> = args.into_iter().enumerate().map(read).collect();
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
            let args: Vec<_> = (0..).zip(&given).map(|(at, arg)| python.argument(*arg, call, (form, at))).collect();
            let is_spread = args.iter().any(|(_, tag)| tag.marks.has(Marks::MANY));
            python.b.set_usage(callee, Usage::Call(count(args.len()).filter(|_| !is_spread)));
            let args = python.b.tagged(&args);
            python.b.facts.terms[call] = Term::Call { callee, args };
            call
        })
    }

    /// Reads an argument of a call. Two functions of `typing` take types also between quotes.
    fn argument(&mut self, node: Node, call: TermId, (form, at): (&str, usize)) -> (TermId, Tag) {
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
                let id = self.b.add_use(name, Place::Argument(call), Usage::Read);
                let label = Some(self.b.facts.uses[id].name);
                let context = context(self.b.text(name));
                (self.within(context, |python| python.node(value)), Tag { label, ..Tag::default() })
            }
            "list_splat" | "dictionary_splat" => (self.node(node), Tag { marks: Marks::MANY, ..Tag::default() }),
            _ => (self.within(context(""), |python| python.node(node)), Tag::default()),
        }
    }
}
