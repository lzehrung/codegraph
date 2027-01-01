//! Swift's external label is not necessarily the parameter name. Keep both,
//! with one declaration when the two are written as one token.
use super::*;

type Parameter = (TermId, Tag);

pub(super) fn followed_by(node: Node, kind: &str) -> bool {
    let mut next = node.next_sibling();
    while let Some(part) = next {
        if !part.is_extra() { return part.kind() == kind; }
        next = part.next_sibling();
    }
    false
}

impl Swift<'_, '_> {
    pub(super) fn function_type_under_optional(&self, term: TermId) -> Option<TermId> {
        let inner = match self.b.facts.terms[term] {
            Term::Optional(inner) => inner,
            _ => term,
        };
        matches!(self.b.facts.terms[inner], Term::Function(_)).then_some(inner)
    }

    fn signature(&mut self, id: DeclId, parameters: &[Parameter], result: Option<TermId>) {
        let required = |(_, tag): &&Parameter| !tag.marks.has(Marks::OPTIONAL | Marks::MANY);
        let variadic = parameters.iter().any(|(_, tag)| tag.marks.has(Marks::MANY));
        let sig = Signature {
            receiver: self.owner.filter(|_| marks::in_extension(self.b.facts.decls[id].flags)).and_then(|owner| owner.extension),
            params: self.b.tagged(parameters),
            results: self.b.list(result.as_slice()),
            min_args: parameters.iter().filter(required).count() as u16,
            max_args: (!variadic).then_some(parameters.len() as u16),
            ..Signature::default()
        };
        let signature = self.b.facts.signatures.push(sig);
        self.b.facts.decls[id].signature = Some(signature);
    }

    /// An external name has a parameter handle for navigation, but is not a
    /// local variable in the body. Its scope is just the written label.
    fn label(&mut self, word: Node) -> DeclId {
        self.scope(word, ScopeKind::Block);
        let id = self.declare(word, DeclKind::Variable, Flags::PARAMETER | Flags::OUTLINE_HIDDEN);
        self.b.leave();
        id
    }

    fn parameter(&mut self, node: Node, subscript: bool) -> Parameter {
        let external = node.child_by_field_name("external_name");
        let local = named(node).filter(|part| is_name(*part));
        let mut value = Builder::unknown();
        let mut tag = Tag::default();
        if token(node, "...").is_some() { tag.marks = tag.marks | Marks::MANY; }
        if followed_by(node, "=") { tag.marks = tag.marks | Marks::OPTIONAL; }
        let written = |part: &Node| self.b.text(*part) != "_";
        let label = external.or(local.filter(|_| !subscript)).filter(written);
        let name = local.filter(written);
        if let Some(word) = label.filter(|part| Some(*part) != name) {
            tag.parameter = Some(self.label(word));
        }
        // Only a joint parameter can be named by a caller. With a separate
        // label the binding in the body never leaves this function.
        let flags = if name == label { Flags::PARAMETER } else { Flags::LOCAL };
        let local_id = name.map(|word| self.declare(word, DeclKind::Variable, flags));
        if name == label { tag.parameter = local_id; }
        for ty in parts(node).filter(|part| Some(*part) != local && Some(*part) != external) {
            let term = self.node(ty);
            if term != Builder::unknown() { value = term; }
            // Parentheses and optionality preserve a closure, but a tuple
            // that contains a closure is not itself a function.
            if self.function_type_under_optional(term).is_some() {
                tag.marks = tag.marks | Marks::BEHIND;
            }
        }
        if let Some(id) = local_id {
            let local = if tag.marks.has(Marks::MANY) { self.b.term(Term::Sequence(value)) } else { value };
            self.b.facts.decls[id].typing = Typing::Written(local);
        }
        tag.label = tag.parameter.map(|id| self.b.facts.decls[id].name);
        (value, tag)
    }

