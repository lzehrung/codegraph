//! A module owns items, not its parent's locals. A pattern binds names only after its input,
//! and only on the arm that matched. Uses are emitted in source order, including a guard.

mod imports;
mod macros;

use super::lexical::Chain;
use super::lowering::Lowering;
use super::*;
use tree_sitter::Node;

pub(crate) const NOT_NAMES: &[&str] = &[
    "line_comment",
    "block_comment",
    "doc_comment",
    "escape_sequence",
    "string_literal",
    "raw_string_literal",
    "boolean_literal",
    "char_literal",
    "float_literal",
    "integer_literal",
    "primitive_type",
    "mutable_specifier",
    "visibility_modifier",
    "metavariable",
    "fragment_specifier",
    "shebang",
    "extern_crate_declaration",
];

pub(crate) fn lower(root: Node, b: &mut Builder) {
    Rust {
        b,
        owner: None,
        associated: Flags::default(),
        namespace: String::new(),
        in_fragment: false,
    }
    .body(root);
    // In `let x = x;`, the initializer still reads the previous x. Give the lexical linker
    // the newest binding first, with its start of visibility, then each earlier one.
    for chain in b.bindings.values_mut() {
        if chain.iter().nth(1).is_none() {
            continue;
        }
        let mut all: Vec<_> = chain.iter().collect();
        all.sort_by_key(|binder| {
            std::cmp::Reverse(match binder {
                Binder::Decl(id) => b.facts.decls[*id].visible_from,
                _ => 0,
            })
        });
        *chain = Chain::new(all[0]);
        for binder in all.into_iter().skip(1) {
            chain.add(binder);
        }
    }
}

struct Rust<'b, 's> {
    b: &'b mut Builder<'s>,
    owner: Option<TermId>,
    associated: Flags,
    namespace: String,
    in_fragment: bool,
}

fn field<'a>(node: Node<'a>, key: &str) -> Option<Node<'a>> {
    node.child_by_field_name(key)
}

fn name(node: Node) -> Option<Node> {
    field(node, "name")
}

fn child<'a>(node: Node<'a>, kind: &str) -> Option<Node<'a>> {
    parts(node).find(|part| part.kind() == kind)
}

fn item(kind: &str) -> Option<DeclKind> {
    Some(match kind {
        "function_item" | "function_signature_item" | "macro_definition" => DeclKind::Function,
        "struct_item" | "union_item" | "enum_variant" => DeclKind::Class,
        "trait_item" => DeclKind::Interface,
        "enum_item" => DeclKind::Enum,
        "type_item" | "associated_type" | "type_parameter" | "lifetime_parameter" => DeclKind::Type,
        "mod_item" => DeclKind::Namespace,
        "const_item" | "static_item" | "const_parameter" | "field_declaration" => {
            DeclKind::Variable
        }
        _ => return None,
    })
}

