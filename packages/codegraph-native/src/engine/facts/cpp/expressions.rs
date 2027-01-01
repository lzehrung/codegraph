//! Expressions and the terms they reduce to.

use super::declarators::{Form, Front};
use super::*;

/// The type of a number, if the text says it. `0` is a pointer to nothing as well.
fn type_of_number(text: &str) -> Option<&'static str> {
    let text = text.replace('\'', "").to_lowercase();
    let is_hex = text.starts_with("0x");
    if text.contains(if is_hex { &['.', 'p'][..] } else { &['.', 'e'] }) {
        return Some(match text.chars().last()? {
            'f' => "float",
            'l' => "doublelong",
            _ => "double",
        });
    }
    let digits = text.trim_end_matches(['l', 'u', 'z']);
    let (radix, own) = match digits.get(..2) {
        Some("0x") => (16, &digits[2..]),
        Some("0b") => (2, &digits[2..]),
        _ => (if digits.starts_with('0') { 8 } else { 10 }, digits),
    };
    let value = i32::from_str_radix(own, radix).ok().filter(|value| *value != 0);
    match &text[digits.len()..] {
        "" => value.map(|_| "int"),
        "u" => value.map(|_| "unsigned"),
        "l" => value.map(|_| "long"),
        "ll" => value.map(|_| "longlong"),
        "ul" | "lu" => value.map(|_| "longunsigned"),
        "ull" | "llu" => value.map(|_| "longlongunsigned"),
        _ => None,
    }
}

