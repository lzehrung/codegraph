//! Zig names. The declarations of a container are visible throughout it, not its fields.
//! In code each new variable starts after its initializer. A payload lives in just one arm.

use tree_sitter::Node;

use super::flags::zig as marks;
use super::lowering::Lowering;
use super::*;
use crate::engine::name::HashedSet;

// These uses have no single spelling but must be found by a question starting at a declaration.
pub(crate) const COMPUTED: &str = "@field(*)";
pub(crate) const FIELDS: &str = "@hasField(*)";
pub(crate) const DECLS: &str = "@hasDecl(*)";

pub(crate) fn lower(root: Node, b: &mut Builder) {
    Zig { b, labels: Vec::new(), result: Builder::unknown() }.node(root);
    // The @ of a quoted identifier belongs to the quotes, not to the displayed name.
    for decl in b.facts.decls.as_mut_slice() {
        decl.flags.remove(Flags::MARKED);
    }
    // A second binding of the same name is an error, even if the first stands later in a container.
    let facts = &b.facts;
    let mut conflicts = HashedSet::default();
    for (&(scope, name), chain) in &b.bindings {
        let first = &facts.decls[chain.decls().next().unwrap()];
        let shadowed = facts.scopes_from(scope).skip(1).any(|(outer, _)| {
            let Some(chain) = b.bindings.get(&(outer, name)) else {
                return false;
            };
            chain.decls().any(|id| facts.decls[id].visible_from <= first.span.start)
        });
        if shadowed || chain.decls().nth(1).is_some() {
            conflicts.insert((scope, name));
        }
    }
    if !conflicts.is_empty() {
        for id in b.facts.uses.ids() {
            let each = &b.facts.uses[id];
            if each.place != Place::Bare || each.lexical != Lexical::Free {
                continue;
            }
            let name = b.facts.name(each.name);
            let blocked = b.facts.scopes_from(each.scope).any(|(scope, _)| {
                conflicts.contains(&(scope, name))
                    && b.bindings[&(scope, name)]
                        .decls()
                        .any(|decl| b.facts.decls[decl].visible_from <= each.span.start)
            });
            if blocked {
                let each = &mut b.facts.uses[id];
                each.place = Place::Unplaced;
                each.usage = Usage::Perhaps;
            }
        }
    }
}

struct Zig<'a, 's> {
    b: &'a mut Builder<'s>,
    labels: Vec<(DeclId, TermId)>,
    result: TermId,
}

fn container(node: Node) -> bool {
    matches!(node.kind(), "struct_declaration" | "enum_declaration" | "union_declaration" | "opaque_declaration")
}

