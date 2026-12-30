//! Expressions and the terms they reduce to.

use super::types::generic;
use super::*;

/// Arguments whose type, or that of something in them, follows from what the method asks for.
const ASKING: [&str; 9] = [
    "anonymous_method_expression",
    "conditional_expression",
    "declaration_expression",
    "default_expression",
    "element_binding_expression",
    "implicit_object_creation_expression",
    "initializer_expression",
    "lambda_expression",
    "switch_expression",
];

impl CSharp<'_, '_> {
    /// `wanted` is the type that the place of the expression asks for, or a value of it.
    pub(super) fn expression(&mut self, node: Node, wanted: TermId) -> TermId {
        if let Some((_, call)) = self.split.filter(|(at, _)| *at == node.start_byte() && is_brackets(node)) {
            return call;
        }
        match node.kind() {
            "identifier" => {
                let place = self.place();
                let name = self.b.name_term(node, place, Usage::Read);
                if self.tested == Some(node.start_byte()) {
                    self.b.term(Term::TypeOf(name));
                }
                name
            }
            // No dot follows, so it is a method.
            "generic_name" if self.tested == Some(node.start_byte()) => self.ty(node),
            "generic_name" => {
                let place = self.place();
                self.method_name(node, place, Usage::Read)
            }
            "member_access_expression"
            | "conditional_access_expression"
            | "invocation_expression"
            | "element_access_expression" => {
                let before = self.before.len();
                let mut term = self.access(node);
                // `box?.Size` can be nothing, also if a size cannot.
                if is_chained(node) {
                    term = self.b.term(Term::Pointer(term));
                }
                self.behind_all(before, term)
            }
            "object_creation_expression" => self.creation(node),
            "implicit_object_creation_expression" => {
                let call = self.b.term(Term::Unknown);
                let list = parts(node).find(|part| part.kind() == "argument_list");
                let args = self.arguments(list, call, wanted);
                self.b.facts.terms[call] = Term::Construct(wanted, args);
                for part in parts(node).filter(|part| part.kind() == "initializer_expression") {
                    self.initializer(part, wanted);
                }
                call
            }
            "anonymous_object_creation_expression" => self.anonymous(node),
            "array_creation_expression" | "stackalloc_expression" => {
                let of = node.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
                for part in parts(node).skip(1) {
                    self.wanting(of, part);
                }
                self.b.term(Term::Cast(of))
            }
            "implicit_array_creation_expression" | "implicit_stackalloc_expression" => {
                let list = parts(node).find(|part| part.kind() == "initializer_expression");
                let each: Vec<_> = list.into_iter().flat_map(parts).map(|value| self.node(value)).collect();
                let each = self.one_of(&each);
                self.b.term(Term::Sequence(each))
            }
            // `{ Size = 1 }`, where the grammar put the type somewhere else.
            "initializer_expression" if parts(node).any(|part| part.kind() == "assignment_expression") => {
                self.initializer(node, Builder::unknown());
                Builder::unknown()
            }
            // `{ one, two }` behind the type of an array
            "initializer_expression" => {
                let each = self.part_of_all(wanted, Part::Value);
                parts(node).for_each(|part| {
                    self.wanting(each, part);
                });
                self.b.term(Term::Cast(wanted))
            }
            // `[one, two]`, which the grammar reads like the arguments of a call
            "element_binding_expression" => {
                let each = self.part_of_all(wanted, Part::Value);
                for joined in grouped(Some(node)) {
                    match joined[..] {
                        [one] => self.argument(one, Builder::unknown(), each),
                        _ => self.joined(&joined, Builder::unknown()),
                    };
                }
                self.b.term(Term::Cast(wanted))
            }
            "with_expression" => {
                let (of, sets) = self.subject(node, "with_initializer");
                for set in sets {
                    let mut inside = parts(set);
                    let key = inside.next().map_or(Builder::unknown(), |key| self.key(key, of, Usage::Write));
                    for value in inside {
                        self.wanting(key, value);
                    }
                }
                of
            }
            // `(one < two, three >= four)`
            "assignment_expression" if first_part(node).is_some_and(|left| left.kind() == "generic_name") => {
                self.factor(node)
            }
            "assignment_expression" => {
                let left = node.child_by_field_name("left");
                // `(size, name) = box` names no part of anything.
                let apart = left.filter(|left| left.kind() == "tuple_expression").map(|_| self.value_of("object"));
                let left = left.map_or(Builder::unknown(), |left| match apart {
                    Some(apart) => self.wanting(apart, left),
                    None => self.node(left),
                });
                self.b.set_usage(left, Usage::Write);
                let right = node.child_by_field_name("right").map(|right| self.wanting(apart.unwrap_or(left), right));
                right.map_or(left, |right| self.b.term(Term::Either(left, right)))
            }
            "tuple_expression" => self.tuple(node, wanted),
            "declaration_expression" => {
                let mut ty = node.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
                if ty == Builder::unknown() {
                    ty = wanted;
                }
                node.child_by_field_name("name").map(|name| self.designated(name, Typing::Written(ty)));
                self.b.term(Term::Cast(ty))
            }
            "throw_expression" => {
                self.children(node);
                self.b.term(Term::Literal(Literal::Nothing))
            }
            "lambda_expression" | "anonymous_method_expression" => self.lambda(node, wanted),
            "query_expression" => {
                let mut term = Builder::unknown();
                self.in_block(node, |csharp| term = csharp.query(node));
                term
            }
            "switch_expression" => self.switch(node, wanted),
            "conditional_expression" => {
                self.field(node, "condition");
                let arms = ["consequence", "alternative"].map(|field| node.child_by_field_name(field));
                // `isNew ? new() : box` makes what the other arm is, whatever the place asks for.
                let is_made = |arm: Node| arm.kind() == "implicit_object_creation_expression";
                let says_nothing = ["default_expression", "null_literal", "throw_expression"];
                let is_told = |other: Option<Node>| {
                    other.is_some_and(|other| !is_made(other) && !says_nothing.contains(&other.kind()))
                };
                let second = self.b.term(Term::Unknown);
                let asked = if arms[0].is_some_and(is_made) && is_told(arms[1]) { second } else { wanted };
                let first = arms[0].map_or(Builder::unknown(), |arm| self.wanting(asked, arm));
                let asked = if arms[1].is_some_and(is_made) && is_told(arms[0]) { first } else { wanted };
                let other = arms[1].map_or(Builder::unknown(), |arm| self.wanting(asked, arm));
                self.b.facts.terms[second] = self.b.facts.terms[other];
                self.one_of(&[first, other])
            }
            "is_pattern_expression" => {
                let input = self.field(node, "expression").unwrap_or(Builder::unknown());
                self.with_input(input, |csharp| csharp.field(node, "pattern"));
                self.value_of("bool")
            }
            "is_expression" | "as_expression" => {
                self.field(node, "left");
                let ty = node.child_by_field_name("right").map_or(Builder::unknown(), |ty| self.ty(ty));
                if node.kind() == "as_expression" {
                    self.b.term(Term::Cast(ty))
                } else {
                    self.value_of("bool")
                }
            }
            "cast_expression" => {
                if let Some((left, operator, right)) = self.split_cast(node) {
                    let (left, right) = (self.factor(left), self.node(right));
                    return self.combined(operator, left, right);
                }
                let (ty, value) = (node.child_by_field_name("type"), node.child_by_field_name("value"));
                // `new Map<Box, Lid>(all) { .. }`, of which only the end stands here.
                if let Some(rest) = value.filter(|value| self.b.text(*value).starts_with(['{', '['])) {
                    ty.map(|given| self.factor(given));
                    self.node(rest);
                    return Builder::unknown();
                }
                let ty = ty.map_or(Builder::unknown(), |ty| self.ty(ty));
                self.field(node, "value");
                self.b.term(Term::Cast(ty))
            }
            "typeof_expression" | "sizeof_expression" | "default_expression" => {
                let ty = node.child_by_field_name("type").map(|ty| self.ty(ty));
                match node.kind() {
                    "typeof_expression" => {
                        // Whoever gets the value knows the type.
                        ty.map(|ty| self.holding("Type", &[ty]));
                        self.value_of("Type")
                    }
                    "sizeof_expression" => self.value_of("int"),
                    _ => self.b.term(Term::Cast(ty.unwrap_or(wanted))),
                }
            }
            "await_expression" => {
                let of = self.content(node);
                self.b.term(Term::Element { of, part: Part::Value })
            }
            "parenthesized_expression" | "checked_expression" | "ref_expression" => {
                first_part(node).map_or(Builder::unknown(), |of| self.wanting(wanted, of))
            }
            "binary_expression" => self.binary(node, wanted),
            "range_expression" => {
                self.children(node);
                self.value_of("Range")
            }
            "prefix_unary_expression" | "postfix_unary_expression" => {
                let of = first_part(node).map_or(Builder::unknown(), |of| self.wanting(wanted, of));
                if has_word(node, "++") || has_word(node, "--") {
                    self.b.set_usage(of, Usage::Write);
                }
                let is_literal = self.words.values().any(|word| *word == of);
                match node.kind() {
                    // `box!`, `size++`
                    "postfix_unary_expression" => of,
                    _ if has_word(node, "!") => self.value_of("bool"),
                    _ if has_word(node, "*") => self.b.term(Term::Dereference(of)),
                    _ if is_literal => of,
                    _ => Builder::unknown(),
                }
            }
            "attribute" => self.attribute(node),
            "argument" => self.argument(node, Builder::unknown(), Builder::unknown()).0,
            "interpolated_string_expression" | "string_literal" | "verbatim_string_literal" | "raw_string_literal" => {
                self.children(node);
                self.value_of("string")
            }
            "integer_literal" | "real_literal" => {
                let word = type_of_number(self.b.text(node), node.kind() == "real_literal");
                self.value_of(word)
            }
            "character_literal" => self.value_of("char"),
            "boolean_literal" => self.value_of("bool"),
            "null_literal" => self.b.term(Term::Literal(Literal::Nothing)),
            "predefined_type" => self.predefined(node),
            "this" => self.this(),
            "base" => self.base,
            // Nobody described the form, so nobody knows what the names in it are.
            _ => Builder::unknown(),
        }
    }