impl<'s> Lowering<'s> for Rust<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        let kind = node.kind();
        if let Some(declaration) = item(kind) {
            self.item(node, declaration);
            return Builder::unknown();
        }
        match kind {
            "impl_item" => self.implementation(node),
            "declaration_list" | "enum_variant_list" | "field_declaration_list" => self.body(node),
            "block"
            | "loop_expression"
            | "match_arm"
            | "for_expression"
            | "while_expression"
            | "if_expression"
            | "closure_expression"
            | "higher_ranked_trait_bound"
            | "for_lifetimes" => self.scope(node),
            "parameter" | "let_declaration" | "let_condition" | "closure_parameters" => {
                self.binding(node)
            }
            "self_parameter" => {
                for part in parts(node) {
                    if part.kind() == "self" {
                        let flags = Flags::PARAMETER | Flags::UNLISTED;
                        let id = self.b.declare(part, DeclKind::Variable, flags);
                        if let Some(owner) = self.owner {
                            self.b.facts.decls[id].typing = Typing::Written(owner);
                        }
                    } else {
                        self.node(part);
                    }
                }
            }
            "label" => {
                if node.parent().is_some_and(|up| {
                    matches!(up.kind(), "break_expression" | "continue_expression")
                }) {
                    self.b.add_use(node, Place::Bare, Usage::Read);
                } else {
                    self.b.declare(node, DeclKind::Variable, Flags::LOCAL);
                }
            }
            "macro_invocation" => self.invocation(node),
            "index_expression" | "try_expression" => {
                let mut operand = None;
                let mut cursor = node.walk();
                for part in node.children(&mut cursor) {
                    if matches!(part.kind(), "[" | "?") {
                        let id = self.b.add_use(part, Place::Unplaced, Usage::Perhaps);
                        // An index can be a second reference to its operand or to Index::index.
                        if let Some(base) = first_part(node).filter(|n| n.kind() == "identifier") {
                            self.b.facts.uses[id].name = self.b.spelled(base).1;
                        }
                    } else if part.is_named() {
                        let value = self.node(part);
                        operand.get_or_insert(value);
                    }
                }
                if let Some(of) = operand {
                    let part = if kind == "try_expression" { Part::Nth(0) } else { Part::Value };
                    return self.b.term(Term::Element { of, part });
                }
            }
            "array_type" => {
                let element = self.content(node);
                self.field(node, "length");
                return self.b.term(Term::Sequence(element));
            }
            "parenthesized_expression" | "bracketed_type" | "unary_expression" => {
                return self.content(node)
            }
            // `impl Trait` hides the concrete implementation. A qualified call may select
            // the implementation rather than the named contract.
            "qualified_type" | "abstract_type" => self.children(node),
            "reference_expression" => {
                return self.field(node, "value").unwrap_or_else(Builder::unknown)
            }
            "reference_type" | "dynamic_type" => {
                let mut ty = Builder::unknown();
                for part in parts(node) {
                    ty = self.node(part);
                }
                return ty;
            }
            "trait_bounds" => {
                let mut bound = None;
                for part in parts(node) {
                    let term = self.node(part);
                    if part.kind() != "lifetime" {
                        bound = Some(if bound.is_some() {
                            Builder::unknown()
                        } else {
                            term
                        });
                    }
                }
                return bound.unwrap_or_else(Builder::unknown);
            }
            "where_predicate" => {
                if let Some(left) = field(node, "left") {
                    self.node(left);
                    if let Some(bound) = self.field(node, "bounds") {
                        if let Some(id) = self.b.bound_here(self.b.text(left)) {
                            let decl = &mut self.b.facts.decls[id];
                            if decl.flags.has(Flags::TYPE_PARAMETER) {
                                decl.typing = Typing::Written(bound);
                            }
                        }
                    }
                }
            }
            "struct_expression" => return self.literal(node),
            "ordered_field_declaration_list" => {
                let mut visibility = None;
                let mut index = 0;
                for part in parts(node) {
                    if part.kind() == "visibility_modifier" {
                        visibility = Some(part);
                        continue;
                    }
                    let start = visibility.take().unwrap_or(part);
                    let slot = self.b.name(&index.to_string());
                    let flags = Flags::MEMBER | Flags::UNLISTED | Flags::OPEN_USES;
                    index += 1;
                    let id = self.b.declare_at(
                        start,
                        slot,
                        DeclKind::Variable,
                        flags,
                        self.b.scope(),
                        self.b.container(),
                    );
                    let uses = self.b.facts.uses.as_mut_slice();
                    let declaration = uses.last_mut().unwrap();
                    declaration.place = Place::Excluded(Exclusion::Description);
                    declaration.span.end = declaration.span.start;
                    let ty = self.node(part);
                    self.b.facts.decls[id].typing = Typing::Written(ty);
                }
            }
            "use_declaration" | "extern_crate_declaration" => self.imports(node),
            "string_literal" | "raw_string_literal" if self.in_fragment => self.captures(node),
            "attribute_item"
            | "inner_attribute_item"
            | "token_tree"
            | "visibility_modifier"
            | "string_literal"
            | "raw_string_literal" => {}
            "type_identifier" | "lifetime" => {
                return self.b.name_term(node, Place::Bare, Usage::Type)
            }
            "identifier" | "self" => return self.b.name_term(node, Place::Bare, Usage::Read),
            "crate" | "super" => return self.b.name_term(node, Place::Bare, Usage::Type),
            "scoped_identifier" | "scoped_type_identifier" => {
                if let Some(head) = field(node, "path") {
                    let base = self.node(head);
                    self.b.set_usage(base, Usage::Type);
                    if let Some(tail) = name(node) {
                        let usage = if kind == "scoped_type_identifier" {
                            Usage::Type
                        } else {
                            Usage::Read
                        };
                        return self.b.name_term(tail, Place::Member(base), usage);
                    }
                }
            }
            "field_expression" => {
                if let (Some(receiver), Some(word)) =
                    (self.field(node, "value"), field(node, "field"))
                {
                    return self.b.name_term(word, Place::Member(receiver), Usage::Read);
                }
            }
            "call_expression" => {
                let callee = self.field(node, "function");
                if let Some(args) = field(node, "arguments") {
                    let values: Vec<_> = parts(args).map(|arg| self.node(arg)).collect();
                    if let Some(callee) = callee {
                        let field_value = field(node, "function").is_some_and(|f| {
                            f.kind() == "parenthesized_expression" &&
                                first_part(f).is_some_and(|inner| inner.kind() == "field_expression")
                        });
                        if !field_value {
                            self.b.set_usage(callee, Usage::Call(count(values.len())));
                        }
                        let args = self.b.list(&values);
                        return self.b.term(Term::Call { callee, args });
                    }
                }
            }
            "generic_type" | "generic_function" | "generic_type_with_turbofish" => {
                let head = self.content(node);
                return self.applied(field(node, "type_arguments"), head);
            }
            _ => self.children(node),
        }
        Builder::unknown()
    }
}

