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
        match_input: None,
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
    match_input: Option<TermId>,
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

    fn type_argument(&mut self, node: Node) -> TermId {
        // Rust parses a bare const argument as a type identifier. Prefer
        // a type, as Rust does, but keep a declared constant in its absence.
        if node.kind() == "type_identifier" {
            let text = self.b.text(node);
            let constant = self.b.declaring_scope(text).is_some_and(|scope| {
                let mut bindings = self.b.bindings[&(scope, Name::new(text))].iter();
                matches!((bindings.next(), bindings.next()), (Some(Binder::Decl(id)), None)
                    if self.b.facts.decls[id].flags.has(Flags::STATIC))
            });
            if constant {
                return self.b.name_term(node, Place::Bare, Usage::Read);
            }
        }
        self.node(node)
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
            "match_expression" => {
                let previous = self.match_input;
                self.match_input = self.field(node, "value");
                self.field(node, "body");
                self.match_input = previous;
            }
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
            "qualified_type" => {
                let receiver = self.field(node, "type");
                let contract = self.field(node, "alias");
                if let (Some(owner), Some(value)) = (contract, receiver) {
                    return self.b.term(Term::Dispatch(owner, value));
                }
            }
            "abstract_type" if node.parent().is_some_and(|up| up.kind() == "parameter") => {
                return self.field(node, "trait").unwrap_or_else(Builder::unknown)
            }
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
            "type_identifier" | "lifetime" | "identifier" if self.b.text(node) == "Self" => {
                    // A type can be spelled Self inside its body. Those reads
                    // have no entry under the ordinary name in the use index.
                    if let Some(scope) = self.b.declaring_scope("Self") {
                        if let Some(id) = self.b.facts.scopes[scope].decl {
                            self.b.facts.decls[id].flags |= Flags::OPEN_USES;
                        }
                    }
                return self.b.name_term(node, Place::Bare, Usage::Type)
            }
            "type_identifier" | "lifetime" => return self.b.name_term(node, Place::Bare, Usage::Type),
            "identifier" | "self" => return self.b.name_term(node, Place::Bare, Usage::Read),
            "crate" | "super" => return self.b.name_term(node, Place::Bare, Usage::Type),
            "scoped_identifier" | "scoped_type_identifier" => {
                if let Some(head) = field(node, "path") {
                    // The grammar calls `str` an identifier in `str::to_owned`.
                    // A module of that name in a glob does not prove a reference.
                    let primitive = head.kind() == "identifier" && matches!(self.b.text(head),
                        "str" | "bool" | "char" | "f32" | "f64" | "u8" | "u16" | "u32" | "u64" | "u128"
                        | "usize" | "i8" | "i16" | "i32" | "i64" | "i128" | "isize");
                    let base = if primitive {
                        self.b.name_term(head, Place::Unplaced, Usage::Perhaps)
                    } else {
                        let base = self.node(head);
                        self.b.set_usage(base, Usage::Type);
                        base
                    };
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
                    let first = self.b.facts.decls.len();
                    let values: Vec<_> = parts(args).map(|arg| self.node(arg)).collect();
                    if let Some(callee) = callee {
                        if values.len() == 1 && self.b.facts.decls.len() > first {
                            self.iterator_binding(callee, args, DeclId::new(first));
                        }
                        let field_value = field(node, "function").is_some_and(|f| {
                            f.kind() == "parenthesized_expression" &&
                                first_part(f).is_some_and(|inner| inner.kind() == "field_expression")
                        });
                        if !field_value {
                            self.b.set_usage(callee, Usage::Call(count(values.len())));
                            // In `Trait::method(&x)`, the first argument supplies Self. A
                            // written `<Type as Trait>` already supplied it above.
                            if field(node, "function").is_some_and(|f| f.kind() == "scoped_identifier") {
                                if let (Term::Name(id), Some(&value)) = (self.b.facts.terms[callee], values.first()) {
                                    if let Place::Member(owner) = self.b.facts.uses[id].place {
                                        if !matches!(self.b.facts.terms[owner], Term::Dispatch(..)) {
                                            let of = self.b.term(Term::Dispatch(owner, value));
                                            self.b.facts.uses[id].place = Place::Member(of);
                                        }
                                    }
                                }
                            }
                        }
                        let args = self.b.list(&values);
                        return self.b.term(Term::Call { callee, args });
                    }
                }
            }
            "type_binding" => {
                // In `Iterator<Item = Item>` only the right side names a lexical type.
                self.b.add_name(name(node), Place::Unplaced, Usage::Perhaps);
                self.field(node, "type");
            }
            "type_arguments" => {
                for argument in parts(node) {
                    self.type_argument(argument);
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
        self.unplaced(node, Usage::Perhaps);
    }

    fn unplaced(&mut self, node: Node, usage: Usage) {
        match node.kind() {
            "identifier" | "type_identifier" | "field_identifier" | "shorthand_field_identifier" | "crate" | "super" | "self" => {
                self.b.add_use(node, Place::Unplaced, usage);
            }
            "string_literal" | "raw_string_literal" => self.captures(node),
            _ => for part in parts(node) { self.unplaced(part, usage); },
        }
    }

    // A link or a doctest can mention an item without an editable Rust token.
    fn doc(&mut self, node: Node, fenced: &mut bool) {
        let text = self.b.text(node);
        let fence = text.contains("```") || text.contains("~~~");
        let indented = || text.lines().any(|line| line.starts_with("    ") || line.starts_with('\t'));
        if *fenced || fence || text.contains('[') || indented() {
            for word in spelling::words(text) {
                let name = self.b.name(&text[word.clone()]);
                let span = self.b.byte_span(&(node.start_byte() + word.start..node.start_byte() + word.end));
                self.b.push_use(name, span, Place::Unplaced, Usage::Perhaps);
            }
        }
        if fence {
            *fenced ^= (text.matches("```").count() + text.matches("~~~").count()) % 2 != 0;
        }
    }

    // A conditional derive can add implementations, not remove the annotated item.
    fn conditional_derive<'a>(&self, args: Node<'a>) -> Option<Node<'a>> {
        let tail = args.named_child_count().checked_sub(2)? as u32;
        if self.b.text(args.named_child(tail)?) != "derive" { return None; }
        let list = args.named_child(tail + 1)?;
        let only = args.children(&mut args.walk()).filter(|part| part.kind() == ",").count() == 1;
        (only && list.kind() == "token_tree").then_some(list)
    }

    fn body(&mut self, node: Node) {
        let mut unknown = false;
        let mut fenced = false;
        for part in node.named_children(&mut node.walk()) {
            if part.is_extra() {
                for doc in parts(part).filter(|part| part.kind() == "doc_comment") {
                    self.doc(doc, &mut fenced);
                }
            } else if matches!(part.kind(), "attribute_item" | "inner_attribute_item") {
                if let Some(attr) = first_part(part) {
                    let directive = first_part(attr).map(|word| self.b.text(word));
                    if directive == Some("doc") {
                        if let Some(value) = field(attr, "value") { self.doc(value, &mut fenced); }
                    }
                    let Some(args) = field(attr, "arguments") else { continue };
                    let mut tokens = parts(args);
                    let known = matches!(
                        tokens.next().map(|word| self.b.text(word)),
                        Some("test")
                    ) && tokens.next().is_none();
                    let conditional = directive == Some("cfg_attr") && parts(args).any(|p| matches!(self.b.text(p), "cfg" | "path"));
                    unknown |= conditional
                        || directive == Some("cfg") && !known;
                }
            } else if !std::mem::take(&mut unknown) {
                fenced = false;
                let before = self.b.facts.imports.len();
                self.node(part);
                if part.kind() == "use_declaration" && self.b.facts.imports.len() == before {
                    // A clause without a target can have introduced names not written here.
                    let scope = self.b.scope();
                    if self.b.facts.scopes[scope].kind == ScopeKind::Block {
                        self.b.facts.scopes[scope].opening = Some(Opening::Unsaid);
                    }
                }
            } else if part.kind() == "let_declaration" {
                // The initializer reads the enclosing scope either way. The binding
                // may hide an earlier one, but only when the condition holds.
                if let Some(pattern) = field(part, "pattern") {
                    self.unplaced(pattern, Usage::Read);
                }
                self.field(part, "type");
                self.field(part, "value");
            } else if part.kind() == "expression_statement" {
                // An alternative block can introduce an entirely different set
                // of bindings. Do not pick one configuration for the caller.
                if child(part, "block").is_some() {
                    self.opaque(part);
                } else {
                    self.node(part);
                }
            } else if part.kind() == "impl_item" {
                let path = self.b.unnamed_path();
                self.b.enter_value(path);
                let mut flags = Flags::MEMBER;
                if let Some(contract) = self.field(part, "trait") {
                    self.b.base(path, BaseKind::Implements, contract, None);
                    flags |= Flags::OVERRIDABLE;
                }
                if let Some(body) = field(part, "body") {
                    for member in parts(body) { self.conditional(member, flags); }
                }
                self.b.leave_container();
            } else {
                self.conditional(part, self.associated);
            }
        }
    }

    // An outline can show alternatives without admitting any as a lexical
    // binding or publishing a member to another file.
    fn conditional(&mut self, node: Node, flags: Flags) {
        let (Some(kind), Some(word)) = (item(node.kind()), name(node)) else { return };
        let scope = self.b.open(ScopeKind::Type, self.b.span(node));
        let flags = flags | Flags::CONDITIONAL | Flags::REPLACED | Flags::OPEN_USES;
        let id = self.b.declare_in(word, kind, flags, scope, self.b.container());
        if node.kind() == "function_item" {
            if field(node, "parameters").and_then(|p| child(p, "self_parameter")).is_some() {
                // No active implementation is known to supply this receiver.
                if let Some(block) = field(node, "body") { self.opaque(block); }
                return;
            }
            let body = self.b.enter(ScopeKind::Function, self.b.span(node));
            self.b.facts.scopes[body].opening = None;
            self.b.facts.scopes[body].decl = Some(id);
            self.b.enter_value(self.b.facts.decls[id].path);
            for part in parts(node).filter(|p| p.start_byte() >= word.end_byte()) {
                self.node(part);
            }
            self.b.leave_container();
            self.b.leave();
        }
    }

    // Only the direct, single-parameter callback receives the element. Resolving
    // the receiver still has to establish that it is a standard sequence.
    fn iterator_binding(&mut self, callee: TermId, args: Node, id: DeclId) {
        let Term::Name(word) = self.b.facts.terms[callee] else { return };
        let method = &self.b.facts.uses[word];
        let Place::Member(of) = method.place else { return };
        if !matches!(self.b.facts.text(method.name), "map" | "filter" | "find" | "any" | "all" | "for_each" | "position") {
            return;
        }
        let Some(closure) = first_part(args).filter(|n| n.kind() == "closure_expression") else { return };
        let Some(params) = child(closure, "closure_parameters") else { return };
        let mut bindings = parts(params);
        let Some(one) = bindings.next().filter(|n| n.kind() == "identifier") else { return };
        if bindings.next().is_none() && self.b.facts.decls[id].span == self.b.span(one) {
            self.element_binding(id, of, Part::Each);
        }
    }

    fn element_binding(&mut self, id: DeclId, of: TermId, part: Part) {
        let value = self.b.term(Term::Element { of, part });
        self.b.facts.decls[id].typing = Typing::Value(value);
    }

    fn payload(&self, part: Node, first: usize) -> Option<(DeclId, Part)> {
        if part.kind() != "tuple_struct_pattern" || self.b.facts.decls.len() != first + 1 {
            return None;
        }
        parts(part).nth(1).filter(|value| value.kind() == "identifier")?;
        let index = match self.b.text(field(part, "type")?) {
            "Some" | "Ok" => 0,
            "Err" => 1,
            _ => return None,
        };
        Some((DeclId::new(first), Part::Nth(index)))
    }

    fn scope(&mut self, node: Node) {
        let kind = if node.kind() == "closure_expression" {
            ScopeKind::Function
        } else {
            ScopeKind::Block
        };
        let scope = self.b.enter(kind, self.b.span(node));
        if kind == ScopeKind::Function {
            self.b.facts.scopes[scope].opening = None;
            self.b.facts.scopes[scope].unnamed = Unnamed::Closure;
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
                    if node.kind() == "match_arm" {
                        let binding = first_part(part).and_then(|pattern| self.payload(pattern, first));
                        if let (Some((id, slot)), Some(value)) = (binding, self.match_input) {
                            self.element_binding(id, value, slot);
                        }
                    }
                    if node.kind() == "for_expression" && part.kind() == "identifier" && self.b.facts.decls.len() > first {
                        binding = Some(DeclId::new(first));
                    }
                } else {
                    let of = self.node(part);
                    if let Some(id) = binding.filter(|_| Some(part) == field(node, "value")) {
                        self.element_binding(id, of, Part::Each);
                    }
                }
            }
        }
        self.b.leave();
    }

    fn literal(&mut self, node: Node) -> TermId {
        let ty = self.field(node, "name").unwrap_or_else(Builder::unknown);
        self.b.set_usage(ty, Usage::Literal);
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
                } else {
                    payload = self.payload(part, first);
                }
            } else {
                let term = self.node(part);
                if let Some((id, slot)) = payload.filter(|_| Some(part) == field(node, "value")) {
                    self.element_binding(id, term, slot);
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
                let previous = self.b.bound_here(word);
                if word.chars().next().is_some_and(char::is_uppercase)
                    || previous.is_some_and(|d| self.b.facts.decls[d].flags.has(Flags::STATIC))
                {
                    self.node(node);
                } else if let Some(id) = previous.filter(|&id| self.b.facts.decls[id].visible_from == from) {
                    // Alternatives in a single pattern bind the same variables.
                    let site = self.b.add_use(node, Place::Bare, Usage::Write);
                    self.b.facts.uses[site].lexical = Lexical::Local(id);
                    self.b.facts.decls[id].flags |= flags;
                } else {
                    let decl = self.b.declare(node, DeclKind::Variable, flags);
                    self.b.facts.decls[decl].visible_from = from;
                }
            }
            "struct_pattern" => {
                let ty = self.field(node, "type").unwrap_or_else(Builder::unknown);
                for slot in parts(node).filter(|part| part.kind() == "field_pattern") {
                    if let Some(word) = name(slot) {
                        // A pattern reads an existing member. It does not declare a
                        // second property under the literal key alongside the binding.
                        let receiver = self.b.term(Term::Cast(ty));
                        self.b.add_use(word, Place::Member(receiver), Usage::Read);
                        if word.kind() == "shorthand_field_identifier" {
                            // Expanding just the token cannot move a leading ref or mut.
                            let marked = slot.start_byte() != word.start_byte();
                            self.pattern(word, from, if marked { flags | Flags::PREFIXED } else { flags });
                        }
                    }
                    if let Some(pattern) = field(slot, "pattern") {
                        self.pattern(pattern, from, flags);
                    }
                }
            }
            "scoped_identifier" | "range_pattern" | "macro_invocation" => {
                self.node(node);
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

    // A data format or arbitrary derive can depend on the old spelling.
    fn observability(&self, mut node: Node) -> Flags {
        let foreign = || node.parent().and_then(|list| list.parent()).is_some_and(|parent| parent.kind() == "foreign_mod_item");
        if child(node, "function_modifiers").and_then(|mods| child(mods, "extern_modifier")).is_some() || foreign() {
            return Flags::OBSERVABLE;
        }
        while let Some(previous) = node.prev_named_sibling() {
            node = previous;
            if node.is_extra() { continue; }
            if node.kind() != "attribute_item" { break; }
            let Some(attr) = first_part(node) else { continue };
            let Some(key) = first_part(attr) else { continue };
            let derives = match self.b.text(key) {
                "derive" => field(attr, "arguments"),
                "cfg_attr" => field(attr, "arguments").and_then(|args| self.conditional_derive(args)),
                "no_mangle" | "export_name" | "unsafe" | "proc_macro" => return Flags::OBSERVABLE,
                _ => continue,
            };
            let Some(derives) = derives else { return Flags::OBSERVABLE };
            for name in parts(derives) {
                match self.b.text(name) {
                    "Debug" | "Clone" | "Copy" | "Default" | "PartialEq" | "Eq" | "PartialOrd" | "Ord" | "Hash" => {}
                    _ => return Flags::OBSERVABLE,
                }
            }
        }
        Flags::default()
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
        if matches!(syntax, "const_item" | "static_item" | "const_parameter") {
            flags |= Flags::STATIC;
        }
        if syntax == "field_declaration" {
            flags |= Flags::STRUCTURAL;
        }
        // Restricted exports still participate in collisions through re-exports.
        if let Some(access) = visibility {
            flags |= if child(access, "self").is_some() { Flags::IMPLICIT_PRIVATE } else { Flags::EXPORTED };
        }
        if syntax == "type_item" {
            flags |= Flags::ALIAS;
        }
        if kind == DeclKind::Function && flags.has(Flags::MEMBER) {
            flags |= Flags::METHOD;
        }
        if kind == DeclKind::Interface { flags |= Flags::LIST_CLASS; }
        if syntax == "enum_variant" { flags |= Flags::LIST_VARIABLE; }
        if field(node, "body").is_some_and(|body| body.kind() == "ordered_field_declaration_list") {
            flags |= Flags::CALLABLE;
        }
        flags |= self.observability(node);
        // Associated types can be projected through a bound without naming the
        // owner; an operator need not spell the trait method at all.
        if flags.has(Flags::OVERRIDABLE) {
            let operator = matches!(self.b.text(word),
                "deref" | "deref_mut" | "index" | "index_mut" | "not" | "neg"
                | "add" | "sub" | "mul" | "div" | "rem" | "bitand" | "bitor" | "bitxor" | "shl" | "shr"
                | "add_assign" | "sub_assign" | "mul_assign" | "div_assign" | "rem_assign"
                | "bitand_assign" | "bitor_assign" | "bitxor_assign" | "shl_assign" | "shr_assign");
            if kind == DeclKind::Type || operator { flags |= Flags::OPEN_USES; }
        }
        let id = self.b.declare(word, kind, flags);
        let in_module = self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Namespace;
        let decl = &mut self.b.facts.decls[id];
        // Even a module declared in a block has members reached through its
        // path. The module's own path is already unique to this block.
        if in_module && decl.flags.has(Flags::LOCAL) && !parameter {
            decl.flags.remove(Flags::LOCAL);
            decl.flags |= Flags::EXPORTED;
        }
        if syntax == "macro_definition" {
            decl.meaning = Meaning::NAMESPACE;
            decl.visible_from = decl.span.end;
            // A body can refer to a name, but its tokens cannot shadow a binding
            // in this scope until there is an expansion here.
            for rule in parts(node).filter(|part| part.kind() == "macro_rule") {
                self.opaque(rule);
            }
            return;
        }
        let named_fields = field(node, "body").is_some_and(|body| body.kind() == "field_declaration_list");
        if named_fields || matches!(kind, DeclKind::Namespace | DeclKind::Enum) {
            decl.meaning = Meaning::TYPE;
        }
        let path = decl.path;
        // A variant has the visibility of its enum.
        let variant = syntax == "enum_variant" && node.parent().and_then(|list| list.parent())
            .is_some_and(|owner| child(owner, "visibility_modifier").is_some());
        let listed = variant || flags.has(Flags::EXPORTED);
        if listed && !decl.flags.has(Flags::LOCAL | Flags::STRUCTURAL) {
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
        // A variant imported by a glob can be a bare name, but a function
        // does not implicitly open the members of an enclosing type.
        self.b.facts.scopes[scope].opening = None;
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
            let key = (scope, Name::new("Self"));
            self.b.bindings.insert(key, Chain::new(Binder::Decl(id)));
            self.owner = Some(self.b.term(Term::This {
                class: path,
                instance: true,
            }));
            self.associated = Flags::MEMBER;
            if flags.has(Flags::OBSERVABLE) { self.associated |= Flags::OBSERVABLE; }
            if kind != DeclKind::Class && flags.has(Flags::EXPORTED) { self.associated |= Flags::EXPORTED; }
            if kind == DeclKind::Interface {
                self.associated |= Flags::OVERRIDABLE;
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
            let params = field(node, "parameters").into_iter().flat_map(parts);
            let arity = count(params.filter(|p| p.kind() == "parameter").count());
            let variadic = field(node, "parameters").is_some_and(|p| child(p, "variadic_parameter").is_some());
            let signature = self.b.facts.signatures.push(Signature {
                receiver,
                results,
                min_args: arity.unwrap_or(0),
                max_args: if variadic { None } else { arity },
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
        let mut local_owner = None;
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
            if word.kind() == "type_identifier" {
                let name = self.b.spelled(word).1;
                if let (Some(id), false) = self.b.meant(scope, name) {
                    let decl = &self.b.facts.decls[id];
                    if matches!(decl.kind, DeclKind::Class | DeclKind::Enum) { local_owner = Some(decl.path); }
                }
            }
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
        }
        // Even when a specialization cannot supply a method lookup, renaming
        // its contract must account for the names in this implementation.
        if let Some(contract) = contract {
            self.b.base(path, BaseKind::Implements, contract, None);
            if let (Some(local), Some(trait_name)) = (local_owner, field(node, "trait")) {
                self.b.base(local, BaseKind::Implements, contract, Some(self.b.span(trait_name)));
            }
        }
        self.b.enter_value(path);
        self.associated = Flags::MEMBER;
        if field(node, "trait").is_some() {
            self.associated |= Flags::OVERRIDABLE;
            if self.owner.is_none() { self.associated |= Flags::OPEN_USES; }
        }
        self.field(node, "body");
        self.b.leave_container();
        self.b.leave();
        (self.owner, self.associated) = old;
    }
}
