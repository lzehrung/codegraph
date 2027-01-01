//! Swift's external label is not necessarily the parameter name. Keep both,
//! with one declaration when the two are written as one token.
use super::*;

type Parameter = (TermId, Tag);

fn followed_by(node: Node, kind: &str) -> bool {
    let mut next = node.next_sibling();
    while let Some(part) = next {
        if !part.is_extra() { return part.kind() == kind; }
        next = part.next_sibling();
    }
    false
}

impl Swift<'_, '_> {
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
        let local_id = name.map(|word| self.declare(word, DeclKind::Variable, Flags::PARAMETER));
        if name == label { tag.parameter = local_id; }
        for ty in parts(node).filter(|part| Some(*part) != local && Some(*part) != external) {
            let term = self.node(ty);
            if term != Builder::unknown() { value = term; }
            if ty.kind() == "function_type" || child(ty, "function_type").is_some() {
                tag.marks = tag.marks | Marks::BEHIND;
            }
        }
        if let Some(id) = local_id.filter(|_| !tag.marks.has(Marks::MANY)) {
            self.b.facts.decls[id].typing = Typing::Written(value);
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
        let scope = self.scope(node, ScopeKind::Function);
        self.b.facts.scopes[scope].decl = Some(id);
        let path = self.b.facts.decls[id].path;
        self.b.enter_value(path);
        let before = self.is_static;
        if flags.has(Flags::MEMBER) { self.is_static = flags.has(Flags::STATIC); }
        let mut params = Vec::new();
        for part in parts(node).filter(|part| *part != name && part.kind() != "modifiers") {
            match part.kind() {
                "parameter" => params.push(self.parameter(part, subscript)),
                "type_constraints" => self.bounds(part),
                "function_body" | "computed_property" => {
                    self.b.facts.scopes[scope].body = self.b.span(part).start;
                    self.node(part);
                }
                _ => { self.node(part); }
            }
        }
        let result = self.owner.filter(|_| name.kind() == "init").map(|owner| owner.receiver);
        self.signature(id, &params, result);
        self.is_static = before;
        self.b.leave_container();
        self.b.leave();
    }

    pub(super) fn cases(&mut self, node: Node) {
        let Some(owner) = self.owner else { return };
        let flags = self.flags(node) | Flags::STATIC | marks::ENUM_CASE;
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
            for part in parts(payload) {
                if is_name(part) {
                    let label = self.label(part);
                    tag.parameter = Some(label);
                    tag.label = Some(self.b.facts.decls[label].name);
                } else {
                    if followed_by(part, "=") { tag.marks = Marks::OPTIONAL; }
                    params.push((self.node(part), tag));
                    tag = Tag::default();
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

    pub(super) fn call(&mut self, node: Node) -> TermId {
        let Some(mut head) = first_part(node) else { return Builder::unknown() };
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
        let callee = self.node(head);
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
                        let value = self.field(argument, "value").unwrap_or_else(Builder::unknown);
                        args.push((value, Tag { label, ..Tag::default() }));
                    }
                }
                "simple_identifier" => {
                    let id = self.b.add_use(part, Place::Argument(call), Usage::Read);
                    label = Some(self.b.facts.uses[id].name);
                }
                "lambda_literal" => {
                    args.push((self.node(part), Tag { label: label.take(), marks: Marks::BEHIND, parameter: None }));
                }
                _ => { self.node(part); }
            }
        }
        if indexing { return Builder::unknown(); }
        let args = self.b.tagged(&args);
        self.b.facts.terms[call] = Term::Call { callee, args };
        self.b.set_usage(callee, Usage::Call(u16::try_from(args.len).ok()));
        call
    }
}