    /// What stands in front of the parts of a kind, and these parts. The grammar has no node for `this`.
    fn subject<'t>(&mut self, node: Node<'t>, kind: &str) -> (TermId, Vec<Node<'t>>) {
        let (of, each): (Vec<_>, Vec<_>) = parts(node).partition(|part| part.kind() != kind);
        let whole = self.value_of("object");
        let of = if of.is_empty() { self.this() } else { self.wanting(whole, of[0]) };
        (of, each)
    }

    pub(super) fn this(&mut self) -> TermId {
        self.owner.map_or(Builder::unknown(), |class| self.b.term(Term::This { class, instance: true }))
    }

    fn one_of(&mut self, each: &[TermId]) -> TermId {
        if each.contains(&Builder::unknown()) {
            return Builder::unknown();
        }
        let list = self.b.list(each);
        self.b.term(Term::OneOf(list))
    }

    /// Reads the name of a method, or of anything else that has no type arguments.
    fn method_name(&mut self, node: Node, place: Place, usage: Usage) -> TermId {
        let Some((name, list)) = generic(node) else { return self.b.name_term(node, place, usage) };
        let base = self.b.name_term(name, place, usage);
        self.applied(Some(list), base)
    }

    /// Reads what stands before a dot, where only a type can have type arguments.
    fn before_dot(&mut self, node: Node) -> TermId {
        self.tested = None;
        let node = unsigned(node);
        match node.kind() {
            "generic_name" => self.path(node, Usage::Type),
            // `global::Shapes.Box`
            "alias_qualified_name" => self.path(node, Usage::Qualifier),
            "member_access_expression" => self.behind_dot(node, Usage::Read, true),
            "conditional_access_expression" | "invocation_expression" | "element_access_expression" => {
                self.b.arrive(node);
                self.access(node)
            }
            _ => self.node(node),
        }
    }

    /// Reads a value that another dot can follow. Behind `box?.Lid.Size`, whatever a question mark leaves out leaves out all.
    fn access(&mut self, node: Node) -> TermId {
        match node.kind() {
            "member_access_expression" => self.behind_dot(node, Usage::Read, false),
            "conditional_access_expression" => self.behind_question(node, Usage::Read),
            "invocation_expression" => self.call(node),
            _ => {
                let of = node.child_by_field_name("expression").map_or(Builder::unknown(), |of| self.before_dot(of));
                node.child_by_field_name("subscript").map_or(of, |index| self.at_index(of, index))
            }
        }
    }

    /// `boxes[0]`, and `boxes[1..]` for the same with less in it.
    fn at_index(&mut self, of: TermId, index: Node) -> TermId {
        self.node(index);
        let only = first_part(index).filter(|_| parts(index).count() == 1).and_then(first_part);
        let range = self.value_of("Range");
        let is_range = only.is_some_and(|only| match only.kind() {
            "range_expression" => true,
            "identifier" => {
                let name = self.b.spelled(only).1;
                let decl = self.b.meant(self.b.scope(), name).0;
                decl.is_some_and(|decl| match self.b.facts.decls[decl].typing {
                    Typing::Value(value) => value == range,
                    Typing::Written(ty) => matches!(self.b.facts.terms[ty], Term::Name(ty)
                        if self.b.facts.text(self.b.facts.uses[ty].name) == "Range"),
                    Typing::Unknown => false,
                })
            }
            _ => false,
        });
        if is_range {
            of
        } else {
            self.b.term(Term::Element { of, part: Part::Value })
        }
    }

    fn behind_dot(&mut self, node: Node, usage: Usage, is_type: bool) -> TermId {
        let mut of = node.child_by_field_name("expression").map_or(Builder::unknown(), |of| self.before_dot(of));
        if has_word(node, "->") {
            of = self.b.term(Term::Dereference(of));
        }
        let Some(name) = node.child_by_field_name("name") else { return Builder::unknown() };
        if is_type && name.kind() == "generic_name" {
            return self.type_name(name, Place::Member(of), Usage::Type);
        }
        self.method_name(name, Place::Member(of), usage)
    }

    /// `box?.Size` and `boxes?[0]`
    fn behind_question(&mut self, node: Node, usage: Usage) -> TermId {
        let of = node.child_by_field_name("condition").map_or(Builder::unknown(), |of| self.before_question(of));
        let of = self.b.term(Term::Dereference(of));
        let Some(last) = parts(node).last() else { return Builder::unknown() };
        match (last.kind(), first_part(last)) {
            ("member_binding_expression", Some(name)) => self.method_name(name, Place::Member(of), usage),
            _ => self.at_index(of, last),
        }
    }

    /// Reads what stands before a `?.`. The grammar takes too much for it: `one + box?.Size` is `one + (box?.Size)`, and
    /// `await box?.Load()` waits for what the method gives.
    fn before_question(&mut self, node: Node) -> TermId {
        let last = self.behind_operators(node);
        self.before_dot(last)
    }

    /// The last value of a node. Reads everything in front of it, and keeps the operators for [`Self::behind_all`].
    fn behind_operators<'t>(&mut self, node: Node<'t>) -> Node<'t> {
        let (operator, last) = match node.kind() {
            "binary_expression" => (node.child_by_field_name("operator"), node.child_by_field_name("right")),
            "cast_expression" if self.split_cast(node).is_none() => (Some(node), node.child_by_field_name("value")),
            "await_expression" => (Some(node), first_part(node)),
            "prefix_unary_expression" => (node.child(0), first_part(node)),
            _ => return node,
        };
        let left = node.child_by_field_name("left").map(|left| self.node(left));
        let left = left.or_else(|| node.child_by_field_name("type").map(|ty| self.ty(ty)));
        let operator = operator.map_or(String::new(), |operator| operator.kind().to_string());
        self.before.push((operator, left.unwrap_or(Builder::unknown())));
        last.map_or(node, |last| self.behind_operators(last))
    }

    /// What the operators kept since then make of a value.
    fn behind_all(&mut self, since: usize, value: TermId) -> TermId {
        let operators = self.before.split_off(since).into_iter().rev();
        operators.fold(value, |term, (operator, left)| self.combined(&operator, left, term))
    }

    /// The two values and the operator in `(size) - 1`, which the grammar takes for a cast. For C# it never is one if a name
    /// or `sizes[0]` stands between the brackets and such an operator behind them.
    fn split_cast<'t>(&self, node: Node<'t>) -> Option<(Node<'t>, &'static str, Node<'t>)> {
        let is_value = |ty: &Node| matches!(ty.kind(), "array_type" | "identifier" | "qualified_name");
        let left = node.child_by_field_name("type").filter(is_value)?;
        let value = node.child_by_field_name("value")?;
        let operator = ["-", "+", "*", "&"].into_iter().find(|sign| self.b.text(value).starts_with(sign))?;
        Some((left, operator, unsigned(value)))
    }

    /// What an operator makes of two values, or of one behind it.
    fn combined(&mut self, operator: &str, left: TermId, right: TermId) -> TermId {
        let text = self.value_of("string");
        match operator {
            "??" if left != Builder::unknown() => {
                let left = self.b.term(Term::Dereference(left));
                self.one_of(&[left, right])
            }
            "==" | "!=" | "<" | ">" | "<=" | ">=" | "&&" | "||" | "!" => self.value_of("bool"),
            "+" if [left, right].contains(&text) => text,
            "cast_expression" => self.b.term(Term::Cast(left)),
            "await_expression" => self.b.term(Term::Element { of: right, part: Part::Value }),
            // What an operator gives is for the types of both to say, and nobody asks them.
            _ => Builder::unknown(),
        }
    }

    fn call(&mut self, node: Node) -> TermId {
        let list = node.child_by_field_name("arguments");
        let Some(function) = node.child_by_field_name("function") else { return Builder::unknown() };
        if function.kind() == "identifier" && self.b.text(function) == "nameof" {
            self.describe(function);
            for argument in list.into_iter().flat_map(parts) {
                // `nameof(Box<>)`. No method is named with its type arguments.
                match first_part(argument).filter(|only| only.kind() == "generic_name") {
                    Some(ty) => self.ty(ty),
                    None => self.node(argument),
                };
            }
            return self.value_of("string");
        }
        let call = self.b.term(Term::Unknown);
        let callee = self.callee(unsigned(function), Usage::Call(count_of(list)));
        let args = self.arguments(list, call, callee);
        self.b.facts.terms[call] = Term::Call { callee, args };
        call
    }

    fn callee(&mut self, function: Node, usage: Usage) -> TermId {
        let place = self.place();
        match function.kind() {
            "identifier" | "generic_name" => self.method_name(function, place, usage),
            "member_access_expression" => self.behind_dot(function, usage, false),
            "conditional_access_expression" => self.behind_question(function, usage),
            _ => self.node(function),
        }
    }

    /// Reads the arguments of the call that is the term, or of a construction. `of` is what it calls or constructs.
    fn arguments(&mut self, list: Option<Node>, call: TermId, of: TermId) -> List {
        let mut args = Vec::new();
        for (at, joined) in grouped(list).into_iter().enumerate() {
            let [each] = joined[..] else {
                args.push(self.joined(&joined, call));
                continue;
            };
            let value = parts(each).last().filter(|value| of != Builder::unknown() && ASKING.contains(&value.kind()));
            let wanted = value.map(|_| self.b.term(Term::Element { of, part: Part::Nth(at as u32) }));
            args.push(self.argument(each, call, wanted.unwrap_or(Builder::unknown())));
            args.extend((0..hidden(each)).map(|_| (Builder::unknown(), Tag::default())));
        }
        self.b.tagged(&args)
    }

    /// Reads one argument of which the grammar made several.
    fn joined(&mut self, each: &[Node], call: TermId) -> (TermId, Tag) {
        let mut tag = Tag::default();
        for (at, part) in each.iter().enumerate() {
            if let Some(label) = part.child_by_field_name("name") {
                let id = self.b.add_use(label, Place::Argument(call), Usage::Read);
                tag.label = Some(self.b.facts.uses[id].name);
            }
            let Some(value) = parts(*part).last() else { continue };
            let sides = value.child_by_field_name("left").zip(value.child_by_field_name("right"));
            match sides {
                None => {
                    self.ty(value);
                }
                Some((made, first)) if at == 0 => {
                    self.node(made);
                    self.ty(first);
                }
                // The last type argument has some of its own: `Map<Box, Shelf<Lid>>(all)`.
                Some((last, rest)) if compares(value, "<") => {
                    let is_one = rest.child_by_field_name("left").is_some_and(|own| own.kind() == "tuple_expression");
                    if compares(rest, ">>") && is_one {
                        let (known, place) = (self.known_as(last, 1), self.place());
                        self.b.add_use_as(last, known, place, Usage::Type);
                    } else {
                        self.b.add_use(last, Place::Unplaced, Usage::Type);
                    }
                    if let Some(inner) = rest.child_by_field_name("left") {
                        if is_one {
                            self.ty(inner)
                        } else {
                            self.node(inner)
                        };
                    }
                    rest.child_by_field_name("right").into_iter().for_each(|rest| self.behind_unknown(rest));
                }
                Some((last, rest)) => {
                    self.ty(last);
                    self.behind_unknown(rest);
                }
            }
        }
        (Builder::unknown(), tag)
    }

    fn argument(&mut self, node: Node, call: TermId, wanted: TermId) -> (TermId, Tag) {
        if node.kind() != "argument" {
            return (self.node(node), Tag::default());
        }
        let mut tag = Tag::default();
        if has_word(node, "out") || has_word(node, "ref") {
            tag.marks = Marks::PLACE;
        }
        let mut value = node.child(0).filter(|only| only.kind() == "this").map_or(Builder::unknown(), |_| self.this());
        for (field, part) in fields(node) {
            if field == "name" {
                let id = self.b.add_use(part, Place::Argument(call), Usage::Read);
                tag.label = Some(self.b.facts.uses[id].name);
            } else if undeclared(node, false) == Some(part) {
                value = self.factor(part);
            } else {
                value = self.wanting(wanted, part);
            }
        }
        (value, tag)
    }

    /// Reads values that the grammar takes for a type or for the declaration of one.
    fn factor(&mut self, node: Node) -> TermId {
        match (node.kind(), node.child_by_field_name("qualifier"), node.child_by_field_name("name")) {
            ("qualified_name", Some(before), Some(name)) => {
                let of = self.factor(before);
                self.method_name(name, Place::Member(of), Usage::Read)
            }
            ("array_rank_specifier" | "array_type" | "assignment_expression" | "declaration_expression", ..)
            | ("generic_name" | "pointer_type" | "type_argument_list", ..) => {
                for part in parts(node) {
                    self.factor(part);
                }
                Builder::unknown()
            }
            _ => self.node(node),
        }
    }

    /// `this(size)` and `base(size)` in front of the body of a constructor.
    pub(super) fn other_constructor(&mut self, node: Node) {
        let of = if has_word(node, "this") { self.this() } else { self.base };
        parts(node).for_each(|list| self.constructs(list, of));
    }

    /// Reads what the constructor of a type is given where no code writes `new`.
    pub(super) fn constructs(&mut self, list: Node, of: TermId) {
        let call = self.b.term(Term::Unknown);
        let args = self.arguments(Some(list), call, Builder::unknown());
        self.b.facts.terms[call] = Term::Construct(of, args);
    }

    fn creation(&mut self, node: Node) -> TermId {
        let call = self.b.term(Term::Unknown);
        let (list, initializer) = (node.child_by_field_name("arguments"), node.child_by_field_name("initializer"));
        let ty = node.child_by_field_name("type");
        if let Some(ty) = ty.filter(|_| is_unfinished(node)) {
            // The grammar took the rest for something else: `new Map<Box, Lid>(all) { .. }`.
            ty.child_by_field_name("qualifier").map(|before| self.path(before, Usage::Qualifier));
            self.b.add_use(ty.child_by_field_name("name").unwrap_or(ty), Place::Unplaced, Usage::Type);
            return Builder::unknown();
        }
        let usage = Usage::Construct(count_of(list));
        let of = ty.map_or(Builder::unknown(), |ty| match ty.kind() {
            "identifier" | "generic_name" | "qualified_name" | "alias_qualified_name" => self.path(ty, usage),
            _ => self.ty(ty),
        });
        let args = self.arguments(list, call, of);
        self.b.facts.terms[call] = Term::Construct(of, args);
        if let Some(initializer) = initializer {
            self.initializer(initializer, of);
        }
        call
    }

    /// Reads `new Box<Lid>(size) { Width = 1 }`, where the grammar sees two comparisons and a cast.
    fn split_creation(&mut self, node: Node) -> Option<TermId> {
        let [made, given, cast] = split_brackets(node)?;
        let ty = made.child_by_field_name("type").filter(|_| made.kind() == "object_creation_expression")?;
        let (arg, rest) = cast.child_by_field_name("type").zip(cast.child_by_field_name("value"))?;
        if rest.kind() != "initializer_expression" {
            return None;
        }
        let place = match ty.child_by_field_name("qualifier") {
            Some(before) => Place::Member(self.path(before, Usage::Qualifier)),
            None => self.place(),
        };
        let name = ty.child_by_field_name("name").unwrap_or(ty);
        let known = self.known_as(name, 1);
        let id = self.b.add_use_as(name, known, place, Usage::Construct(Some(1)));
        let (base, given) = (self.b.term(Term::Name(id)), self.ty(given));
        let args = self.b.list(&[given]);
        let of = self.b.term(Term::Applied { base, args });
        let arg = self.factor(arg);
        let args = self.b.tagged(&[(arg, Tag::default())]);
        self.initializer(rest, of);
        Some(self.b.term(Term::Construct(of, args)))
    }

    /// `{ Size = 1, Inner = { Size = 2 } }`, where the names are members of the type that is the term. Other parts are
    /// elements of a collection.
    fn initializer(&mut self, node: Node, of: TermId) {
        for part in parts(node) {
            let set = part.child_by_field_name("left").zip(part.child_by_field_name("right"));
            let Some((left, right)) = set.filter(|_| part.kind() == "assignment_expression") else {
                let each = self.part_of_all(of, Part::Each);
                self.wanting(each, part);
                continue;
            };
            let key = if left.kind() == "identifier" {
                self.key(left, of, Usage::Write)
            } else {
                // `["one"] = 1`
                self.node(left);
                self.part_of_all(of, Part::Value)
            };
            if right.kind() == "initializer_expression" {
                self.initializer(right, key);
            } else {
                let value = self.wanting(key, right);
                self.b.term(Term::Either(key, value));
            }
        }
    }

    /// `new { Size = 1, box.Name }` makes a type of its own with these members. The last name of a value is one as well.
    fn anonymous(&mut self, node: Node) -> TermId {
        let inside = self.b.unnamed_path();
        let all = (0..node.child_count() as u32).filter_map(|at| node.child(at)).filter(|each| !each.is_extra());
        let all: Vec<_> = all.skip_while(|each| each.kind() != "{").collect();
        for member in all.split(|each| matches!(each.kind(), "{" | "," | "}")) {
            if let [name, is, value] = member {
                if is.kind() == "=" {
                    let flags = Flags::MEMBER | Flags::UNLISTED;
                    let decl = self.b.declare_in(*name, DeclKind::Variable, flags, self.b.scope(), inside);
                    let value = self.node(*value);
                    self.typing(decl, Typing::Value(value));
                    continue;
                }
            }
            for part in member.iter().filter(|part| part.is_named()) {
                let value = self.node(*part);
                if let Some(name) = last_name(*part).filter(|_| member.len() == 1) {
                    let decl = self.part_of(inside, name, Typing::Value(value));
                    self.b.facts.decls[decl].flags |= Flags::OPTIONAL;
                }
            }
        }
        self.b.term(Term::Inline(inside))
    }

    /// `(width: 1, box.Height)`, where the last name of a value is the name of the part as well.
    fn tuple(&mut self, node: Node, wanted: TermId) -> TermId {
        let is_apart = wanted == self.value_of("object");
        // Whoever asks for a type gives the parts their names. A call can also take them over from here.
        let gives_names = wanted == Builder::unknown() || matches!(self.b.facts.terms[wanted], Term::Element { .. });
        let inside = self.b.unnamed_path();
        let (mut each, mut has_names) = (Vec::new(), false);
        for joined in grouped(Some(node)) {
            let [argument] = joined[..] else {
                each.push(self.joined(&joined, Builder::unknown()).0);
                continue;
            };
            let (mut value, mut named) = (Builder::unknown(), None);
            for (field, part) in fields(argument) {
                if field == "name" {
                    named = Some(self.item_of(inside, part, each.len() + 1));
                } else if undeclared(argument, is_apart) == Some(part) {
                    value = self.factor(part);
                } else if gives_names {
                    value = self.node(part);
                    let last = last_name(part).filter(|name| self.b.text(*name) != "_");
                    named = named.or_else(|| {
                        let decls = self.item_of(inside, last?, each.len() + 1);
                        decls.iter().for_each(|decl| self.b.facts.decls[*decl].flags |= Flags::OPTIONAL);
                        Some(decls)
                    });
                } else {
                    let apart = self.value_of("object");
                    value = if part.kind() == "tuple_expression" { self.wanting(apart, part) } else { self.node(part) };
                    let last = last_name(part).filter(|_| named.is_none());
                    last.map(|name| self.b.add_use(name, Place::Excluded(Exclusion::Description), Usage::Read));
                }
            }
            each.push(value);
            if let Some(decls) = named {
                decls.into_iter().for_each(|decl| self.typing(decl, Typing::Value(value)));
                has_names = true;
            }
        }
        self.tuple_of(has_names.then_some(inside), &each)
    }

    fn switch(&mut self, node: Node, wanted: TermId) -> TermId {
        let (input, arms) = self.subject(node, "switch_expression_arm");
        let mut values = Vec::new();
        for arm in arms {
            self.in_block(arm, |csharp| {
                let inside: Vec<_> = parts(arm).collect();
                let Some((value, before)) = inside.split_last() else { return };
                csharp.with_input(input, |csharp| csharp.all(before.iter().copied()));
                values.push(csharp.wanting(wanted, *value));
            });
        }
        self.one_of(&values)
    }

    /// Reads `(int)kit.Get<Box>(1)` and `await kit.Get<(int Id, Box Of)>(1)`, which the grammar takes for two comparisons. No
    /// program can have such a pair of them. What stands in front of the function belongs to all of it.
    fn split_call(&mut self, node: Node) -> Option<TermId> {
        let before = self.before.len();
        let rest = self.open_call(node)?;
        let term = self.node(rest);
        self.split = None;
        Some(self.behind_all(before, term))
    }

    /// Reads such a call and gives back what starts with its brackets: `(1).Of.Size`. There, [`Self::split`] puts what the
    /// call gives in their place.
    fn open_call<'t>(&mut self, node: Node<'t>) -> Option<Node<'t>> {
        let [left, given, rest] = split_brackets(node)?;
        let is_name = matches!(given.kind(), "generic_name" | "identifier");
        let is_call = is_named_tuple(given) && left.kind() != "object_creation_expression";
        if !is_call && !(is_name && left.kind() == "cast_expression") {
            return None;
        }
        let list = first_brackets(rest)?;
        // `kit.Get<(int Id, Box Of)>(1).Of.Get<(int Id, Lid Of)>(2)`
        let function = self.open_call(left).unwrap_or_else(|| self.behind_operators(left));
        let call = self.b.term(Term::Unknown);
        let base = self.callee(function, Usage::Call(count(parts(list).count())));
        let given = self.ty(given);
        let args = self.b.list(&[given]);
        let callee = self.b.term(Term::Applied { base, args });
        let args = self.arguments(Some(list), call, callee);
        self.b.facts.terms[call] = Term::Call { callee, args };
        self.split = Some((list.start_byte(), call));
        Some(rest)
    }

    /// Reads `(1).Of` behind something that calls or makes what nobody knows here.
    fn behind_unknown(&mut self, rest: Node) {
        if let Some(list) = first_brackets(rest) {
            self.children(list);
            self.split = Some((list.start_byte(), Builder::unknown()));
        }
        self.node(rest);
        self.split = None;
    }

    fn binary(&mut self, node: Node, wanted: TermId) -> TermId {
        if let Some(call) = self.split_call(node).or_else(|| self.split_creation(node)) {
            return call;
        }
        // `Get<List<(int Id, Box Of)>>(1).Of` and `new List<(int Id, Box Of)>(1)[0].Of`
        let sides = node.child_by_field_name("left").zip(node.child_by_field_name("right"));
        if let Some((left, right)) = sides.filter(|_| compares(node, ">") || compares(node, ">>")) {
            let last = left.child_by_field_name("right").filter(|_| compares(left, "<"));
            if is_named_tuple(last.unwrap_or(left)) {
                if last.is_some() {
                    self.node(left)
                } else {
                    self.ty(left)
                };
                self.behind_unknown(right);
                return Builder::unknown();
            }
        }
        let operator = node.child_by_field_name("operator").map_or("", |operator| operator.kind());
        let left = self.field(node, "left").unwrap_or(Builder::unknown());
        let is_choice = operator == "??";
        // `box ?? new()` makes what stands before it, whatever the place asks for.
        let wanted = if is_choice && left != Builder::unknown() { left } else { wanted };
        let right = node.child_by_field_name("right");
        let right = right.map_or(Builder::unknown(), |right| match right {
            right if operator == "<" && is_named_tuple(right) => self.ty(right),
            right => self.wanting(if is_choice { wanted } else { Builder::unknown() }, right),
        });
        // C# compares no truth values, so this is something else: `Make<Shelf<Box>>(all)[0]`.
        let is_split = |node: Node| compares(node, "<") || compares(node, ">");
        if is_split(node) && node.child_by_field_name("left").is_some_and(is_split) {
            return Builder::unknown();
        }
        self.combined(operator, left, right)
    }

    /// `[Shape(1, Name = 2)]`. The type can be called `ShapeAttribute`, which counts first, or `Shape`.
    fn attribute(&mut self, node: Node) -> TermId {
        let Some(written) = node.child_by_field_name("name") else { return Builder::unknown() };
        let list = parts(node).find(|part| part.kind() == "attribute_argument_list");
        let usage = Usage::Construct(count(list.map_or(0, |list| parts(list).count())));
        let last = written.child_by_field_name("name").unwrap_or(written);
        let name = generic(last).map_or(last, |(name, _)| name);
        // `using Mark = Kit.MarkAttribute;` gives the attribute this name and no other.
        let is_alias = written.kind() == "identifier" && self.alias_scope(name).is_some();
        let is_whole = is_alias || self.b.text(name).ends_with("Attribute") || self.b.text(name).starts_with('@');
        let of = if is_whole || written.kind() == "alias_qualified_name" {
            self.path(written, usage)
        } else {
            let of = written.child_by_field_name("qualifier").map(|qualifier| self.path(qualifier, Usage::Qualifier));
            let place = of.map_or(Place::Bare, Place::Member);
            let types = generic(last).map(|(_, list)| list);
            let (_, plain) = self.b.spelled(name);
            let text = self.b.facts.text(plain).to_string();
            let arity = types.map_or(String::new(), |list| format!("`{}", parts(list).count()));
            let known = self.b.name_as(&format!("{text}Attribute{arity}"), &text);
            let id = self.b.add_use_as(name, known, place, usage);
            let short = self.b.name_as(&format!("{text}{arity}"), &text);
            self.b.add_use_as(name, short, place, Usage::Perhaps);
            let base = self.b.term(Term::Name(id));
            self.applied(types, base)
        };
        let call = self.b.term(Term::Unknown);
        let mut args = Vec::new();
        for argument in list.into_iter().flat_map(parts) {
            let inside: Vec<_> = parts(argument).collect();
            match inside[..] {
                [label, value] => {
                    let id = self.b.add_use(label, Place::Argument(call), Usage::Read);
                    let tag = Tag { label: Some(self.b.facts.uses[id].name), ..Tag::default() };
                    args.push((self.node(value), tag));
                }
                [set] if set.kind() == "assignment_expression" => {
                    set.child_by_field_name("left").map(|key| self.key(key, of, Usage::Write));
                    self.field(set, "right");
                }
                _ => {
                    self.children(argument);
                    args.push((Builder::unknown(), Tag::default()));
                }
            }
        }
        let args = self.b.tagged(&args);
        self.b.facts.terms[call] = Term::Construct(of, args);
        call
    }
}