impl<'s> Lowering<'s> for Zig<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "identifier" => return self.word(node, Usage::Read),
            "builtin_identifier" => {
                self.b.add_use(node, Place::Excluded(Exclusion::Description), Usage::Read);
            }
            "builtin_function" => return self.builtin(node),
            "using_namespace_declaration" => {
                // Even a private opening can supply names whose owner we cannot prove.
                let scope = self.b.scope();
                self.b.facts.scopes[scope].opening = Some(Opening::Unsaid);
                self.children(node);
            }
            "variable_declaration" => self.variables(node),
            "function_declaration" | "test_declaration" | "function_signature" => self.function(node),
            "parameter" | "container_field" => self.typed(node),
            _ if container(node) => return self.container(node, None),
            "field_expression" | "call_expression" => {
                let mut prefixes = Vec::new();
                let value = self.path(node, &mut prefixes, Builder::unknown());
                return prefixes.into_iter().rev().fold(value, |value, prefix| self.wrap(prefix, value));
            }
            "parenthesized_expression" => return self.content(node),
            "pointer_type" | "slice_type" | "array_type" | "nullable_type" | "error_union_type" => {
                return self.wrapped(node);
            }
            "unary_expression" if node.child(0).is_some_and(|op| op.kind() == "&") => {
                let of = self.content(node);
                return self.b.term(Term::Address(of));
            }
            "dereference_expression" => {
                let of = self.content(node);
                return self.b.term(Term::Dereference(of));
            }
            "try_expression" | "null_coercion_expression" => {
                let of = self.content(node);
                return self.payload(of);
            }
            "binary_expression" if node.child(1).is_some_and(|op| op.kind() == "orelse") => {
                let of = self.field(node, "left").unwrap_or_else(Builder::unknown);
                self.field(node, "right");
                return self.payload(of);
            }
            "index_expression" => {
                let of = self.field(node, "object").unwrap_or_else(Builder::unknown);
                if let Some(index) = node.child_by_field_name("index") {
                    self.node(index);
                    if index.kind() == "range_expression" {
                        let item = self.element(of);
                        return self.b.term(Term::Sequence(item));
                    }
                    return self.element(of);
                }
            }
            "struct_initializer" => {
                let mut parts = parts(node);
                let Some(ty) = parts.next() else { return Builder::unknown() };
                let ty = self.node(ty);
                self.b.set_usage(ty, Usage::Literal);
                let value = self.b.term(Term::Cast(ty));
                for part in parts {
                    self.literal(part, value);
                }
                return value;
            }
            "return_expression" => {
                for value in parts(node) {
                    self.expected(value, self.result);
                }
            }
            "switch_expression" => self.switch(node),
            "block" => {
                self.b.enter(ScopeKind::Block, self.b.span(node));
                self.children(node);
                self.b.leave();
            }
            "labeled_statement" | "labeled_type_expression" => self.labeled(node, Builder::unknown()),
            "break_expression" => {
                let mut ty = Builder::unknown();
                for part in parts(node) {
                    if part.kind() == "break_label" {
                        ty = self.jump(part);
                    } else {
                        self.expected(part, ty);
                    }
                }
            }
            "break_label" => {
                self.jump(node);
            }
            "if_statement" | "if_expression" | "else_clause" | "catch_expression" | "errdefer_statement"
            | "for_statement" | "for_expression" | "while_statement" | "while_expression" | "switch_case" => {
                return self.arms(node, None);
            }
            "error_type" | "error_set_declaration" => {
                for error in parts(node).filter(|part| part.kind() == "identifier") {
                    self.b.add_use(error, Place::Excluded(Exclusion::Description), Usage::Read);
                }
            }
            "string" | "multiline_string" | "builtin_type" => {}
            _ => self.children(node),
        }
        Builder::unknown()
    }
}

impl Zig<'_, '_> {
    fn word(&mut self, word: Node, usage: Usage) -> TermId {
        let place = if self.b.text(word) == "_" { Place::Excluded(Exclusion::Blank) } else { Place::Bare };
        self.b.name_term(word, place, usage)
    }