impl Cpp<'_, '_> {
    pub(super) fn expression(&mut self, node: Node) -> TermId {
        let term = match node.kind() {
            "identifier" | "namespace_identifier" | "type_identifier" if self.is_condition => {
                let is_call = node.next_sibling().is_some_and(|next| matches!(next.kind(), "(" | "argument_list"));
                let usage = if is_call { Usage::Call(None) } else { Usage::Read };
                return self.b.name_term(node, Place::Member(self.macros), usage);
            }
            "identifier" | "namespace_identifier" | "operator_name" | "qualified_identifier" | "template_function" => {
                return self.path(node, None, Usage::Read);
            }
            "dependent_type" | "template_type" | "type_descriptor" | "type_identifier" | "decltype"
            | "macro_type_specifier" | "primitive_type" | "sized_type_specifier" => return self.ty(node),
            "destructor_name" | "field_identifier" | "template_method" => {
                return self.path(node, Some(Builder::unknown()), Usage::Read);
            }
            "this" => match self.this {
                Some(class) => Term::Pointer(class),
                None => return Builder::unknown(),
            },
            "call_expression" => return self.call(node),
            "field_expression" => return self.member(node, Usage::Read),
            "field_initializer" => return self.field_value(node),
            "subscript_expression" => {
                let of = self.field(node, "argument").unwrap_or(Builder::unknown());
                for part in parts(node).skip(1) {
                    self.node(part);
                }
                Term::Element { of, part: Part::Value }
            }
            "pointer_expression" => {
                let of = self.field(node, "argument").unwrap_or(Builder::unknown());
                if has_word(node, "&") { Term::Address(of) } else { Term::Element { of, part: POINTEE } }
            }
            "parameter_pack_expansion" | "parenthesized_expression" => return self.last(node),
            "comma_expression" => return self.last(node),
            "assignment_expression" => {
                let left = self.field(node, "left").unwrap_or(Builder::unknown());
                self.b.set_usage(left, Usage::Write);
                self.field(node, "right");
                return left;
            }
            "update_expression" => return self.last(node),
            "conditional_expression" => {
                self.field(node, "condition");
                let each = ["consequence", "alternative"].map(|part| self.field(node, part).unwrap_or(Builder::unknown()));
                Term::OneOf(self.b.list(&each))
            }
            // In C only numbers and pointers can be added.
            "binary_expression" if self.is_c && (has_word(node, "+") || has_word(node, "-")) => {
                let [left, right] = ["left", "right"].map(|part| self.field(node, part).unwrap_or(Builder::unknown()));
                Term::Either(left, right)
            }
            "cast_expression" => {
                let ty = node.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
                self.field(node, "value");
                Term::Cast(ty)
            }
            "compound_literal_expression" => {
                let ty = node.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
                if let Some(value) = node.child_by_field_name("value") {
                    self.literal(value, ty);
                }
                Term::Cast(ty)
            }
            "new_expression" => return self.construct(node),
            "lambda_expression" => return self.lambda(node),
            "requires_expression" => {
                self.b.enter(ScopeKind::Block, self.b.span(node));
                for (field, part) in fields(node) {
                    if field == "parameters" {
                        self.parameters(part);
                    } else {
                        self.node(part);
                    }
                }
                self.b.leave();
                return self.value_of("bool");
            }
            "offsetof_expression" => {
                let mut of = node.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
                // `offsetof(struct row, inner.size)`: the grammar knows only the last name.
                let names = parts(node).skip(1).flat_map(|part| if part.is_error() { parts(part).collect() } else { vec![part] });
                for name in names.filter(|name| name.kind().ends_with("identifier")) {
                    of = self.b.name_term(name, Place::Key(of), Usage::Read);
                }
                // `offsetof(struct row, rows[2].size)`, where the rest stands around what it has read.
                if node.child(node.child_count() as u32 - 1).is_some_and(|last| last.is_missing()) {
                    return of;
                }
                Term::Literal(Literal::Number)
            }
            "initializer_list" => return self.literal(node, Builder::unknown()),
            "sizeof_expression" | "alignof_expression" => {
                for part in parts(node) {
                    if part.kind() == "type_descriptor" { self.ty(part) } else { self.node(part) };
                }
                Term::Literal(Literal::Number)
            }
            // `TRUE` and, in C, `true` are macros.
            "false" | "null" | "true" if !matches!(self.b.text(node), "nullptr") && (self.is_c || is_loud(self.b.text(node))) => {
                self.b.add_use(node, Place::Bare, Usage::Read);
                match node.kind() {
                    "null" => Term::Literal(Literal::Nothing),
                    _ => return self.value_of("bool"),
                }
            }
            "null" => Term::Literal(Literal::Nothing),
            "char_literal" => return self.value_of("char"),
            "false" | "true" => return self.value_of("bool"),
            "number_literal" => match type_of_number(self.b.text(node)) {
                Some(name) => return self.value_of(name),
                None => Term::Literal(Literal::Number),
            },
            "binary_expression" => {
                let [left, right] = ["left", "right"].map(|part| self.field(node, part).unwrap_or(Builder::unknown()));
                let is_test = ["==", "!=", "<", ">", "<=", ">=", "&&", "||"].iter().any(|sign| has_word(node, sign));
                // Two numbers of one type give another one of it.
                if is_test { return self.value_of("bool") } else { Term::OneOf(self.b.list(&[left, right])) }
            }
            "concatenated_string" | "raw_string_literal" | "string_literal" => {
                self.children(node);
                let text = self.built_in("char");
                Term::Pointer(text)
            }
            // Every other form only stands around others, each of which keeps its meaning inside.
            _ => {
                self.children(node);
                return Builder::unknown();
            }
        };
        self.b.term(term)
    }

    /// Reads all parts, and gives the last one.
    fn last(&mut self, node: Node) -> TermId {
        let mut last = Builder::unknown();
        for part in parts(node) {
            last = self.node(part);
        }
        last
    }