/// The name that a value gives to a part of a tuple or of `new { }` without a name: the last one in `box.Name`.
fn last_name(value: Node) -> Option<Node> {
    let last = match value.kind() {
        "identifier" => Some(value),
        "member_access_expression" => value.child_by_field_name("name"),
        "conditional_access_expression" => {
            parts(value).last().filter(|last| last.kind() == "member_binding_expression").and_then(first_part)
        }
        _ => None,
    };
    last.filter(|name| name.kind() == "identifier")
}

/// Whether a value stands behind a `?.`, so that it can be nothing.
fn is_chained(node: Node) -> bool {
    match node.kind() {
        "conditional_access_expression" => true,
        "member_access_expression" | "element_access_expression" => {
            node.child_by_field_name("expression").is_some_and(is_chained)
        }
        "invocation_expression" => node.child_by_field_name("function").is_some_and(is_chained),
        _ => false,
    }
}

/// The type of a number as it is written: `1L`, `0.5m`.
fn type_of_number(text: &str, is_real: bool) -> &'static str {
    let is_hex = text.starts_with("0x") || text.starts_with("0X");
    match text.to_ascii_lowercase().as_str() {
        text if text.ends_with("ul") || text.ends_with("lu") => "ulong",
        text if text.ends_with('l') => "long",
        text if text.ends_with('u') => "uint",
        text if text.ends_with('m') => "decimal",
        text if text.ends_with('f') && !is_hex => "float",
        text if text.ends_with('d') && !is_hex || is_real => "double",
        _ => "int",
    }
}