impl Rust<'_, '_> {
    fn opaque(&mut self, node: Node) {
        for part in parts(node) {
            match part.kind() {
                "identifier" | "type_identifier" | "field_identifier" | "crate" | "super" | "self" => {
                    self.b.add_use(part, Place::Unplaced, Usage::Perhaps);
                }
                "string_literal" | "raw_string_literal" => self.captures(part),
                _ if part.named_child_count() != 0 => self.opaque(part),
                _ => {}
            }
        }
    }

    fn body(&mut self, node: Node) {
        let mut unknown = false;
        for part in node.named_children(&mut node.walk()) {
            if part.is_extra() {
                // A doc link is a possible read, not an unknown declaration in the surrounding scope.
                for doc in parts(part).filter(|part| part.kind() == "doc_comment") {
                    let text = self.b.text(doc);
                    if text.contains('[') {
                        for word in spelling::words(text) {
                            let name = self.b.name(&text[word.clone()]);
                            let span = self.b.byte_span(
                                &(doc.start_byte() + word.start..doc.start_byte() + word.end),
                            );
                            self.b.push_use(name, span, Place::Unplaced, Usage::Perhaps);
                        }
                    }
                }
            } else if part.kind() == "attribute_item" {
                if let Some(attr) = first_part(part) {
                    let directive = first_part(attr).map(|word| self.b.text(word));
                    let Some(args) = field(attr, "arguments") else { continue };
                    let mut tokens = parts(args);
                    let known = matches!(
                        tokens.next().map(|word| self.b.text(word)),
                        Some("test" | "unix")
                    ) && tokens.next().is_none();
                    // A conditional derive can add implementations, not remove the annotated item.
                    let derives = || {
                        let tail = args.named_child_count().saturating_sub(2) as u32;
                        args.named_child(tail).is_some_and(|word| self.b.text(word) == "derive")
                            && args.named_child(tail + 1).is_some_and(|part| part.kind() == "token_tree")
                            && args.children(&mut args.walk()).filter(|part| part.kind() == ",").count() == 1
                    };
                    unknown |= directive == Some("cfg_attr") && !derives() || directive == Some("cfg") && !known;
                }
            } else if !std::mem::take(&mut unknown) {
                let before = self.b.facts.imports.len();
                self.node(part);
                if part.kind() == "use_declaration" && self.b.facts.imports.len() == before {
                    // A clause without a target can have introduced names not written here.
                    let scope = self.b.scope();
                    if self.b.facts.scopes[scope].kind == ScopeKind::Block {
                        self.b.facts.scopes[scope].opening = Some(Opening::Unsaid);
                    }
                }
            } else if part.kind() == "expression_statement" {
                // Its names can be references, but do not declare anything in this scope.
                self.opaque(part);
            } else if part.kind() == "function_item" {
                // Keep the conditional function's name open. Its body has its own scope.
                if let Some(body) = field(part, "body") {
                    self.opaque(body);
                }
            }
        }
    }