    fn call(&mut self, node: Node) -> TermId {
        let Some(function) = node.child_by_field_name("function") else {
            self.children(node);
            return Builder::unknown();
        };
        let callee = match function.kind() {
            "field_expression" => self.member(function, Usage::Call(None)),
            _ => self.node(function),
        };
        let mut named = Some(function);
        while let Some(path) = named.filter(|named| named.kind() == "qualified_identifier") {
            named = path.child_by_field_name("name");
        }
        let named = named.filter(|named| named.kind() == "template_function");
        let given = named.and_then(|named| Some((self.b.text(named.child_by_field_name("name")?), named.child_by_field_name("arguments")?)));
        let is_cast = given.is_some_and(|(name, _)| name.ends_with("_cast") && !name.ends_with("pointer_cast"));
        let place = given.filter(|(name, _)| *name == "get").and_then(|(_, given)| self.b.text(first_part(given)?).parse().ok());
        let (mut args, mut is_open) = (Vec::new(), false);
        // What a macro is given stands in a scope of its own, which says later what it was given to.
        let is_macro = function.kind() == "identifier" && is_loud(self.b.text(function)) && self.is_inside_code();
        if let Some(list) = node.child_by_field_name("arguments").filter(|_| is_macro) {
            self.b.enter(ScopeKind::Block, self.b.span(list));
        }
        // `KIT_JOIN(port, _rx)` can make `port_rx` of these.
        let words: Vec<_> = node.child_by_field_name("arguments").filter(|_| is_macro).into_iter().flat_map(parts).collect();
        for pair in words.windows(2).filter(|pair| pair.iter().all(|word| word.kind() == "identifier")) {
            let (name, span) = (pair.iter().map(|word| self.b.text(*word)).collect::<String>(), Span { end: self.b.span(pair[1]).end, ..self.b.span(pair[0]) });
            self.joined.push(Beside { is_bare: true, ..Beside::new(&name, span) });
        }
        for argument in node.child_by_field_name("arguments").into_iter().flat_map(parts) {
            is_open |= argument.kind() == "parameter_pack_expansion" || argument.kind().starts_with("preproc_") || argument.is_error();
            // `KIT_FAILS(int size = 0, "")`
            let before = argument.prev_named_sibling().filter(Node::is_error).and_then(first_part);
            if before.is_some_and(|before| before.kind() == "primitive_type") && argument.named_child_count() == 0 {
                self.loose(argument);
                continue;
            }
            args.push(self.node(argument));
        }
        if is_macro {
            self.b.leave();
        }
        // `std::get<1>(entry)`
        if let (Some(at), &[of]) = (place, &args[..]) {
            return self.b.term(Term::Element { of, part: Part::Nth(at) });
        }
        // `static_cast<Box*>(it)`
        if let (true, Term::Applied { args, .. }) = (is_cast, self.b.facts.terms[callee]) {
            let ty = self.b.facts.list(args).first().copied().unwrap_or(Builder::unknown());
            return self.b.term(Term::Cast(ty));
        }
        let named = if let Term::Applied { base, .. } = self.b.facts.terms[callee] { base } else { callee };
        // `(size)(by)` is never the call of a macro.
        if function.kind() != "parenthesized_expression" {
            self.b.set_usage(named, Usage::Call(count(args.len()).filter(|_| !is_open)));
        }
        let args = self.b.list(&args);
        self.b.term(Term::Call { callee, args })
    }

    fn member(&mut self, node: Node, usage: Usage) -> TermId {
        let mut of = self.field(node, "argument").unwrap_or(Builder::unknown());
        if has_word(node, "->") {
            of = self.b.term(Term::Element { of, part: ARROW });
        }
        // `row.*field` takes what the variable `field` says.
        if let Some(field) = node.child_by_field_name("field").filter(|_| has_word(node, ".*") || has_word(node, "->*")) {
            self.path(field, None, usage);
            return Builder::unknown();
        }
        node.child_by_field_name("field").map_or(Builder::unknown(), |field| self.path(field, Some(of), usage))
    }

    /// `size_(size)` in front of the body of a constructor.
    /// Whether the class around a constructor is written with a base of this name, which stands for another one.
    fn is_base(&self, name: Node) -> bool {
        let (facts, class) = (&self.b.facts, of_values(self.b.container()));
        if !facts.decls.iter().any(|(_, decl)| decl.flags.has(Flags::ALIAS) && facts.text(decl.name) == self.b.text(name)) {
            return false;
        }
        let mut bases = facts.bases.iter().rev().filter(|base| of_values(base.of) == class && base.kind == BaseKind::Extends);
        bases.any(|base| name_in(facts, base.term).is_some_and(|id| facts.text(facts.uses[id].name) == self.b.text(name)))
    }