/// What the grammar takes for a declaration, although an argument only declares something behind `out`, and a tuple only
/// where it is taken apart: `width * height`, or the two arguments `one < two, three > four`.
fn undeclared(argument: Node, is_apart: bool) -> Option<Node> {
    let value = parts(argument).last().filter(|_| !has_word(argument, "out"))?;
    let is_one = matches!(value.kind(), "assignment_expression" | "declaration_expression");
    let ty = first_part(value).filter(|_| is_one)?;
    (ty.kind() == "pointer_type" || ty.kind() == "generic_name" && !is_apart).then_some(value)
}

/// How many more arguments stand in what the grammar takes for one.
fn hidden(argument: Node) -> usize {
    let types = undeclared(argument, false).and_then(first_part).and_then(generic);
    types.map_or(0, |(_, list)| parts(list).count() - 1)
}

fn count_of(list: Option<Node>) -> Option<u16> {
    count(grouped(list).iter().map(|each| if let [one] = each[..] { 1 + hidden(one) } else { 1 }).sum())
}

/// Whether a node compares or shifts with this operator.
fn compares(node: Node, operator: &str) -> bool {
    node.child_by_field_name("operator").is_some_and(|own| own.kind() == operator)
}

/// The arguments of a list, or the parts of a tuple. The grammar can make several of one: `Make<Box, Lid>(size)` gives the
/// comparisons `Make < Box` and `Lid > (size)`. For C# these are one if a bracket follows and only types stand between.
fn grouped(list: Option<Node>) -> Vec<Vec<Node>> {
    let is_type = |ty: Node| {
        let is_name = matches!(ty.kind(), "generic_name" | "identifier" | "member_access_expression");
        is_name || matches!(ty.kind(), "predefined_type" | "tuple_expression")
    };
    let is_list = |rest: Node| {
        let first = std::iter::successors(Some(rest), |node| node.child(0)).last();
        first.is_some_and(|first| first.kind() == "(")
    };
    let all: Vec<_> = list.into_iter().flat_map(parts).collect();
    let mut found = Vec::new();
    let mut left = &all[..];
    while let Some(first) = left.first().copied().map(parts).and_then(Iterator::last).or(left.first().copied()) {
        let made = first.child_by_field_name("left").filter(|_| compares(first, "<"));
        let is_creation = made.is_some_and(is_unfinished);
        let is_start = is_creation || made.is_some() && first.child_by_field_name("right").is_some_and(is_type);
        let mut behind = left[1..].iter().filter_map(|part| parts(*part).last());
        // The first one that is no type has to end them.
        let end = behind.position(|part| part.kind() == "binary_expression" || !is_creation && !is_type(part));
        let end = end.filter(|end| {
            let last = left.get(end + 1).and_then(|part| parts(*part).last());
            let rest =
                last.and_then(|last| last.child_by_field_name("right").filter(|_| compares(last, ">") || is_creation));
            is_start && rest.is_some_and(|rest| is_creation || is_list(rest))
        });
        let (own, others) = left.split_at(end.map_or(1, |end| end + 2));
        found.push(own.to_vec());
        left = others;
    }
    found
}