    pub(super) fn function(&mut self, node: Node) {
        let subscript = node.kind() == "subscript_declaration";
        let name = match node.kind() {
            "deinit_declaration" => token(node, "deinit"),
            "subscript_declaration" => token(node, "subscript"),
            "init_declaration" => token(node, "init"),
            _ => named(node),
        };
        let Some(name) = name else { return };
        let mut flags = self.flags(node);
        if flags.has(Flags::MEMBER) { flags |= Flags::METHOD; }
        if let Some(attrs) = child(node, "modifiers") { self.node(attrs); }
        let id = self.declare(name, DeclKind::Function, flags);
        // Type parameters, unlike value parameters, are in scope in defaults.
        let generic = child(node, "type_parameters").is_some();
        let outer = if generic { self.scope(node, ScopeKind::Head) } else { self.b.scope() };
        let scope = self.scope(node, ScopeKind::Function);
        self.b.facts.scopes[scope].decl = Some(id);
        let path = self.b.facts.decls[id].path;
        self.b.enter_value(path);
        let before = self.is_static;
        if flags.has(Flags::MEMBER) { self.is_static = flags.has(Flags::STATIC); }
        let mut params = Vec::new();
        let previous = std::mem::replace(&mut self.result, Builder::unknown());
        let mut result = self.owner.filter(|_| name.kind() == "init").map(|owner| owner.receiver);
        for part in parts(node).filter(|part| *part != name && part.kind() != "modifiers") {
            match part.kind() {
                "parameter" => params.push(self.parameter(part, subscript)),
                "type_parameters" | "type_constraints" => {
                    self.b.stand_in(outer);
                    if part.kind() == "type_parameters" { self.node(part); } else { self.bounds(part); }
                    self.b.stand_in(scope);
                }
                _ if part.prev_sibling().is_some_and(|prev| prev.kind() == "->") => {
                    self.result = self.node(part);
                    result = Some(self.result);
                }
                _ if part.prev_sibling().is_some_and(|prev| prev.kind() == "=") => {
                    // The caller supplies the value, before any parameter is in
                    // scope. A method's default has no instance of the owner.
                    let ty = params.last().map_or(Builder::unknown(), |p| p.0);
                    self.b.stand_in(outer);
                    let method = self.is_static;
                    self.is_static = before || flags.has(Flags::MEMBER);
                    self.expecting(part, ty);
                    self.is_static = method;
                    self.b.stand_in(scope);
                }
                "function_body" | "computed_property" => {
                    self.b.facts.scopes[scope].body = self.b.span(part).start;
                    self.node(part);
                }
                _ => { self.node(part); }
            }
        }
        self.result = previous;
        // A comparison declared on either operand can accept another type
        // on the other side. Index these operators by name, not just owner.
        if matches!(self.b.text(name), "==" | "!=" | "<" | "<=" | ">" | ">=") {
            // Both operands share the same signature scope. Identical
            // written types include their arguments, e.g. Tree<Element>.
            let mut types = parts(node).filter(|part| part.kind() == "parameter")
                .filter_map(|part| child(part, "user_type")).map(|ty| self.b.text(ty));
            let same = params.len() == 2 && types.next().zip(types.next()).is_some_and(|(a, b)| a == b);
            if !same { self.b.facts.decls[id].flags |= Flags::EXTENSION; }
        }
        self.signature(id, &params, result);
        self.is_static = before;
        self.b.leave_container();
        self.b.leave();
        if generic { self.b.leave(); }
    }

    pub(super) fn cases(&mut self, node: Node) {
        let Some(owner) = self.owner else { return };
        let mut flags = self.flags(node) | Flags::STATIC | marks::ENUM_CASE;
        if owner.access.has(Flags::EXPORTED) { flags |= Flags::EXPORTED; }
        let mut next = parts(node).peekable();
        while let Some(word) = next.next() {
            if !is_name(word) { self.node(word); continue; }
            let payload = next.next_if(|p| p.kind() == "enum_type_parameters");
            let kind = if payload.is_some() { DeclKind::Function } else { DeclKind::Variable };
            let id = self.declare(word, kind, flags);
            let Some(payload) = payload else {
                self.b.facts.decls[id].typing = Typing::Written(owner.receiver);
                continue;
            };
            let mut params = Vec::new();
            let mut tag = Tag::default();
            let mut cursor = payload.walk();
            let mut external = true;
            for (i, part) in payload.children(&mut cursor).enumerate() {
                if part.kind() == "," { external = true; continue; }
                if !part.is_named() || part.is_extra() { continue; }
                if payload.field_name_for_child(i as u32) == Some("name") {
                    if followed_by(part, "=") { tag.marks = Marks::OPTIONAL; }
                    params.push((self.node(part), tag));
                    tag = Tag::default();
                    external = false;
                } else if is_name(part) && external {
                    let label = self.label(part);
                    tag.parameter = Some(label);
                    tag.label = Some(self.b.facts.decls[label].name);
                    external = false;
                } else if part.kind() == "wildcard_pattern" {
                    external = false;
                } else if part.prev_sibling().is_some_and(|p| p.kind() == "=") {
                    let expected = params.last().map_or(Builder::unknown(), |p| p.0);
                    self.expecting(part, expected);
                } else if is_name(part) {
                    // The name in `_ name: T` is a parameter declaration,
                    // but it does not supply an argument label.
                    self.label(part);
                } else {
                    self.node(part);
                }
            }
            self.signature(id, &params, Some(owner.receiver));
        }
    }