    fn scope(&mut self, node: Node) {
        let kind = if node.kind() == "closure_expression" {
            ScopeKind::Function
        } else {
            ScopeKind::Block
        };
        let scope = self.b.enter(kind, self.b.span(node));
        if kind == ScopeKind::Function {
            self.b.facts.scopes[scope].unnamed = Unnamed::Lambda;
        }
        if node.kind() == "block" {
            self.body(node);
        } else {
            let pattern = field(node, "pattern");
            let mut binding = None;
            for part in parts(node) {
                if Some(part) == field(node, "alternative") {
                    self.b.leave();
                    self.node(part);
                    return;
                }
                if Some(part) == pattern {
                    let start = if node.kind() == "match_arm" {
                        first_part(part).map(|p| self.b.span(p).end)
                    } else {
                        field(node, "body").map(|p| self.b.span(p).start)
                    };
                    let first = self.b.facts.decls.len();
                    self.pattern(
                        part,
                        start.unwrap_or(self.b.span(part).end),
                        Flags::default(),
                    );
                    if node.kind() == "for_expression" && part.kind() == "identifier" && self.b.facts.decls.len() > first {
                        binding = Some(DeclId::new(first));
                    }
                } else {
                    let of = self.node(part);
                    if let Some(id) = binding.filter(|_| Some(part) == field(node, "value")) {
                        let term = self.b.term(Term::Element { of, part: Part::Each });
                        self.b.facts.decls[id].typing = Typing::Value(term);
                    }
                }
            }
        }
        self.b.leave();
    }

    fn literal(&mut self, node: Node) -> TermId {
        let ty = self.field(node, "name").unwrap_or_else(Builder::unknown);
        for part in field(node, "body").into_iter().flat_map(parts) {
            match part.kind() {
                "field_initializer" => {
                    self.b
                        .add_name(field(part, "field"), Place::Key(ty), Usage::Read);
                    self.field(part, "value");
                }
                "shorthand_field_initializer" => {
                    if let Some(word) = first_part(part) {
                        self.b.add_use(word, Place::Bare, Usage::Read);
                        self.b.add_use(word, Place::Key(ty), Usage::Read);
                    }
                }
                _ => self.children(part),
            }
        }
        self.b.term(Term::Cast(ty))
    }

    fn binding(&mut self, node: Node) {
        let parameter = matches!(node.kind(), "parameter" | "closure_parameters");
        let flags = if parameter {
            Flags::PARAMETER
        } else {
            Flags::default()
        };
        let from = self.b.span(node).end;
        let mut local = None;
        let mut payload = None;
        for part in parts(node) {
            let closure = node.kind() == "closure_parameters" && part.kind() != "parameter";
            if closure || Some(part) == field(node, "pattern") {
                let first = self.b.facts.decls.len();
                self.pattern(part, from, flags);
                if part.kind() == "identifier" && self.b.facts.decls.len() > first {
                    local = Some(DeclId::new(first));
                } else if part.kind() == "tuple_struct_pattern" && self.b.facts.decls.len() == first + 1 {
                    if parts(part).nth(1).is_some_and(|value| value.kind() == "identifier") {
                        let variant = field(part, "type").map(|name| self.b.text(name));
                        let slot = match variant {
                            Some("Some" | "Ok") => Some(0),
                            Some("Err") => Some(1),
                            _ => None,
                        };
                        payload = slot.map(|slot| (DeclId::new(first), slot));
                    }
                }
            } else {
                let term = self.node(part);
                if let Some((id, slot)) = payload.filter(|_| Some(part) == field(node, "value")) {
                    let value = self.b.term(Term::Element { of: term, part: Part::Nth(slot) });
                    self.b.facts.decls[id].typing = Typing::Value(value);
                }
                if let Some(id) = local {
                    let decl = &mut self.b.facts.decls[id];
                    if Some(part) == field(node, "type") {
                        decl.typing = Typing::Written(term);
                    } else if Some(part) == field(node, "value") && decl.typing == Typing::Unknown {
                        decl.typing = Typing::Value(term);
                    }
                }
            }
        }
    }