    fn field_value(&mut self, node: Node) -> TermId {
        let of = self.this.unwrap_or(Builder::unknown());
        for part in parts(node) {
            let is_parameter = || self.b.declaring_scope(self.b.text(part)).is_some_and(|scope| self.b.facts.scopes[scope].kind == ScopeKind::Head);
            match part.kind() {
                // `template <class Base> struct Row : Base { Row() : Base(1) {} };`
                "field_identifier" if is_parameter() || self.is_base(part) => drop(self.path(part, None, Usage::Type)),
                "field_identifier" | "template_method" => drop(self.path(part, Some(of), Usage::Write)),
                "qualified_identifier" => drop(self.path(part, None, Usage::Type)),
                _ => drop(self.node(part)),
            }
        }
        Builder::unknown()
    }

    /// `new (place) kit::Box<int>[3](first)`
    fn construct(&mut self, node: Node) -> TermId {
        let count = node.child_by_field_name("arguments").and_then(|list| count(parts(list).count()));
        let mut ty = Builder::unknown();
        for (field, part) in fields(node) {
            match field {
                "type" => {
                    ty = self.ty(part);
                    let named = if let Term::Applied { base, .. } = self.b.facts.terms[ty] { base } else { ty };
                    self.b.set_usage(named, Usage::Construct(count));
                }
                _ => drop(self.node(part)),
            }
        }
        self.b.term(Term::Pointer(ty))
    }

    fn lambda(&mut self, node: Node) -> TermId {
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        let mut result = Builder::unknown();
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                (_, "template_parameter_list") => parts(part).for_each(|parameter| self.template_parameter(parameter)),
                ("captures", _) => parts(part).for_each(|capture| self.capture(capture)),
                ("declarator", _) => {
                    for (field, inside) in fields(part) {
                        match (field, inside.kind()) {
                            ("parameters", _) => drop(self.parameters(inside)),
                            (_, "trailing_return_type") => result = self.content(inside),
                            _ => drop(self.node(inside)),
                        }
                    }
                }
                ("body", "compound_statement") => self.children(part),
                _ => drop(self.node(part)),
            }
        }
        self.b.leave();
        let results = self.b.list(&[result]);
        let signature = self.b.facts.signatures.push(Signature { results, ..Signature::default() });
        self.b.term(Term::Function(signature))
    }

    /// `[size = box.size()]` declares a name that only the lambda knows.
    fn capture(&mut self, node: Node) {
        let (Some(name), Some(value)) = (node.child_by_field_name("left"), node.child_by_field_name("right")) else {
            self.node(node);
            return;
        };
        let front = Front { ty: Builder::unknown(), flags: Properties::default(), form: Form::Variable, from: None, is_typed: true };
        let decl = self.declarator(name, Front { from: Some(self.b.span(value).end), ..front });
        self.initializer(value, decl);
    }

    /// `{ first, .size = 3, [2] = { } }` for a type, or for nothing that anybody knows.
    pub(super) fn literal(&mut self, node: Node, ty: TermId) -> TermId {
        for part in parts(node) {
            let mut of = ty;
            if part.kind() != "initializer_pair" {
                self.part_of(part, ty);
                continue;
            }
            for (field, inside) in fields(part) {
                match (field, inside.kind()) {
                    ("designator", "field_designator") => {
                        let name = first_part(inside);
                        of = name.map_or(of, |name| self.b.name_term(name, Place::Key(of), Usage::Write));
                    }
                    ("designator", _) => {
                        self.children(inside);
                        of = self.element(of);
                    }
                    ("value", "initializer_list") => drop(self.literal(inside, of)),
                    _ => drop(self.node(inside)),
                }
            }
        }
        Builder::unknown()
    }

    fn part_of(&mut self, node: Node, ty: TermId) {
        if node.kind() == "initializer_list" {
            let of = self.element(ty);
            self.literal(node, of);
        } else {
            self.node(node);
        }
    }

    fn element(&mut self, of: TermId) -> TermId {
        if of == Builder::unknown() {
            return of;
        }
        self.b.term(Term::Element { of, part: Part::Value })
    }
}