/// Whether the rest of a creation stands somewhere else. All others have brackets or braces.
fn is_unfinished(made: Node) -> bool {
    made.kind() == "object_creation_expression" && parts(made).count() == 1
}

/// What stands behind the sign in `* box.Size`, which belongs to all of it and not to `box` alone.
fn unsigned(node: Node) -> Node {
    first_part(node).filter(|_| node.kind() == "prefix_unary_expression").unwrap_or(node)
}

/// Whether a node is the arguments of a call, if the grammar takes them for a value.
fn is_brackets(node: Node) -> bool {
    matches!(node.kind(), "parenthesized_expression" | "tuple_expression")
}

/// Those with which a value starts: `(1)` in `(1).Of.Size`.
fn first_brackets(value: Node) -> Option<Node> {
    std::iter::successors(Some(value), |node| node.child(0)).find(|node| is_brackets(*node))
}

/// Whether something is `(int Id, Box Of)`, which cannot be compared with anything.
fn is_named_tuple(node: Node) -> bool {
    let is_named = |part: Node| first_part(part).is_some_and(|only| only.kind() == "declaration_expression");
    node.kind() == "tuple_expression" && parts(node).any(is_named)
}

/// What stands before, between and behind the brackets of `Make<Box>(size)`, if the grammar took them for two comparisons.
fn split_brackets(node: Node) -> Option<[Node; 3]> {
    let inner = node.child_by_field_name("left").filter(|inner| compares(node, ">") && compares(*inner, "<"))?;
    Some([inner.child_by_field_name("left")?, inner.child_by_field_name("right")?, node.child_by_field_name("right")?])
}