    fn pattern(&mut self, node: Node, from: u32, flags: Flags) {
        match node.kind() {
            "identifier" | "shorthand_field_identifier" => {
                let word = self.b.text(node);
                if !flags.has(Flags::PARAMETER) && word.chars().next().is_some_and(char::is_uppercase)
                    || self
                        .b
                        .bound_here(word)
                        .is_some_and(|d| self.b.facts.decls[d].flags.has(Flags::STATIC))
                {
                    self.node(node);
                } else {
                    let decl = self.b.declare(node, DeclKind::Variable, flags);
                    self.b.facts.decls[decl].visible_from = from;
                }
            }
            "struct_pattern" => {
                let ty = self.field(node, "type").unwrap_or_else(Builder::unknown);
                for slot in parts(node).filter(|part| part.kind() == "field_pattern") {
                    if let Some(word) = name(slot) {
                        if word.kind() == "shorthand_field_identifier" {
                            self.pattern(word, from, flags);
                        }
                        self.b.add_use(word, Place::Key(ty), Usage::Read);
                    }
                    if let Some(pattern) = field(slot, "pattern") {
                        self.pattern(pattern, from, flags);
                    }
                }
            }
            "scoped_identifier" | "range_pattern" | "macro_invocation" => {
                self.node(node);
            }
            "or_pattern" => {
                // The same binding must be made on both sides. Read the constructors
                // without inventing either of the two bindings as a unique declaration.
                for part in parts(node) {
                    match part.kind() {
                        "or_pattern" => self.pattern(part, from, flags),
                        "scoped_identifier" => { self.node(part); }
                        _ => { self.field(part, "type"); }
                    }
                }
            }
            _ => {
                for part in parts(node) {
                    if Some(part) == field(node, "type") || Some(part) == field(node, "condition") {
                        self.node(part);
                    } else {
                        self.pattern(part, from, flags);
                    }
                }
            }
        }
    }

    fn item(&mut self, node: Node, kind: DeclKind) {
        let Some(word) = name(node) else { return };
        let syntax = node.kind();
        let visibility = child(node, "visibility_modifier");
        if let Some(visibility) = visibility {
            if let Some(root) = child(visibility, "crate") {
                self.node(root);
            }
        }
        if kind == DeclKind::Namespace && field(node, "body").is_none() {
            self.module(node, word);
            return;
        }
        let parameter = syntax.ends_with("_parameter");
        let mut flags = if parameter {
            Flags::LOCAL
        } else {
            self.associated
        };
        if syntax == "type_parameter" {
            flags |= Flags::TYPE_PARAMETER;
        }
        if matches!(syntax, "const_item" | "static_item") {
            flags |= Flags::STATIC;
        }
        if syntax == "field_declaration" {
            flags |= Flags::STRUCTURAL;
        } else if visibility.is_some_and(|v| self.b.text(v) == "pub") {
            flags |= Flags::EXPORTED;
        }
        if syntax == "type_item" {
            flags |= Flags::ALIAS;
        }
        if kind == DeclKind::Function && flags.has(Flags::MEMBER) {
            flags |= Flags::METHOD;
        }
        let id = self.b.declare(word, kind, flags);
        let decl = &mut self.b.facts.decls[id];
        if syntax == "macro_definition" {
            decl.meaning = Meaning::NAMESPACE;
            decl.visible_from = decl.span.end;
            return;
        }
        let named_fields = field(node, "body").is_some_and(|body| body.kind() == "field_declaration_list");
        if named_fields || matches!(kind, DeclKind::Namespace | DeclKind::Enum) {
            decl.meaning = Meaning::TYPE;
        }
        let path = decl.path;
        if flags.has(Flags::EXPORTED) && !decl.flags.has(Flags::LOCAL) {
            let name = Some(decl.name);
            let target = ExportTarget::Own(id);
            self.b.facts.exports.push(Export { name, target, type_only: false, is_kept: false });
        }
        let scope_kind = match kind {
            DeclKind::Function => ScopeKind::Function,
            DeclKind::Namespace => ScopeKind::Namespace,
            _ => ScopeKind::Type,
        };
        let scope = self.b.enter(scope_kind, self.b.span(node));
        self.b.facts.scopes[scope].decl = Some(id);
        self.b.enter_value(path);
        let parent = self.namespace.len();
        if kind == DeclKind::Namespace {
            self.b.facts.decls[id].flags |= Flags::OPEN_USES;
            self.b.bindings.insert((scope, Name::new("self")), Chain::new(Binder::Decl(id)));
            let enclosing = self.b.facts.decls[id].scope;
            if let Some(outer) = self.b.facts.scopes[enclosing].decl.filter(|_| parent != 0) {
                self.b.bindings.insert((scope, Name::new("super")), Chain::new(Binder::Decl(outer)));
            }
            self.namespace
                .push_str(self.b.facts.text(self.b.facts.decls[id].name));
            self.namespace.push_str("::");
        }
        let old = (self.owner, self.associated);
        self.associated = Flags::default();
        if matches!(kind, DeclKind::Class | DeclKind::Interface | DeclKind::Enum) {
            // `Self` references have a different spelling and cannot be counted by the name index.
            self.b.facts.decls[id].flags |= Flags::OPEN_USES;
            let key = (scope, Name::new("Self"));
            self.b.bindings.insert(key, Chain::new(Binder::Decl(id)));
            self.owner = Some(self.b.term(Term::This {
                class: path,
                instance: true,
            }));
            self.associated = Flags::MEMBER;
            if kind == DeclKind::Interface {
                self.associated |= Flags::OPEN_USES;
            }
        }
        let mut result = None;
        for part in parts(node).filter(|p| p.start_byte() >= word.end_byte()) {
            let term = self.node(part);
            if Some(part) == field(node, "return_type") {
                // A method returning Self keeps the written receiver, even across files where
                // the impl's local Self binding is not part of the public name table.
                let written = self.b.text(part) == "Self" && flags.has(Flags::METHOD);
                result = Some(if written {
                    self.owner.unwrap_or(term)
                } else {
                    term
                });
            }
            if Some(part) == field(node, "type") || Some(part) == field(node, "bounds") {
                self.b.facts.decls[id].typing = Typing::Written(term);
            }
        }
        if kind == DeclKind::Function {
            let results = self.b.list(result.as_slice());
            let receiver = self.owner.filter(|_| flags.has(Flags::METHOD));
            let signature = self.b.facts.signatures.push(Signature {
                receiver,
                results,
                ..Signature::default()
            });
            self.b.facts.decls[id].signature = Some(signature);
        }
        (self.owner, self.associated) = old;
        self.b.leave_container();
        self.b.leave();
        if kind == DeclKind::Namespace {
            self.namespace.truncate(parent);
            self.b.facts.scopes[scope].parent = None;
        }
    }