    // The grammar puts the prefix of *mod.Row on mod, and the one of ?List(T)
    // on List. Read a length or an error set now, but wrap the whole path last.
    fn path<'t>(&mut self, node: Node<'t>, prefixes: &mut Vec<Node<'t>>, expected: TermId) -> TermId {
        match node.kind() {
            "field_expression" => {
                let owner = node.child_by_field_name("object");
                let of = match owner {
                    Some(node) => self.path(node, prefixes, Builder::unknown()),
                    None if expected != Builder::unknown() => {
                        self.b.term(Term::Element { of: expected, part: Part::Key })
                    }
                    None => Builder::unknown(),
                };
                let Some(member) = node.child_by_field_name("member") else { return Builder::unknown() };
                self.b.name_term(member, Place::Member(of), Usage::Read)
            }
            "call_expression" => {
                let mut parts = parts(node);
                let Some(callee) = parts.next() else { return Builder::unknown() };
                let context = if callee.kind() == "field_expression" { expected } else { Builder::unknown() };
                let reads_fields = callee.child_by_field_name("member").is_some_and(|name| {
                    let name = self.b.text(name);
                    matches!(name, "stringToEnum" | "fieldNames" | "fields" | "stringify" | "fmt" | "jsonStringify")
                        || name.starts_with("parseFrom")
                        || matches!(name, "value" | "valueAlloc")
                            && callee
                                .child_by_field_name("object")
                                .and_then(|owner| owner.child_by_field_name("member"))
                                .is_some_and(|member| self.b.text(member) == "Stringify")
                });
                let callee = self.path(callee, prefixes, context);
                let args: Vec<_> = parts.map(|arg| self.node(arg)).collect();
                self.b.set_usage(callee, Usage::Call(count(args.len())));
                let args = self.b.list(&args);
                let call = self.b.term(Term::Call { callee, args });
                if reads_fields {
                    self.b.facts.derived.push(call);
                }
                call
            }
            "pointer_type" | "slice_type" | "array_type" | "nullable_type" | "error_union_type" => {
                prefixes.push(node);
                let mut parts = parts(node).peekable();
                while let Some(part) = parts.next() {
                    if parts.peek().is_none() {
                        return self.path(part, prefixes, Builder::unknown());
                    }
                    self.node(part);
                }
                Builder::unknown()
            }
            _ => self.node(node),
        }
    }

    fn wrapped(&mut self, node: Node) -> TermId {
        // A length, sentinel or explicit error set stands before the element type.
        let Some(of) = parts(node).map(|part| self.node(part)).last() else { return Builder::unknown() };
        self.wrap(node, of)
    }

    fn wrap(&mut self, node: Node, of: TermId) -> TermId {
        let term = match node.kind() {
            "pointer_type" if node.child(0).is_some_and(|op| op.kind() == "*") => Term::Pointer(of),
            "pointer_type" | "slice_type" | "array_type" => Term::Sequence(of),
            _ => {
                // Optional and error unions each have a single success payload. Neither
                // permits direct selection, even if the payload would have a field.
                let name = self.b.name(if node.kind() == "nullable_type" { "?" } else { "!" });
                let base = self.b.term(Term::BuiltIn(name));
                let args = self.b.list(&[of]);
                return self.b.term(Term::Applied { base, args });
            }
        };
        let ty = self.b.term(term);
        self.b.term(Term::TypeOf(ty))
    }

    fn element(&mut self, of: TermId) -> TermId {
        self.b.term(Term::Element { of, part: Part::Each })
    }

    fn payload(&mut self, of: TermId) -> TermId {
        self.b.term(Term::Element { of, part: Part::Value })
    }

    fn expected(&mut self, value: Node, ty: TermId) -> TermId {
        // A dot with no receiver takes its owner from a known result position, not the
        // nearest container. A call's arguments never inherit the type of its result.
        if ty != Builder::unknown() {
            match value.kind() {
                "field_expression" | "call_expression" => {
                    let mut prefixes = Vec::new();
                    let path = self.path(value, &mut prefixes, ty);
                    return prefixes.into_iter().rev().fold(path, |term, prefix| self.wrap(prefix, term));
                }
                "try_expression" => {
                    let Some(inner) = first_part(value) else { return Builder::unknown() };
                    let of = self.expected(inner, ty);
                    return self.payload(of);
                }
                "binary_expression" if value.child(1).is_some_and(|op| op.kind() == "orelse") => {
                    let of = self.field(value, "left").unwrap_or_else(Builder::unknown);
                    if let Some(right) = value.child_by_field_name("right") {
                        self.expected(right, ty);
                    }
                    return self.payload(of);
                }
                "labeled_type_expression" => {
                    self.labeled(value, ty);
                    return Builder::unknown();
                }
                _ => {}
            }
        }
        if value.kind() == "anonymous_struct_initializer" {
            let value_type = self.b.term(Term::Cast(ty));
            if let Some(list) = first_part(value) {
                self.literal(list, value_type);
            }
            return value_type;
        }
        self.node(value)
    }

    fn literal(&mut self, list: Node, owner: TermId) {
        for entry in parts(list) {
            let left = entry.child_by_field_name("left").filter(|_| entry.kind() == "assignment_expression");
            let key = left
                .filter(|field| field.child_by_field_name("object").is_none())
                .and_then(|field| field.child_by_field_name("member"));
            if let Some(word) = key {
                let member = self.b.name_term(word, Place::Member(owner), Usage::Write);
                if let Some(value) = entry.child_by_field_name("right") {
                    self.expected(value, member);
                }
            } else {
                self.node(entry);
            }
        }
    }

    fn computed(&mut self, node: Node, kind: &str) {
        let at = self.b.span(node).end;
        let name = self.b.name(kind);
        self.b.push_use(name, Span { start: at, end: at }, Place::Unplaced, Usage::Perhaps);
    }

    // Unlike a type, a pointer value supplies only fields to @field. Keep the full
    // doubt for a computed receiver, or one that could have a different binding.
    fn pointer_parameter(&self, owner: TermId) -> bool {
        let facts = &self.b.facts;
        let Term::Name(id) = facts.terms[owner] else { return false };
        let each = &facts.uses[id];
        if each.place != Place::Bare {
            return false;
        }
        let name = facts.name(each.name);
        for (scope, around) in facts.scopes_from(each.scope) {
            if !matches!(around.kind, ScopeKind::Function | ScopeKind::Block) || around.opening.is_some() {
                break;
            }
            let Some(chain) = self.b.bindings.get(&(scope, name)) else { continue };
            let mut decls = chain.decls();
            let Some(decl) = decls.next().filter(|_| decls.next().is_none()) else { break };
            let decl = &facts.decls[decl];
            let Typing::Written(ty) = decl.typing else { break };
            let Term::TypeOf(ty) = facts.terms[ty] else { break };
            return decl.flags.has(Flags::PARAMETER)
                && decl.visible_from <= each.span.start
                && matches!(facts.terms[ty], Term::Pointer(_));
        }
        false
    }

    fn builtin(&mut self, node: Node) -> TermId {
        let mut args = parts(node);
        let Some(word) = args.next() else { return Builder::unknown() };
        let Some(args) = args.next() else { return Builder::unknown() };
        if matches!(self.b.text(word), "@typeName" | "@tagName" | "@typeInfo") {
            let callee = self.b.name_term(word, Place::Excluded(Exclusion::Description), Usage::Read);
            let args = self.content(args);
            let args = self.b.list(&[args]);
            let call = self.b.term(Term::Call { callee, args });
            self.b.facts.derived.push(call);
            return Builder::unknown();
        }
        self.node(word);
        if self.b.text(word) == "@src" {
            if let Some(id) = self.b.facts.scopes[self.b.function_scope()].decl {
                self.b.facts.decls[id].flags |= marks::SOURCE;
            }
        }
        if self.b.text(word) == "@This" && args.named_child_count() == 0 {
            let path = self.b.container();
            if path == ROOT_PATH {
                let module = self.b.term(Term::Exports);
                return self.b.term(Term::TypeOf(module));
            }
            return self.b.term(Term::Space(path));
        }
        if self.b.text(word) == "@as" {
            let mut parts = parts(args);
            let Some(ty) = parts.next() else { return Builder::unknown() };
            let ty = self.node(ty);
            for value in parts {
                self.expected(value, ty);
            }
            return self.b.term(Term::Cast(ty));
        }
        let address = || {
            if self.b.text(word) != "@import" || args.named_child_count() != 1 {
                return None;
            }
            let string = first_part(args).filter(|arg| arg.kind() == "string" && arg.named_child_count() == 1)?;
            first_part(string).filter(|s| s.kind() == "string_content")
        };
        if let Some(path) = address() {
            let import = Import::new(self.b.text(path).into(), ImportKind::Effect, self.b.scope());
            let id = self.b.import(import);
            self.b.add_use(path, Place::Address(Some(id)), Usage::Read);
            return self.b.term(Term::Loaded(id));
        }
        let reflected = match self.b.text(word) {
            "@field" => Some(COMPUTED),
            "@hasField" | "@FieldType" => Some(FIELDS),
            "@hasDecl" => Some(DECLS),
            _ => None,
        };
        if let Some(kind) = reflected {
            let mut arguments = parts(args);
            let owner = arguments.next().map(|arg| self.node(arg));
            let key = arguments.next();
            let literal = key.filter(|arg| arg.kind() == "string" && arg.named_child_count() == 1);
            if let Some(text) = literal.and_then(first_part).filter(|c| c.kind() == "string_content") {
                self.b.add_use(text, Place::Member(Builder::unknown()), Usage::Perhaps);
            } else {
                if let Some(key) = key {
                    self.node(key);
                }
                let fields_only = kind == COMPUTED && owner.is_some_and(|term| self.pointer_parameter(term));
                self.computed(node, if fields_only { FIELDS } else { kind });
            }
            for other in arguments {
                self.node(other);
            }
        } else {
            self.node(args);
        }
        Builder::unknown()
    }

    /// A method can be written as a plain function too. A static helper can have parameters
    /// without taking an instance, so arity needs more than a non-empty list.
    fn takes_instance(&self, parameter: Node) -> bool {
        let Some(mut ty) = parameter.child_by_field_name("type") else { return false };
        if ty.kind() == "pointer_type" {
            let Some(to) = parts(ty).last() else { return false };
            ty = to;
        }
        let facts = &self.b.facts;
        let owner = &facts.scopes[self.b.scope()];
        if !matches!(owner.kind, ScopeKind::Type | ScopeKind::Module) {
            return false;
        }
        let name = self.b.text(ty);
        if matches!(name, "@This()" | "Self") {
            return true;
        }
        owner.decl.is_some_and(|id| facts.text(facts.decls[id].name) == name)
    }

    fn item(&mut self, node: Node, word: Node, kind: DeclKind) -> DeclId {
        let public = node.child(0).is_some_and(|c| c.kind() == "pub");
        let mut flags = if public { Flags::EXPORTED } else { Flags::default() };
        let member = self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Type;
        if member {
            flags |= Flags::MEMBER | Flags::STATIC;
        }
        let first = (kind == DeclKind::Function)
            .then(|| parts(node).find(|p| p.kind() == "parameters").and_then(first_part))
            .flatten();
        if first.is_some() {
            flags |= Flags::METHOD;
        }
        let id = self.b.declare(word, kind, flags);
        if first.is_some_and(|param| self.takes_instance(param)) {
            self.b.facts.decls[id].flags |= marks::RECEIVER;
        }
        let mut cursor = node.walk();
        let mut head = node.children(&mut cursor).take_while(|child| child.start_byte() < word.start_byte());
        if head.any(|child| matches!(child.kind(), "extern" | "export")) {
            self.b.facts.decls[id].flags |= marks::ABI;
        }
        if member {
            self.b.bind(id);
        } else if public && self.b.scope() == Builder::module_scope() {
            let name = Some(self.b.facts.decls[id].name);
            self.b.facts.exports.push(Export { name, target: ExportTarget::Own(id), type_only: false, is_kept: false });
        }
        id
    }

    fn container(&mut self, node: Node, owner: Option<DeclId>) -> TermId {
        let path = self.b.path_or_unnamed(owner);
        let scope = self.b.enter(ScopeKind::Type, self.b.span(node));
        self.b.facts.scopes[scope].decl = owner;
        self.b.enter_container(path);
        self.children(node);
        self.b.leave_container();
        self.b.leave();
        self.b.term(Term::Space(path))
    }

    // In `x, var y = pair` only y is new. A comma in a nested expression is not a separator.
    fn variables(&mut self, node: Node) {
        let mut owner = None;
        let mut declares = false;
        let mut constant = false;
        let mut left = true;
        let mut mixed = false;
        let mut written = None;
        for part in node.children(&mut node.walk()).filter(|c| !c.is_extra()) {
            match part.kind() {
                "const" | "var" => {
                    declares = true;
                    constant = part.kind() == "const";
                }
                "," => mixed = true,
                "=" => left = false,
                "identifier" if declares && self.b.text(part) != "_" => {
                    let is_container = part.next_named_sibling().is_some_and(container);
                    let kind = if is_container { DeclKind::Type } else { DeclKind::Variable };
                    let id = self.item(node, part, kind);
                    if self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Block {
                        self.b.facts.decls[id].visible_from = self.b.span(node).end;
                    }
                    owner = Some(id);
                    declares = false;
                }
                "identifier" if left && Some(part) != node.child_by_field_name("type") => {
                    written = Some(self.word(part, Usage::Write));
                    declares = false;
                }
                _ if !left && !mixed && container(part) => {
                    self.container(part, owner);
                }
                _ if part.is_named() => {
                    let context = written.filter(|_| !left && !mixed).unwrap_or_else(Builder::unknown);
                    let value = self.expected(part, context);
                    if Some(part) == node.child_by_field_name("type") {
                        // In a type alias the initializer, not the word 'type', names the container.
                        if constant && self.b.text(part) == "type" {
                            continue;
                        }
                        written = Some(value);
                        // An initializer such as undefined has no named node.
                        if let Some(id) = owner {
                            self.b.facts.decls[id].typing = Typing::Written(value);
                        }
                    } else if let Some(id) = owner.filter(|_| !left && !mixed && written.is_none()) {
                        self.b.facts.decls[id].typing = Typing::Value(value);
                        if constant
                            && matches!(
                                part.kind(),
                                "builtin_type"
                                    | "error_union_type"
                                    | "error_set_declaration"
                                    | "pointer_type"
                                    | "array_type"
                                    | "slice_type"
                                    | "nullable_type"
                            )
                        {
                            self.b.facts.decls[id].flags |= marks::TYPE_VALUE;
                        }
                        match self.b.facts.terms[value] {
                            Term::Name(_) if constant => self.b.facts.decls[id].flags |= marks::CALL_ALIAS,
                            Term::Loaded(import) if constant && self.b.scope() == Builder::module_scope() => {
                                // Publish the dependency under its written name. The constant itself
                                // is the binding, so do not introduce a second one in lexical lookup.
                                let decl = &self.b.facts.decls[id];
                                let (name, span) = (decl.name, decl.span);
                                let import = &mut self.b.facts.imports[import];
                                import.kind = ImportKind::Whole;
                                import.local = Some(name);
                                import.local_span = Some(span);
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn function(&mut self, node: Node) {
        let word = node
            .child_by_field_name("name")
            .filter(|c| node.kind() == "function_declaration" && c.kind() == "identifier");
        let id = word.map(|word| self.item(node, word, DeclKind::Function));
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        self.b.facts.scopes[scope].decl = id;
        let test = node.kind() == "test_declaration";
        if test {
            self.b.facts.scopes[scope].unnamed = Unnamed::Block;
        }
        let result = node.child_by_field_name("type");
        let previous = std::mem::replace(&mut self.result, Builder::unknown());
        let mut signature_type = Builder::unknown();
        let mut signature = Signature::default();
        for part in parts(node).filter(|part| Some(*part) != word) {
            if part.kind() == "parameters" {
                let mut variadic = false;
                for parameter in parts(part) {
                    self.node(parameter);
                    if parameter.child(0).is_some_and(|first| first.kind() == "...") {
                        variadic = true;
                    } else {
                        signature.min_args = signature.min_args.saturating_add(1);
                    }
                }
                signature.max_args = (!variadic).then_some(signature.min_args);
            } else if Some(part) == result {
                signature_type = self.node(part);
                self.result = if matches!(self.b.facts.terms[signature_type], Term::Applied { .. }) {
                    self.payload(signature_type)
                } else {
                    signature_type
                };
            } else if part.kind() == "block" && result.is_some_and(|ty| self.b.text(ty) == "type") {
                // A type factory with one direct return gives its body a fixed identity.
                // A chosen or computed type and the values of comptime parameters stay open.
                let value = first_part(part)
                    .filter(|_| part.named_child_count() == 1)
                    .filter(|stmt| stmt.kind() == "expression_statement")
                    .and_then(first_part)
                    .filter(|expr| expr.kind() == "return_expression")
                    .and_then(first_part)
                    .filter(|ty| container(*ty));
                if let Some(value) = value {
                    let ty = self.container(value, None);
                    signature_type = self.b.term(Term::TypeOf(ty));
                } else {
                    self.node(part);
                }
            } else {
                self.node(part);
            }
        }
        self.result = previous;
        if let Some(id) = id {
            signature.results = self.b.list(&[signature_type]);
            let signature = self.b.facts.signatures.push(signature);
            self.b.facts.decls[id].signature = Some(signature);
        }
        self.b.leave();
    }

    fn typed(&mut self, node: Node) {
        // In a tuple struct the grammar calls the whole type a name, even `[]const u8`.
        let tuple = node.child_by_field_name("type").is_none()
            && node.parent().is_some_and(|owner| owner.kind() == "struct_declaration");
        let name = node.child_by_field_name("name").filter(|part| !tuple && part.kind() == "identifier");
        let mut declared = None;
        if let Some(word) = name {
            if self.b.text(word) == "_" {
                self.word(word, Usage::Write);
            } else {
                let field = node.kind() == "container_field";
                let tag = node.parent().is_some_and(|up| up.kind() == "enum_declaration");
                let mut flags =
                    if field { Flags::MEMBER | Flags::EXPORTED | marks::FIELD } else { Flags::PARAMETER.into() };
                if tag {
                    flags |= Flags::STATIC;
                }
                let id = self.b.declare(word, DeclKind::Variable, flags);
                if tag {
                    let ty = self.b.term(Term::Space(self.b.container()));
                    self.b.facts.decls[id].typing = Typing::Written(ty);
                }
                declared = Some(id);
                if !field {
                    self.b.facts.decls[id].visible_from = self.b.span(node).end;
                }
            }
        }
        for part in parts(node).filter(|part| Some(*part) != name) {
            let value = self.node(part);
            if let Some(id) = declared.filter(|_| Some(part) == node.child_by_field_name("type")) {
                self.b.facts.decls[id].typing = Typing::Written(value);
            }
        }
    }

    fn switch(&mut self, node: Node) {
        let mut parts = parts(node);
        let Some(value) = parts.next() else { return };
        let owner = self.node(value);
        for part in parts {
            if part.kind() == "switch_case" {
                self.arms(part, Some(owner));
            } else {
                self.node(part);
            }
        }
    }

    fn arms(&mut self, node: Node, switched: Option<TermId>) -> TermId {
        let mut inside = false;
        let mut sources = Vec::new();
        let mut before_arrow = switched.is_some();
        let mut captured = false;
        let mut success = Builder::unknown();
        for part in node.children(&mut node.walk()).filter(|c| !c.is_extra()) {
            if inside && matches!(part.kind(), "else" | "else_clause") {
                self.b.leave();
                inside = false;
            }
            if part.kind() == "=>" {
                before_arrow = false;
                if sources.len() != 1 {
                    sources.clear();
                }
            }
            if part.kind() == "payload" {
                self.b.enter(ScopeKind::Block, self.b.span(node));
                inside = true;
                captured = true;
                for (index, word) in parts(part).filter(|p| p.kind() == "identifier").enumerate() {
                    if self.b.text(word) == "_" {
                        self.word(word, Usage::Write);
                    } else {
                        let id = self.b.declare(word, DeclKind::Variable, Flags::default());
                        if let Some(mut value) = sources.get(index).copied() {
                            if word.prev_sibling().is_some_and(|p| p.kind() == "*") {
                                value = self.b.term(Term::Address(value));
                            }
                            self.b.facts.decls[id].typing = Typing::Value(value);
                        }
                    }
                }
            } else if part.is_named() {
                let tag = switched.filter(|_| before_arrow && part.child_by_field_name("object").is_none());
                if let Some((owner, member)) = tag.zip(part.child_by_field_name("member")) {
                    let field = self.b.name_term(member, Place::Member(owner), Usage::Read);
                    sources.push(field);
                    continue;
                }
                let value = self.node(part);
                if captured {
                    continue;
                }
                match node.kind() {
                    "for_statement" | "for_expression" => sources.push(self.element(value)),
                    "catch_expression" if first_part(node) == Some(part) => success = self.payload(value),
                    _ if node.child_by_field_name("condition") == Some(part) => sources.push(self.payload(value)),
                    _ => {}
                }
            }
        }
        if inside {
            self.b.leave();
        }
        success
    }

    fn labeled(&mut self, node: Node, ty: TermId) {
        let depth = self.labels.len();
        for part in parts(node) {
            if part.kind() == "block_label" {
                if let Some(word) = first_part(part) {
                    // Unlike a function-wide jump label, this is a navigable local. Only a jump
                    // can reach its scope, so the ordinary value in `break :x x` stays visible.
                    let scope = self.b.open(ScopeKind::Block, self.b.span(node));
                    let flags = Flags::LOCAL | Flags::OUTLINE_HIDDEN | marks::LABEL;
                    let label = self.b.declare_in(word, DeclKind::Variable, flags, scope, self.b.container());
                    self.labels.push((label, ty));
                }
            } else {
                self.node(part);
            }
        }
        self.labels.truncate(depth);
    }

    fn jump(&mut self, node: Node) -> TermId {
        let Some(word) = first_part(node) else { return Builder::unknown() };
        let id = self.b.add_use(word, Place::Bare, Usage::Read);
        let name = self.b.facts.uses[id].name;
        let found = self.labels.iter().rev().find(|&&(label, _)| self.b.facts.decls[label].name == name);
        let each = &mut self.b.facts.uses[id];
        if let Some(&(label, ty)) = found {
            each.lexical = Lexical::Local(label);
            ty
        } else {
            each.place = Place::Unplaced;
            each.usage = Usage::Perhaps;
            Builder::unknown()
        }
    }
}