    /// The initializer a struct gets from its stored properties. Look only at
    /// direct declarations, not the locals of functions and computed getters.
    pub(super) fn memberwise(&mut self, id: DeclId, first: usize) {
        let scope = self.b.scope();
        let mut slots = Vec::new();
        for (index, decl) in self.b.facts.decls.as_slice()[first..].iter().enumerate() {
            if decl.scope != scope || decl.flags.has(Flags::STATIC) { continue; }
            if decl.kind == DeclKind::Function && self.b.facts.text(decl.name) == "init" { return; }
            if decl.kind != DeclKind::Variable || !marks::stored(decl.flags) { continue; }
            let marks = if decl.flags.has(Flags::OPTIONAL) { Marks::OPTIONAL } else { Marks::default() };
            let term = if let Typing::Written(ty) = decl.typing { ty } else { Builder::unknown() };
            let parameter = Some(DeclId::new(first + index));
            slots.push((term, Tag { label: Some(decl.name), parameter, marks }));
        }
        if !slots.is_empty() { self.signature(id, &slots, None); }
    }

    pub(super) fn call(&mut self, node: Node, expected: TermId) -> TermId {
        let Some(mut head) = first_part(node) else { return Builder::unknown() };
        // In `-(x + y)` the grammar gives the call an anonymous operator
        // and a single named child, its suffix. Still read the operands.
        if head.kind() == "call_suffix" {
            self.children(head);
            return Builder::unknown();
        }
        let Some(mut suffix) = parts(node).nth(1) else { return Builder::unknown() };
        // `await run(x: 1) { ... }` may put the trailing closure in a
        // second call outside the await. It still contributes one argument.
        let mut trailing = None;
        if first_part(suffix).is_some_and(|part| part.kind() == "lambda_literal") {
            let mut inner = head;
            while matches!(inner.kind(), "await_expression" | "try_expression") {
                let Some(expr) = inner.child_by_field_name("expr") else { break };
                inner = expr;
            }
            if matches!(inner.kind(), "call_expression" | "constructor_expression") {
                if let Some(args) = parts(inner).nth(1).filter(|args| child(*args, "lambda_literal").is_none()) {
                    trailing = Some(suffix);
                    suffix = args;
                    head = first_part(inner).unwrap();
                }
            }
        }
        let callee = self.expecting(head, expected);
        let mut args = Vec::new();
        let call = self.b.term(Term::Unknown);
        let mut label = None;
        let mut indexing = false;
        for part in parts(suffix).chain(trailing.into_iter().flat_map(parts)) {
            match part.kind() {
                "value_arguments" => {
                    indexing = token(part, "[").is_some();
                    for argument in parts(part) {
                        let word = child(argument, "value_argument_label").and_then(first_part);
                        let label = word.map(|word| {
                            let id = self.b.add_use(word, Place::Argument(call), Usage::Read);
                            self.b.facts.uses[id].name
                        });
                        let value = argument.child_by_field_name("value").map_or_else(Builder::unknown, |part| {
                            self.argument(part, callee, args.len())
                        });
                        args.push((value, Tag { label, ..Tag::default() }));
                    }
                }
                "simple_identifier" => {
                    let id = self.b.add_use(part, Place::Argument(call), Usage::Read);
                    label = Some(self.b.facts.uses[id].name);
                }
                "lambda_literal" => {
                    let value = self.argument(part, callee, args.len());
                    args.push((value, Tag { label: label.take(), marks: Marks::BEHIND, parameter: None }));
                }
                _ => { self.node(part); }
            }
        }
        if indexing {
            self.b.facts.terms[call] = Term::Element { of: callee, part: Part::Value };
            return call;
        }
        let args = self.b.tagged(&args);
        self.b.facts.terms[call] = Term::Call { callee, args };
        self.b.set_usage(callee, Usage::Call(u16::try_from(args.len).ok()));
        if expected != Builder::unknown() && expected == self.result {
            self.b.term(Term::WithTarget { value: call, target: expected });
        }
        call
    }
}