    fn implementation(&mut self, node: Node) {
        let scope = self.b.enter(ScopeKind::Type, self.b.span(node));
        let old = (self.owner, self.associated);
        self.field(node, "type_parameters");
        let contract = self.field(node, "trait");
        if let Some(ty) = field(node, "type") {
            let written = self.b.span(ty);
            let mut ty = ty;
            while ty.kind() == "reference_type" {
                let Some(inner) = field(ty, "type") else {
                    break;
                };
                for part in parts(ty).take_while(|part| *part != inner) {
                    self.node(part);
                }
                ty = inner;
            }
            let word = if ty.kind() == "generic_type" {
                first_part(ty).unwrap_or(ty)
            } else {
                ty
            };
            let term = self.node(word);
            self.owner = Some(term);
            let alias = self.b.name("Self");
            let flags = Flags::UNLISTED | Flags::ALIAS | Flags::LOCAL | Flags::OPEN_USES;
            let decl = self.b.declare_at(
                word,
                alias,
                DeclKind::Type,
                flags,
                scope,
                self.b.container(),
            );
            // The implicit name points at the whole written type, including a reference prefix.
            self.b.facts.decls[decl].span = written;
            let hidden = self.b.facts.uses.as_mut_slice().last_mut().unwrap();
            hidden.place = Place::Excluded(Exclusion::Description);
            hidden.span.start = hidden.span.end;
            self.b.facts.decls[decl].typing = Typing::Written(term);
            if ty != word {
                // A concrete argument restricts this block to a specialization. The owner's
                // name alone no longer proves that any member of it is applicable.
                let mut args = field(ty, "type_arguments").into_iter().flat_map(parts);
                if args.any(|arg| arg.kind() != "lifetime" && self.b.bound_here(self.b.text(arg)).is_none()) {
                    self.owner = None;
                }
                self.field(ty, "type_arguments");
            }
        }
        if let Some(clause) = child(node, "where_clause") {
            self.node(clause);
        }
        let path = self.b.unnamed_path();
        if let Some(owner) = self.owner {
            self.b.base(path, BaseKind::Adds, owner, None);
            if let Some(contract) = contract {
                self.b.base(path, BaseKind::Implements, contract, None);
            }
        }
        self.b.enter_value(path);
        self.associated = Flags::MEMBER;
        if field(node, "trait").is_some() {
            self.associated |= Flags::OPEN_USES;
        }
        self.field(node, "body");
        self.b.leave_container();
        self.b.leave();
        (self.owner, self.associated) = old;
    }
}
