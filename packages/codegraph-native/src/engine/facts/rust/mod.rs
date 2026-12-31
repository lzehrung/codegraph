//! A module owns items, not its parent's locals. A pattern binds names only after its input,
//! and only on the arm that matched. Uses are emitted in source order, including a guard.

mod conditions;
mod imports;
mod macros;

use crate::engine::facts::flags::rust as marks;
use super::lexical::Chain;
use super::lowering::Lowering;
use super::*;
use tree_sitter::Node;

pub(crate) use conditions::usual;

pub(crate) const NOT_NAMES: &[&str] = &[
    "line_comment",
    "block_comment",
    "doc_comment",
    "escape_sequence",
    "string_literal",
    "raw_string_literal",
    "string_content",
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
        associated: Properties::default(),
        condition: Properties::default(),
        namespace: String::new(),
        fragments: 0,
        in_custom: false,
        handed: Vec::new(),
        declares: None,
        bound: Default::default(),
        inherited: Properties::default(),
        types: Vec::new(),
    }
    .body(root);
    b.facts.conditions.sort_by_key(|(from, _)| *from);
    // An import can bring a module, a value or a macro, and each use asks for one of them. If something else around it has
    // the name as well, only the resolver knows which one that is. The tables tell it of the declarations of a file.
    for id in b.facts.imports.ids() {
        let Import { scope, local: Some(local), .. } = b.facts.imports[id] else { continue };
        let name = b.facts.name(local);
        let is_top = scope == Builder::module_scope();
        let is_other = |other: Binder| other != Binder::Import(id) && (!is_top || matches!(other, Binder::Import(_)));
        let has_other = |scope| b.bindings.get(&(scope, name)).is_some_and(|chain| chain.iter().any(is_other));
        if b.facts.scopes_from(scope).any(|(scope, _)| has_other(scope)) {
            b.facts.imports[id].standing = Standing::Shared;
        }
    }
    // In `let x = x;`, the initializer still reads the previous x. Give the lexical linker
    // the newest binding first, with its start of visibility, then each earlier one.
    for chain in b.bindings.values_mut() {
        if chain.iter().nth(1).is_none() {
            continue;
        }
        let mut all: Vec<_> = chain.iter().collect();
        all.sort_by_key(|binder| match binder {
            Binder::Decl(id) => std::cmp::Reverse(b.facts.decls[*id].visible_from),
            _ => std::cmp::Reverse(0),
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
    associated: Properties,
    /// What the attributes before the next item say about the builds that have it.
    condition: Properties,
    namespace: String,
    fragments: u8,
    in_custom: bool,
    /// What the next closure gets for its parameters, the last one first.
    handed: Vec<TermId>,
    /// The scope in which the macro whose arguments are being read can declare one of its words, if it stands for an item.
    declares: Option<ScopeId>,
    /// The words that a pattern among the arguments of a macro can bind.
    bound: std::collections::HashSet<Name>,
    /// What the conditions around the current body say. Two types for different builds have their members under one path.
    inherited: Properties,
    /// The types that the current implementation gives the names of its trait.
    types: Vec<Associated<'s>>,
}

/// `Self::Item` can stand before the line that says what `Item` is.
struct Associated<'s> {
    name: &'s str,
    value: TermId,
    alias: Option<DeclId>,
    sites: Vec<UseId>,
}

/// Where the lines of a documentation stand.
#[derive(Default)]
struct Docs {
    is_fenced: bool,
    /// Behind an empty line, or in the code that is indented there.
    is_apart: bool,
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

fn child_token<'a>(node: Node<'a>, kind: &str) -> Option<Node<'a>> {
    node.children(&mut node.walk()).find(|part| part.kind() == kind)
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
        // `Row<4>`: no type of the project stands there.
        if node.kind().ends_with("_literal") {
            return self.b.term(Term::Literal(Literal::Other));
        }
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
            "declaration_list" | "enum_variant_list" | "field_declaration_list" => {
                self.body(node);
            }
            "match_expression" => {
                let value = self.field(node, "value").unwrap_or_else(Builder::unknown);
                let arms: Vec<_> = field(node, "body").into_iter().flat_map(parts).map(|arm| self.arm(arm, value)).collect();
                return self.first_of(&arms);
            }
            "block" | "loop_expression" | "for_expression" | "while_expression" | "if_expression"
            | "higher_ranked_trait_bound" | "for_lifetimes" => return self.scope(node),
            "closure_expression" => return self.closure(node),
            "await_expression" => {
                let of = self.content(node);
                return self.b.term(Term::Await(of));
            }
            "unsafe_block" | "async_block" | "else_clause" => {
                return parts(node).map(|part| self.node(part)).last().unwrap_or_else(Builder::unknown);
            }
            "expression_statement" => {
                let value = self.content(node);
                let is_last = node.child(node.child_count().saturating_sub(1) as u32).is_some_and(|end| end.kind() != ";");
                return if is_last { value } else { Builder::unknown() };
            }
            "parameter" | "let_declaration" | "let_condition" | "closure_parameters" => {
                self.binding(node)
            }
            // A list with a type at each place.
            "tuple_expression" | "tuple_type" => {
                let each: Vec<_> = parts(node).map(|part| self.node(part)).collect();
                // `(dyn Shape + Send)` is a type in brackets.
                if let ([only], None) = (&each[..], child_token(node, ",")) { return *only; }
                let (list, args) = (self.b.term(Term::Sequence(Builder::unknown())), self.b.list(&each));
                return self.b.term(Term::Applied { base: list, args });
            }
            "array_expression" => {
                let each: Vec<_> = parts(node).map(|part| self.node(part)).collect();
                let first = self.first_of(&each);
                return self.b.term(Term::Sequence(first));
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
            "macro_invocation" => return self.invocation(node),
            "index_expression" | "try_expression" => {
                let mut operand = None;
                for part in parts(node) {
                    let value = self.node(part);
                    operand.get_or_insert(value);
                }
                // `items[1..]` is a list again.
                if let Some(range) = operand.filter(|_| child(node, "range_expression").is_some()) { return range; }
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
            "unary_expression" if child_token(node, "*").is_some() => {
                let of = self.content(node);
                return self.b.term(Term::Dereference(of));
            }
            "parenthesized_expression" | "bracketed_type" | "unary_expression" => {
                return self.content(node)
            }
            "type_cast_expression" => {
                self.field(node, "value");
                let ty = self.field(node, "type").unwrap_or_else(Builder::unknown);
                return self.b.term(Term::Cast(ty));
            }
            // Like a channel of Go, it gives what it holds to an operator and never behind a dot.
            "pointer_type" => {
                let of = parts(node).map(|part| self.node(part)).last().unwrap_or_else(Builder::unknown);
                return self.b.term(Term::Channel(of));
            }
            "binary_expression" => {
                if let Some(range) = self.range_projection(node) { return range; }
                self.children(node);
            }
            "qualified_type" => {
                let receiver = field(node, "type").map(|value| self.receiver(value));
                let contract = self.field(node, "alias");
                if let (Some(owner), Some(value)) = (contract, receiver) {
                    return self.b.term(Term::Dispatch(owner, value));
                }
            }
            "abstract_type" => {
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
            "trait_bounds" | "bounded_type" => {
                let mut bounds = Vec::new();
                for part in parts(node) {
                    let term = self.node(part);
                    if !matches!(part.kind(), "lifetime" | "removed_trait_bound") { bounds.push(term); }
                }
                return self.all_of(&bounds);
            }
            "where_predicate" => {
                if let Some(left) = field(node, "left") {
                    self.node(left);
                    if let Some(bound) = self.field(node, "bounds") {
                        if let Some(id) = self.b.bound_here(self.b.text(left)) {
                            let decl = &self.b.facts.decls[id];
                            if decl.flags.has(Flags::TYPE_PARAMETER) {
                                let first = if let Typing::Written(first) = decl.typing { Some(first) } else { None };
                                let all: Vec<_> = first.into_iter().chain([bound]).collect();
                                self.b.facts.decls[id].typing = Typing::Written(self.all_of(&all));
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
                        self.node(part);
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
            "string_literal" | "raw_string_literal" if self.fragments > 0 => {
                let context = if self.in_custom { macros::Text::Possible } else { macros::Text::Literal };
                self.words(node, context);
            }
            "attribute_item" | "inner_attribute_item" => {
                if let Some(attr) = first_part(node) { self.attribute_paths(attr); }
            }
            "token_tree"
            | "string_literal"
            | "raw_string_literal" => {}
            "type_identifier" | "lifetime" | "identifier" if self.b.text(node) == "Self" => {
                let own = self.b.name_term(node, Place::Bare, Usage::Type);
                let around = node.parent().map_or("", |up| up.kind());
                let is_type = matches!(around, "type_arguments" | "reference_type" | "pointer_type" | "tuple_type" | "array_type" | "slice_type"
                    | "function_item" | "function_signature_item" | "parameter" | "field_declaration" | "type_binding");
                return self.owner.filter(|_| is_type).unwrap_or(own);
            }
            "type_identifier" | "lifetime" => return self.b.name_term(node, Place::Bare, Usage::Type),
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
                        let site = self.b.add_use(tail, Place::Member(base), usage);
                        // The trait declares the name, but the implementation says what type it is.
                        if usage == Usage::Type && self.b.text(head) == "Self" {
                            if let Some(own) = self.types.iter_mut().find(|ty| ty.name == self.b.text(tail)) {
                                own.sites.push(site);
                                return own.value;
                            }
                        }
                        return self.b.term(Term::Name(site));
                    }
                } else if let Some(word) = name(node) {
                    // A leading :: starts in the extern prelude, even beside a module of the same name.
                    let from = format!("::{}", self.b.text(word));
                    let import = self.b.import(Import::new(from.into(), ImportKind::Around, self.b.scope()));
                    return self.b.name_term(word, Place::Import(import), Usage::Type);
                }
            }
            "field_expression" => {
                if let (Some(receiver), Some(word)) =
                    (self.field(node, "value"), field(node, "field"))
                {
                    let member = self.b.name_term(word, Place::Member(receiver), Usage::Read);
                    let index = self.b.text(word).parse();
                    return index.map_or(member, |at| self.b.term(Term::Element { of: receiver, part: Part::Nth(at) }));
                }
            }
            "call_expression" => {
                let callee = self.field(node, "function");
                if let Some(args) = field(node, "arguments") {
                    let mut values = Vec::new();
                    for arg in parts(args) {
                        if let (Some(callee), "closure_expression") = (callee, arg.kind()) { self.hand(callee, arg); }
                        values.push(self.node(arg));
                        self.handed.clear();
                    }
                    if let Some(callee) = callee {
                        let field_value = field(node, "function").is_some_and(|f| {
                            f.kind() == "parenthesized_expression" &&
                                first_part(f).is_some_and(|inner| inner.kind() == "field_expression")
                        });
                        if !field_value {
                            // `read::<u8>(x)` calls what stands before the types.
                            let called = if let Term::Applied { base, .. } = self.b.facts.terms[callee] { base } else { callee };
                            self.b.set_usage(called, Usage::Call(count(values.len())));
                            // In `Trait::method(&x)`, the first argument supplies Self. A
                            // written `<Type as Trait>` already supplied it above.
                            let path = field(node, "function").filter(|f| f.kind() == "scoped_identifier").and_then(|f| field(f, "path"));
                            if path.is_some_and(|path| self.b.text(path) != "Self") {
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
            "type_binding" => return self.field(node, "type").unwrap_or_else(Builder::unknown),
            "type_arguments" => {
                for argument in parts(node) {
                    self.type_argument(argument);
                }
            }
            "generic_type" | "generic_function" | "generic_type_with_turbofish" => {
                let head = self.content(node);
                return self.with_arguments(node, head);
            }
            _ => self.children(node),
        }
        Builder::unknown()
    }
}

impl Rust<'_, '_> {
    // The grammar reads `0..<T as Trait>::ITEM` as two comparisons: `(0.. < (T as Trait)) > ::ITEM`.
    // Recover the qualified upper bound only when the whole tree has that shape.
    fn range_projection(&mut self, node: Node) -> Option<TermId> {
        if field(node, "operator")?.kind() != ">" { return None; }
        let left = field(node, "left")?;
        let tail = field(node, "right")?;
        if left.kind() != "binary_expression" || field(left, "operator")?.kind() != "<" { return None; }
        if tail.kind() != "scoped_identifier" || field(tail, "path").is_some() { return None; }
        let range = field(left, "left")?;
        let cast = field(left, "right")?;
        if range.kind() != "range_expression" || cast.kind() != "type_cast_expression" { return None; }
        let (value, owner, last) = (field(cast, "value")?, field(cast, "type")?, name(tail)?);
        self.node(range);
        let value = self.node(value);
        self.b.set_usage(value, Usage::Type);
        let owner = self.node(owner);
        let of = self.b.term(Term::Dispatch(owner, value));
        self.b.add_use(last, Place::Member(of), Usage::Read);
        Some(Builder::unknown())
    }

    /// Whatever has all of these has what each of them has.
    fn all_of(&mut self, bounds: &[TermId]) -> TermId {
        if let [only] = bounds { return *only; }
        let path = self.b.unnamed_path();
        for bound in bounds { self.b.base(path, BaseKind::Extends, *bound, None); }
        self.b.term(Term::Inline(path))
    }

    /// Takes note of names that may be uses, and declares nothing.
    fn opaque(&mut self, node: Node) {
        match node.kind() {
            "identifier" | "type_identifier" | "field_identifier" | "shorthand_field_identifier" | "crate" | "super" | "self" => {
                self.b.add_use(node, Place::Unplaced, Usage::Perhaps);
            }
            "string_literal" | "raw_string_literal" => self.captures(node),
            _ => for part in parts(node) { self.opaque(part); },
        }
    }

    /// A link names an item, and an example can use one. No edit reaches the example, so only a rename asks for its words.
    fn doc(&mut self, node: Node, docs: &mut Docs) {
        let text = self.b.text(node);
        for line in text.split_inclusive('\n') {
            let start = line.trim_start();
            let is_fence = start.starts_with("```") || start.starts_with("~~~");
            let is_indented = docs.is_apart && line.starts_with("    ") && !start.is_empty();
            docs.is_fenced ^= is_fence;
            docs.is_apart = start.is_empty() || is_indented;
            if is_fence {
                continue;
            }
            if docs.is_fenced || is_indented {
                let words = spelling::words(line).map(|word| self.b.name(&line[word])).map(|name| (name, false));
                let words: Vec<_> = words.collect();
                self.b.facts.documented.extend(words);
                continue;
            }
            // [`Row`], [a row](kit::Row), [row]: kit::Row
            for part in line.split(|each: char| each.is_whitespace() || "[]()".contains(each)) {
                let at = part.as_ptr() as usize - text.as_ptr() as usize;
                let is_link = ["[", "](", "]: "].iter().any(|edge| text[..at].ends_with(edge));
                let is_path = part.chars().all(|each| each.is_alphanumeric() || "_:`!<>,'&@".contains(each));
                if !is_link || !is_path || text[at + part.len()..].starts_with(' ') {
                    continue;
                }
                for word in spelling::words(part) {
                    let name = self.b.name(&part[word.clone()]);
                    let at = node.start_byte() + at;
                    let span = self.b.byte_span(&(at + word.start..at + word.end));
                    self.b.push_use(name, span, Place::Unplaced, Usage::Perhaps);
                }
            }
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

    /// Reads a body, and gives the value of its last expression.
    fn body(&mut self, node: Node) -> TermId {
        let mut value = Builder::unknown();
        let (mut condition, mut conditions, mut for_tests) = (Properties::default(), Vec::new(), false);
        let mut docs = Docs::default();
        for part in node.named_children(&mut node.walk()) {
            let kind = part.kind();
            if part.is_extra() {
                for doc in parts(part).filter(|part| part.kind() == "doc_comment") {
                    self.doc(doc, &mut docs);
                }
                continue;
            }
            if matches!(kind, "attribute_item" | "inner_attribute_item") {
                let (said, when) = self.attribute(part, &mut docs);
                // `#![cfg(unix)]` is about the whole body.
                if kind == "attribute_item" {
                    condition |= said;
                    conditions.extend(when);
                    for_tests |= first_part(part).is_some_and(|attr| self.b.text(attr) == "cfg(test)");
                }
                continue;
            }
            docs = Docs::default();
            let before = self.b.facts.imports.len();
            // Only what binds a name here can take the place of another one.
            let binds = item(kind).is_some()
                || matches!(kind, "impl_item" | "use_declaration" | "extern_crate_declaration" | "let_declaration");
            self.condition = if binds { condition | self.inherited } else { Properties::default() };
            let conditions = std::mem::take(&mut conditions);
            value = if conditions.is_empty() { self.node(part) } else { self.under(conditions, part) };
            (self.condition, condition) = Default::default();
            if std::mem::take(&mut for_tests) {
                self.b.facts.imports.as_mut_slice()[before..].iter_mut().for_each(|import| import.way = Way::ForTests);
            }
            if kind == "use_declaration" && self.b.facts.imports.len() == before {
                // A clause without a target can have introduced names not written here.
                let scope = self.b.scope();
                if self.b.facts.scopes[scope].kind == ScopeKind::Block {
                    self.b.facts.scopes[scope].opening = Some(Opening::Unsaid);
                }
            }
        }
        value
    }

    /// What an attribute says about the next item: that another build can have something else in its place, and when a build
    /// has the item.
    fn attribute(&mut self, node: Node, docs: &mut Docs) -> (Properties, Vec<Condition>) {
        let nothing = Default::default;
        let Some(attr) = first_part(node) else { return nothing() };
        let directive = first_part(attr).map_or("", |word| self.b.text(word));
        if let Some(call) = field(attr, "value").filter(|value| value.kind() == "macro_invocation") {
            if let Some(key) = first_part(attr) { self.opaque(key); }
            self.invocation(call);
            return nothing();
        }
        if let Some(value) = field(attr, "value").filter(|_| directive == "doc") {
            self.doc(value, docs);
            return nothing();
        }
        if let (Some(key), Some(value)) = (first_part(attr), field(attr, "value")) {
            if key.kind() == "identifier" {
                // The head of an attribute is never the value of a same-named function.
                self.b.add_use(key, Place::Bare, Usage::Qualifier);
                self.opaque(value);
                return nothing();
            }
        }
        self.attribute_paths(attr);
        if directive == "macro_export" { return (marks::ROOT_EXPORT.into(), Vec::new()); }
        let Some(args) = field(attr, "arguments") else { return nothing() };
        match directive {
            "cfg" if self.b.text(args) != "(test)" => (Flags::VARIANT.into(), self.conditions(args)),
            "cfg_attr" if parts(args).any(|part| matches!(self.b.text(part), "cfg" | "path")) => (Flags::VARIANT.into(), Vec::new()),
            _ => nothing(),
        }
    }

    /// `base` with its type arguments. A lifetime takes no place among them.
    fn with_arguments(&mut self, node: Node, base: TermId) -> TermId {
        let mut args = Vec::new();
        for argument in field(node, "type_arguments").into_iter().flat_map(parts) {
            if argument.kind() == "type_binding" {
                // `Iterator<Item = Row>`: the trait declares `Item`.
                self.b.add_name(name(argument), Place::Member(base), Usage::Type);
            }
            let term = self.type_argument(argument);
            if argument.kind() != "lifetime" { args.push(term); }
        }
        if args.is_empty() { return base; }
        let args = self.b.list(&args);
        self.b.term(Term::Applied { base, args })
    }

    /// The first of these that is known. All of them have one type.
    fn first_of(&mut self, each: &[TermId]) -> TermId {
        let known = each.iter().copied().filter(|term| *term != Builder::unknown());
        known.rev().reduce(|rest, first| self.b.term(Term::Either(first, rest))).unwrap_or_else(Builder::unknown)
    }

    /// Says what a closure gets that is handed to a method: what the receiver holds. What that is, only the resolver knows.
    fn hand(&mut self, callee: TermId, closure: Node) {
        let callee = if let Term::Applied { base, .. } = self.b.facts.terms[callee] { base } else { callee };
        let Term::Name(word) = self.b.facts.terms[callee] else { return };
        let Place::Member(of) = self.b.facts.uses[word].place else { return };
        let method = self.b.facts.text(self.b.facts.uses[word].name);
        let is_error = matches!(method, "map_err" | "or_else" | "unwrap_or_else" | "inspect_err");
        let (is_folding, is_filtering) = (matches!(method, "fold" | "try_fold" | "rfold" | "scan"), method == "retain");
        let each = self.b.term(Term::Element { of, part: if is_error { Part::Nth(1) } else { Part::Each } });
        let is_pair = child(closure, "closure_parameters").is_some_and(|list| parts(list).count() == 2);
        let mut part = |at| self.b.term(Term::Element { of: each, part: Part::Nth(at) });
        self.handed = match is_pair {
            true if is_folding => vec![each, Builder::unknown()],
            true if is_filtering => vec![part(1), part(0)],
            _ => vec![each; 2],
        };
    }

    fn closure(&mut self, node: Node) -> TermId {
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        self.b.facts.scopes[scope].unnamed = Unnamed::Closure;
        let mut result = Builder::unknown();
        for part in parts(node) {
            let term = self.node(part);
            let is_written = Some(part) == field(node, "return_type");
            if is_written || Some(part) == field(node, "body") && field(node, "return_type").is_none() { result = term; }
        }
        self.b.leave();
        let results = self.b.list(&[result]);
        let signature = self.b.facts.signatures.push(Signature { results, ..Signature::default() });
        self.b.term(Term::Function(signature))
    }

    fn arm(&mut self, node: Node, value: TermId) -> TermId {
        if node.kind() != "match_arm" { return self.node(node); }
        self.b.enter(ScopeKind::Block, self.b.span(node));
        let mut result = Builder::unknown();
        for part in parts(node) {
            if Some(part) == field(node, "pattern") {
                let from = first_part(part).map_or(self.b.span(part).end, |inner| self.b.span(inner).end);
                self.pattern(part, from, Properties::default(), value);
            } else {
                result = self.node(part);
            }
        }
        self.b.leave();
        result
    }

    fn scope(&mut self, node: Node) -> TermId {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        if node.kind() == "block" {
            let value = self.body(node);
            self.b.leave();
            return value;
        }
        // What is walked over stands behind the pattern.
        let (input, mut result) = (self.b.term(Term::Unknown), Builder::unknown());
        for part in parts(node) {
            if Some(part) == field(node, "alternative") {
                self.b.leave();
                let other = self.node(part);
                return self.first_of(&[result, other]);
            }
            if Some(part) == field(node, "pattern") {
                let from = field(node, "body").map_or(self.b.span(part).end, |body| self.b.span(body).start);
                self.pattern(part, from, Properties::default(), input);
                continue;
            }
            let term = self.node(part);
            if Some(part) == field(node, "value") && node.kind() == "for_expression" {
                self.b.facts.terms[input] = Term::Element { of: term, part: Part::Each };
            } else if Some(part) == field(node, "consequence") {
                result = term;
            }
        }
        self.b.leave();
        Builder::unknown()
    }

    fn literal(&mut self, node: Node) -> TermId {
        let ty = self.field(node, "name").unwrap_or_else(Builder::unknown);
        self.b.set_usage(ty, Usage::Literal);
        for part in field(node, "body").into_iter().flat_map(parts) {
            match part.kind() {
                "field_initializer" => {
                    for attribute in parts(part).filter(|part| part.kind() == "attribute_item") { self.node(attribute); }
                    self.b
                        .add_name(field(part, "field"), Place::Key(ty), Usage::Read);
                    self.field(part, "value");
                }
                "shorthand_field_initializer" => {
                    for attribute in parts(part).filter(|part| part.kind() == "attribute_item") { self.node(attribute); }
                    if let Some(word) = child(part, "identifier") {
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
        let is_closure = node.kind() == "closure_parameters";
        let flags = if is_closure || node.kind() == "parameter" {
            Flags::PARAMETER.into()
        } else {
            std::mem::take(&mut self.condition)
        };
        let from = self.b.span(node).end;
        let mut handed = std::mem::take(&mut self.handed);
        // The type and the value stand behind the pattern.
        let (value, first) = (self.b.term(Term::Unknown), self.b.facts.decls.len());
        let mut is_written = false;
        for part in parts(node) {
            let given = if is_closure { handed.pop() } else { None };
            if is_closure && part.kind() != "parameter" {
                self.pattern(part, from, flags, given.unwrap_or_else(Builder::unknown));
            } else if Some(part) == field(node, "pattern") {
                self.pattern(part, from, flags, value);
            } else {
                let term = self.node(part);
                if Some(part) == field(node, "type") {
                    is_written = true;
                    self.b.facts.terms[value] = Term::Cast(term);
                    // What a single name holds is what the text says.
                    if field(node, "pattern").is_some_and(|pattern| pattern.kind() == "identifier") {
                        if let Some(decl) = self.b.facts.decls.as_mut_slice().get_mut(first) { decl.typing = Typing::Written(term); }
                    }
                } else if Some(part) == field(node, "value") && !is_written {
                    self.b.facts.terms[value] = self.b.facts.terms[term];
                }
            }
        }
    }

    /// Declares what a pattern binds. Each name takes its part of the value.
    fn pattern(&mut self, node: Node, from: u32, flags: Properties, value: TermId) {
        match node.kind() {
            // `self: Box<Self>`
            "self" => {
                let id = self.b.declare(node, DeclKind::Variable, flags | Flags::UNLISTED);
                self.b.facts.decls[id].typing = Typing::Value(value);
            }
            "identifier" | "shorthand_field_identifier" => {
                let word = self.b.text(node);
                let previous = self.b.bound_here(word);
                if word.starts_with(char::is_uppercase) && !self.is_parameter(node)
                    || previous.is_some_and(|d| self.b.facts.decls[d].flags.has(Flags::STATIC))
                {
                    self.node(node);
                } else if let Some(id) = previous.filter(|&id| self.b.facts.decls[id].visible_from == from) {
                    // Alternatives in a single pattern bind the same variables.
                    let site = self.b.add_use(node, Place::Bare, Usage::Write);
                    self.b.facts.uses[site].lexical = Lexical::Local(id);
                    self.b.facts.decls[id].flags |= flags;
                } else {
                    let id = self.b.declare(node, DeclKind::Variable, flags);
                    let decl = &mut self.b.facts.decls[id];
                    decl.visible_from = from;
                    if value != Builder::unknown() { decl.typing = Typing::Value(value); }
                }
            }
            "struct_pattern" => {
                let ty = self.field(node, "type").unwrap_or_else(Builder::unknown);
                for slot in parts(node).filter(|part| part.kind() == "field_pattern") {
                    let held = self.b.term(Term::Unknown);
                    if let Some(word) = name(slot) {
                        if word.kind() == "shorthand_field_identifier" {
                            // Expanding just the token cannot move a leading ref or mut.
                            let marked = slot.start_byte() != word.start_byte();
                            self.pattern(word, from, if marked { flags | marks::PREFIXED } else { flags }, held);
                        }
                        // A pattern reads an existing member. It does not declare a
                        // second property under the literal key alongside the binding.
                        let receiver = self.b.term(Term::Cast(ty));
                        let property = self.b.add_use(word, Place::Member(receiver), Usage::Read);
                        self.b.facts.terms[held] = Term::Name(property);
                    }
                    if let Some(pattern) = field(slot, "pattern") {
                        self.pattern(pattern, from, flags, held);
                    }
                }
            }
            "tuple_struct_pattern" | "tuple_pattern" | "slice_pattern" => {
                let ty = field(node, "type");
                let named = ty.map(|ty| (self.b.text(ty), self.node(ty)));
                let (of, error) = match named {
                    None | Some(("Some" | "Ok", _)) => (value, 0),
                    Some(("Err", _)) => (value, 1),
                    Some((_, ty)) => (self.b.term(Term::Cast(ty)), 0),
                };
                let (mut is_known, mut at) = (true, error);
                for part in node.children(&mut node.walk()).filter(|part| Some(*part) != ty) {
                    at += u32::from(part.kind() == ",");
                    // Nobody counts what `..` leaves out.
                    is_known &= part.kind() != "remaining_field_pattern";
                    if !part.is_named() || part.is_extra() { continue; }
                    let slot = if node.kind() == "slice_pattern" { Part::Value } else { Part::Nth(at) };
                    let held = if is_known { self.b.term(Term::Element { of, part: slot }) } else { Builder::unknown() };
                    self.pattern(part, from, flags, held);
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
                        self.pattern(part, from, flags, value);
                    }
                }
            }
        }
    }

    /// Whether a name with a capital is a whole parameter. That takes every value, so only a struct without fields can be
    /// meant there instead, or the `None` of a type whose other case has no value.
    fn is_parameter(&mut self, node: Node) -> bool {
        let is_whole = node.parent().is_some_and(|around| matches!(around.kind(), "parameter" | "closure_parameters"));
        let name = self.b.name(self.b.text(node));
        let known = self.b.meant(self.b.scope(), name).0;
        is_whole && self.b.text(node) != "None" && !known.is_some_and(|id| self.b.facts.decls[id].meaning.overlaps(Meaning::VALUE))
    }

    // A data format or arbitrary derive can depend on the old spelling.
    fn observability(&self, mut node: Node) -> Properties {
        let foreign = || node.parent().and_then(|list| list.parent()).is_some_and(|parent| parent.kind() == "foreign_mod_item");
        if child(node, "function_modifiers").and_then(|mods| child(mods, "extern_modifier")).is_some() || foreign() {
            return marks::OBSERVABLE.into();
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
                "no_mangle" | "export_name" | "unsafe" | "proc_macro" => return marks::OBSERVABLE.into(),
                _ => continue,
            };
            let Some(derives) = derives else { return marks::OBSERVABLE.into() };
            for name in parts(derives) {
                match self.b.text(name) {
                    "Debug" | "Clone" | "Copy" | "Default" | "PartialEq" | "Eq" | "PartialOrd" | "Ord" | "Hash" => {}
                    _ => return marks::OBSERVABLE.into(),
                }
            }
        }
        Properties::default()
    }

    fn item(&mut self, node: Node, kind: DeclKind) {
        let condition = std::mem::take(&mut self.condition);
        let Some(word) = name(node) else { return };
        let syntax = node.kind();
        let visibility = child(node, "visibility_modifier");
        if let Some(visibility) = visibility {
            for part in parts(visibility) {
                let around = self.node(part);
                self.b.set_usage(around, Usage::Type);
            }
        }
        if kind == DeclKind::Namespace && field(node, "body").is_none() {
            self.module(node, word, condition);
            return;
        }
        let parameter = syntax.ends_with("_parameter");
        let mut flags = condition | if parameter {
            (Flags::LOCAL | Flags::UNLISTED).into()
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
        if kind == DeclKind::Interface { flags |= marks::LIST_CLASS; }
        if syntax == "enum_variant" { flags |= marks::LIST_VARIABLE; }
        if field(node, "body").is_some_and(|body| body.kind() == "ordered_field_declaration_list") {
            flags |= Flags::CALLABLE;
        }
        flags |= self.observability(node);
        // Associated types can be projected through a bound without naming the
        // owner; an operator need not spell the trait method at all.
        if flags.has(Flags::OVERRIDABLE) {
            let operator = matches!(self.b.text(word),
                "eq" | "ne" | "lt" | "le" | "gt" | "ge" | "partial_cmp"
                | "deref" | "deref_mut" | "index" | "index_mut" | "not" | "neg"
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
            if marks::root_export(flags) {
                decl.flags.remove(Flags::LOCAL);
                decl.flags |= Flags::EXPORTED;
                let name = Some(decl.name);
                self.b.facts.exports.push(Export { name, target: ExportTarget::Own(id), type_only: false, is_kept: false });
            }
            // A body can refer to a name, but its tokens cannot shadow a binding
            // in this scope until there is an expansion here.
            for part in parts(node).filter(|part| part.kind() == "macro_rule").flat_map(parts) {
                let body = part.kind() == "token_tree";
                let region = if body { macros::Tokens::Replacement } else { macros::Tokens::Matcher };
                if self.paths(part, region, 0, false) && body {
                    self.b.facts.decls[id].flags |= marks::REBINDS;
                }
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
        self.b.facts.scopes[scope].container = self.b.container();
        let parent = self.namespace.len();
        if kind == DeclKind::Namespace {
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
        self.associated = Properties::default();
        let inherited = if kind == DeclKind::Function { Properties::default() } else { condition };
        let inherited = std::mem::replace(&mut self.inherited, inherited);
        if matches!(kind, DeclKind::Class | DeclKind::Interface | DeclKind::Enum) {
            let key = (scope, Name::new("Self"));
            self.b.bindings.insert(key, Chain::new(Binder::Decl(id)));
            self.owner = Some(self.b.term(Term::This {
                class: path,
                instance: true,
            }));
            self.associated = Flags::MEMBER.into();
            if marks::observable(flags) { self.associated |= marks::OBSERVABLE; }
            if kind != DeclKind::Class && flags.has(Flags::EXPORTED) { self.associated |= Flags::EXPORTED; }
            if kind == DeclKind::Interface {
                self.associated |= Flags::OVERRIDABLE;
            }
        }
        let mut result = None;
        for part in parts(node).filter(|p| p.start_byte() >= word.end_byte()) {
            let term = self.node(part);
            if Some(part) == field(node, "return_type") { result = Some(term); }
            if Some(part) == field(node, "bounds") && kind == DeclKind::Interface {
                self.b.base(path, BaseKind::Extends, term, None);
            }
            if Some(part) == field(node, "type") || Some(part) == field(node, "bounds") {
                self.b.facts.decls[id].typing = Typing::Written(term);
                let own = self.types.iter_mut().find(|ty| syntax == "type_item" && ty.name == self.b.text(word));
                if let Some(own) = own {
                    self.b.facts.terms[own.value] = Term::Cast(term);
                    if flags.has(Flags::OVERRIDABLE) { own.alias = Some(id); }
                }
            }
        }
        if kind == DeclKind::Function {
            let results = self.b.list(result.as_slice());
            let receiver = self.owner.filter(|_| flags.has(Flags::METHOD));
            let receiver = receiver.map(|ty| if let Term::Applied { base, .. } = self.b.facts.terms[ty] { base } else { ty });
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
        self.inherited = inherited;
        self.b.leave_container();
        self.b.leave();
        if kind == DeclKind::Namespace {
            self.namespace.truncate(parent);
            self.b.facts.scopes[scope].parent = None;
        }
    }

    // Primitive names do not have a declaration, but still distinguish implementation blocks.
    fn receiver(&mut self, node: Node) -> TermId {
        if node.kind() == "primitive_type" {
            return self.b.name_term(node, Place::Excluded(Exclusion::Description), Usage::Type);
        }
        self.node(node)
    }

    fn implementation(&mut self, node: Node) {
        let condition = std::mem::take(&mut self.condition);
        let scope = self.b.enter(ScopeKind::Type, self.b.span(node));
        let old = (self.owner, self.associated);
        let mut specialized = false;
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
            let term = self.receiver(word);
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
                // A concrete argument restricts this block to a specialization, so renaming
                // one of its names says nothing about the other blocks.
                let mut args = field(ty, "type_arguments").into_iter().flat_map(parts);
                specialized = args.any(|arg| arg.kind() != "lifetime" && self.b.bound_here(self.b.text(arg)).is_none());
                self.owner = Some(self.with_arguments(ty, term));
            }
        }
        if let Some(clause) = child(node, "where_clause") {
            self.node(clause);
        }
        let path = self.b.unnamed_path();
        if let Some(owner) = self.owner.filter(|_| field(node, "type").is_some()) {
            self.b.base(path, BaseKind::Adds, owner, None);
        }
        let given = field(node, "body").into_iter().flat_map(parts).filter(|part| part.kind() == "type_item");
        let types = given.filter_map(name).map(|word| Associated {
            name: self.b.text(word),
            value: self.b.term(Term::Unknown),
            alias: None,
            sites: Vec::new(),
        }).collect();
        let types = std::mem::replace(&mut self.types, types);
        // Even when a specialization cannot supply a method lookup, renaming
        // its contract must account for the names in this implementation.
        if let Some(contract) = contract {
            self.b.base(path, BaseKind::Implements, contract, None);
            if let (Some(local), Some(trait_name)) = (local_owner, field(node, "trait")) {
                self.b.base(local, BaseKind::Implements, contract, Some(self.b.span(trait_name)));
            }
        }
        self.b.enter_value(path);
        self.b.facts.scopes[scope].container = self.b.container();
        self.associated = Flags::MEMBER | condition;
        if field(node, "trait").is_some() {
            self.associated |= Flags::OVERRIDABLE;
            if specialized || self.owner.is_none() { self.associated |= Flags::OPEN_USES; }
        }
        self.field(node, "body");
        self.b.leave_container();
        self.b.leave();
        (self.owner, self.associated) = old;
        for ty in std::mem::replace(&mut self.types, types) {
            if let Some(alias) = ty.alias {
                for site in ty.sites { self.b.facts.uses[site].lexical = Lexical::Local(alias); }
            }
        }
    }
}
