//! Swift declarations and expressions. Names in a type body go through the same
//! member lookup as `self.name`, including when the body is an extension.

mod calls;
mod owners;
mod package;
mod patterns;
mod values;

use std::borrow::Cow;
use tree_sitter::Node;

use super::flags::swift as marks;
use super::lowering::Lowering;
use super::*;
use crate::engine::name::Name;

pub(crate) fn normal(text: Cow<'_, str>) -> Cow<'_, str> {
    match text.strip_prefix('`').and_then(|word| word.strip_suffix('`')) {
        Some(word) => word.to_owned().into(),
        None => text,
    }
}

fn child<'t>(node: Node<'t>, kind: &str) -> Option<Node<'t>> {
    parts(node).find(|part| part.kind() == kind)
}

fn token<'t>(node: Node<'t>, kind: &str) -> Option<Node<'t>> {
    let mut cursor = node.walk();
    let found = node.children(&mut cursor).find(|part| part.kind() == kind);
    found
}

fn named(node: Node) -> Option<Node> {
    node.child_by_field_name("name")
}

fn is_name(node: Node) -> bool {
    matches!(node.kind(), "simple_identifier" | "type_identifier")
}

#[derive(Clone, Copy)]
struct Owner {
    receiver: TermId,
    extension: Option<TermId>,
    parent: TermId,
    properties: Properties,
    access: Flags,
}

struct Swift<'a, 's> {
    b: &'a mut Builder<'s>,
    owner: Option<Owner>,
    is_static: bool,
    result: TermId,
    expected: TermId,
    subject: TermId,
    callback: TermId,
}

pub(crate) fn lower(root: Node, b: &mut Builder) {
    // Swift's grammar keeps declarations in every arm. Do not choose a host or
    // drop intact syntax just because a directive cuts through a sibling.
    arms::boundaries(b.source, root, |at, arm| {
        let start = b.byte_span(&(at..at)).start;
        let condition = arm.map(|arm| Condition::Is(arm.to_string().into()));
        b.facts.conditions.push((start, condition));
    });
    if b.path.ends_with("/Package.swift") { package::targets(b, root); }
    let package = module(b.path);
    b.facts.package = Some(b.name(package));
    let root_path = path_of(ROOT_PATH, Name::new(package));
    b.enter_container(root_path);
    let unknown = Builder::unknown();
    Swift {
        b, owner: None, is_static: false, result: unknown, expected: unknown, subject: unknown, callback: unknown,
    }.node(root);
    b.leave_container();
}

/// Conventional SwiftPM source roots. Loose files belong to one module.
fn module(path: &str) -> &str {
    let mut components = path.rsplit('/').skip(1);
    let mut previous = "";
    for part in &mut components {
        if matches!(part, "Sources" | "Tests" | "Examples") {
            return previous;
        }
        previous = part;
    }
    ""
}

impl Swift<'_, '_> {
    fn scope(&mut self, node: Node, kind: ScopeKind) -> ScopeId {
        let scope = self.b.enter(kind, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        scope
    }

    fn member(&self) -> Option<Owner> {
        self.owner.filter(|_| self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Type)
    }

    fn flags(&self, node: Node) -> Properties {
        let member = self.member();
        let mut flags = member.map_or(Properties::default(), |owner| owner.properties | Flags::MEMBER);
        let mut access = member.map_or(Flags::INTERNAL, |owner| owner.access);
        for part in child(node, "modifiers").into_iter().flat_map(parts) {
            match self.b.text(part) {
                "private" => access = Flags::PRIVATE,
                "fileprivate" => { flags |= marks::FILE_PRIVATE; access = Flags::PRIVATE; }
                "public" | "open" | "package" => access = Flags::EXPORTED,
                "internal" => access = Flags::INTERNAL,
                "static" | "class" => flags |= Flags::STATIC,
                "@usableFromInline" | "@inlinable" | "@escaping" | "@Sendable" | "@discardableResult" => {}
                _ if part.kind() == "attribute" => flags |= marks::GENERATED,
                _ => {}
            }
        }
        flags | access
    }

    fn declare(&mut self, node: Node, kind: DeclKind, flags: impl Into<Properties>) -> DeclId {
        let mut flags = flags.into();
        let at = self.b.span(node).start;
        if !self.b.facts.conditions.is_empty() && self.b.facts.condition_at(at).is_some() {
            flags |= Flags::OPEN_USES | marks::IN_ARM;
        }
        // There need not be a name token at a construction, subscript,
        // destruction or an application of an operator.
        if kind == DeclKind::Function && !is_name(node) { flags |= Flags::OPEN_USES; }
        let id = self.b.declare(node, kind, flags);
        let decl = &mut self.b.facts.decls[id];
        if marks::in_arm(flags) && decl.flags.has(Flags::LOCAL) {
            decl.flags |= Flags::VARIANT;
        }
        if matches!(kind, DeclKind::Type | DeclKind::Enum | DeclKind::Interface) {
            self.b.facts.decls[id].meaning = Meaning::TYPE | Meaning::VALUE;
        }
        id
    }

    fn import(&mut self, node: Node) {
        let Some(path) = child(node, "identifier") else { return };
        let mut words = parts(path);
        let Some(first) = words.next() else { return };
        let module = self.b.spelled(first).1;
        let from = self.b.facts.text(module).into();
        let last = words.last();
        let kind = last.map_or(ImportKind::Namespace, |token| ImportKind::Named(self.b.spelled(token).1));
        let mut clause = Import::new(from, kind, self.b.scope());
        clause.imported_span = last.map(|name| self.b.span(name));
        let id = self.b.import(clause);
        let head = if last.is_some() {
            self.b.name_term(first, Place::Bare, Usage::Qualifier)
        } else {
            self.b.name_term(first, Place::Address(Some(id)), Usage::Read)
        };
        self.b.add_name(last, Place::Member(head), Usage::Either);
        if child(node, "modifiers").into_iter().flat_map(parts).any(|item| self.b.text(item) == "@_exported") {
            self.b.base(self.b.container(), BaseKind::Forwards, head, None);
        }
    }

    fn identifier(&mut self, node: Node, place: Place, usage: Usage) -> TermId {
        match self.b.text(node) {
            "_" => {
                self.b.add_use(node, Place::Excluded(Exclusion::Blank), usage);
                Builder::unknown()
            }
            word if word.contains('*') => {
                // The grammar can return a single identifier for `a*b`.
                // The component words are doubts, never editable names.
                for range in super::spelling::words(word) {
                    let name = self.b.name(&word[range]);
                    self.b.add_use_as(node, name, Place::Unplaced, Usage::Perhaps);
                }
                Builder::unknown()
            }
            "self" | "Self" if place == Place::Bare => {
                let Some(owner) = self.owner else { return Builder::unknown() };
                // An explicit capture declares the local `self`, without
                // changing the type used for member lookup.
                if self.b.text(node) == "self" {
                    let name = self.b.name("self");
                    if self.b.meant(self.b.scope(), name).0.is_some() {
                        self.b.add_use(node, place, usage);
                    }
                }
                if self.b.text(node) == "Self" && node.parent().is_some_and(|p| p.kind() == "call_expression") {
                    // Each Self(...) construction supplies its own argument context.
                    let value = self.b.term(Term::Cast(owner.receiver));
                    self.b.term(Term::TypeOf(value))
                } else if self.is_static || self.b.text(node) == "Self" {
                    owner.receiver
                } else {
                    self.b.term(Term::Cast(owner.receiver))
                }
            }
            word if word.starts_with(['$', '_']) => {
                if let Some(index) = word.strip_prefix('$').and_then(|s| s.parse().ok()) {
                    self.b.add_use(node, Place::Excluded(Exclusion::Blank), usage);
                    return self.callback_input(index);
                }
                let of = self.b.name_term(node, place, usage);
                let full = self.b.name(word);
                let stem = self.b.name(&word[1..]);
                self.b.facts.use_names.push((full, stem));
                // An ordinary `_helper(...)` remains a named callee even
                // behind a dot. A receiver can be a wrapper's storage.
                let expression = node.parent().filter(|n| n.kind() == "navigation_suffix")
                    .and_then(|n| n.parent()).unwrap_or(node);
                let called = expression.parent().is_some_and(|n| n.kind() == "call_expression" && first_part(n) == Some(expression));
                if called || usage == Usage::Type { return of; }
                let hint = self.suggest(Term::Element { of, part: Part::Rest });
                self.b.term(Term::Either(hint, of))
            }
            _ => self.b.name_term(node, place, usage),
        }
    }

    /// In `a + b.f()` the grammar places the suffix on `a + b`. Its
    /// receiver is the right operand, not the result of the addition.
    fn infix(&mut self, node: Node) -> TermId {
        let op = node.child_by_field_name("op").or_else(|| token(node, "..."));
        let mut value = Builder::unknown();
        let mut cursor = node.walk();
        for part in node.children(&mut cursor) {
            if Some(part) == op {
                // Operators are independent names, even when they touch an
                // operand. Their declarations do not prove which overload runs.
                self.b.add_use(part, Place::Unplaced, Usage::Perhaps);
            } else if part.is_named() && !part.is_extra() {
                value = self.node(part);
            }
        }
        let suffix = node.parent().is_some_and(|up| {
            matches!(up.kind(), "navigation_expression" | "call_expression") && first_part(up) == Some(node)
        });
        if suffix { value } else { Builder::unknown() }
    }

    fn navigation(&mut self, node: Node, expected: TermId) -> TermId {
        let Some(target) = node.child_by_field_name("target").or_else(|| first_part(node)) else { return Builder::unknown() };
        let of = self.expecting(target, expected);
        let suffix = child(node, "navigation_suffix").and_then(first_part);
        let Some(word) = suffix.filter(|word| is_name(*word)) else { return Builder::unknown() };
        if self.b.text(word) == "self" { return of; }
        let member = self.identifier(word, Place::Member(of), Usage::Read);
        if matches!(self.b.text(word), "first" | "last")
            && !node.parent().is_some_and(|parent| parent.kind() == "call_expression" && first_part(parent) == Some(node)) {
            return self.selection(member);
        }
        member
    }

    fn type_path(&mut self, node: Node) -> TermId {
        let mut base = Builder::unknown();
        let mut place = Place::Bare;
        for part in parts(node) {
            if is_name(part) {
                let before = base;
                base = self.identifier(part, place, Usage::Type);
                if before != Builder::unknown() {
                    match self.b.text(part) {
                        "Type" | "Protocol" => base = self.b.term(Term::TypeOf(before)),
                        // A declared extension is keyed by its final name,
                        // not by the element its owner may also supply.
                        "Element" | "Value" if !node.parent().is_some_and(|n| n.kind() == "class_declaration") => {
                            let part = if self.b.text(part) == "Element" { Part::Each } else { Part::Value };
                            let element = self.b.term(Term::Element { of: before, part });
                            base = self.b.term(Term::Either(base, element));
                        }
                        _ => {}
                    }
                }
                place = Place::Member(base);
            } else if part.kind() == "type_arguments" {
                base = self.collection_type(node, base, part);
            } else {
                self.node(part);
            }
        }
        base
    }
}

impl<'s> Lowering<'s> for Swift<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> { self.b }

    fn read(&mut self, node: Node) -> TermId {
        let expected = std::mem::replace(&mut self.expected, Builder::unknown());
        match node.kind() {
            "import_declaration" => self.import(node),
            "class_declaration" | "protocol_declaration" => self.nominal(node),
            "typealias_declaration" | "associatedtype_declaration" => self.alias(node),
            "macro_declaration" | "operator_declaration" => {
                // The implementation and generated uses need not have source in this module.
                let name = parts(node).find(|part| matches!(part.kind(), "simple_identifier" | "custom_operator"));
                if let Some(word) = name {
                    self.declare(word, DeclKind::Function, self.flags(node) | Flags::OPEN_USES);
                }
                for part in parts(node).filter(|part| Some(*part) != name) { self.node(part); }
            }
            "type_parameter" => self.generic(node),
            "function_declaration" | "protocol_function_declaration" | "init_declaration" | "deinit_declaration"
            | "subscript_declaration" => self.function(node),
            "enum_entry" => self.cases(node),
            "property_declaration" | "protocol_property_declaration" => self.property(node),
            "lambda_literal" => self.closure(node, expected),
            "function_type" => return self.function_type(node),
            "control_transfer_statement" if token(node, "return").is_some() => {
                self.children_expecting(node, self.result);
            }
            "switch_statement" => {
                let before = self.subject;
                self.subject = self.field(node, "expr").unwrap_or_else(Builder::unknown);
                for entry in parts(node).filter(|part| part.kind() == "switch_entry") { self.node(entry); }
                self.subject = before;
            }
            "capture_list_item" | "lambda_parameter" => self.input(node),
            "catch_block" | "computed_setter" | "willset_clause" | "didset_clause" => {
                let scope = self.scope(node, ScopeKind::Block);
                let catch = node.kind() == "catch_block";
                let parameter = child(node, "simple_identifier").filter(|_| !catch);
                if let Some(word) = parameter {
                    self.variable(word, Typing::Written(self.result), 0, Flags::LOCAL.into());
                } else if !catch || node.child_by_field_name("error").is_none() {
                    let given = match node.kind() {
                        "catch_block" => "error",
                        "didset_clause" => "oldValue",
                        _ => "newValue",
                    };
                    let name = self.b.name(given);
                    self.b.facts.scopes[scope].opening = Some(Opening::Implicit(name));
                }
                for part in parts(node).filter(|part| Some(*part) != parameter) { self.node(part); }
                self.b.leave();
            }
            "switch_entry" => {
                let outer = self.b.scope();
                let scope = self.scope(node, ScopeKind::Block);
                let first = self.b.facts.decls.len();
                self.children(node);
                // Multiple alternatives bind the same names in one body.
                if parts(node).filter(|p| p.kind() == "switch_pattern").nth(1).is_some() {
                    for decl in &mut self.b.facts.decls.as_mut_slice()[first..] {
                        if decl.scope == scope { decl.flags |= Flags::OPEN_USES; }
                    }
                }
                self.b.stand_in(outer);
            }
            "statements" | "computed_getter" | "do_statement" => {
                let outer = self.b.scope();
                self.scope(node, ScopeKind::Block);
                let expression = node.kind() == "statements" && node.named_child_count() == 1
                    && node.parent().is_some_and(|p| matches!(p.kind(), "computed_getter" | "function_body" | "computed_property"));
                if expression { self.children_expecting(node, self.result); } else { self.children(node); }
                self.b.stand_in(outer);
            }
            "for_statement" => self.iteration(node),
            "guard_statement" | "if_statement" | "while_statement" => self.condition(node),
            "pattern" => self.pattern(node, false, self.subject, 0, Flags::default().into()),
            "simple_identifier" if node.parent().is_some_and(|p| p.kind() == "tuple_type_item")
                && calls::followed_by(node, ":") => {
                self.b.add_use(node, Place::Excluded(Exclusion::Description), Usage::Read);
            }
            "self_expression" | "simple_identifier" => return self.identifier(node, Place::Bare, Usage::Read),
            "super_expression" => return self.owner.map_or(Builder::unknown(), |owner| owner.parent),
            "type_identifier" => return self.identifier(node, Place::Bare, Usage::Type),
            "identifier" | "user_type" => return self.type_path(node),
            "navigation_expression" => return self.navigation(node, expected),
            "array_type" | "dictionary_type" | "tuple_type" | "array_literal" | "dictionary_literal" | "tuple_expression" => {
                return self.collection(node, expected);
            }
            "equality_expression" | "comparison_expression" | "nil_coalescing_expression" => return self.comparison(node),
            "ternary_expression" => {
                self.field(node, "condition");
                let values: Vec<_> = parts(node).skip(1).map(|part| self.expecting(part, expected)).collect();
                let list = self.b.list(&values);
                return self.b.term(Term::OneOf(list));
            }
            "additive_expression" | "multiplicative_expression" | "infix_expression"
            | "range_expression" | "open_end_range_expression" | "conjunction_expression" | "disjunction_expression" => {
                return self.infix(node);
            }
            "key_path_expression" => {
                if node.named_child_count() == 0 { return self.suggest(Term::Element { of: expected, part: Part::Nth(0) }); }
                let ty = self.type_path(node);
                return self.b.term(Term::Cast(ty));
            }
            "constructor_expression" | "call_expression" => return self.call(node, expected),
            "prefix_expression" if token(node, ".").is_some() => {
                if let Some(word) = first_part(node).filter(|part| is_name(*part)) {
                    return self.leading(word, expected);
                }
            }
            "assignment" => {
                let target = self.field(node, "target").unwrap_or_else(Builder::unknown);
                self.b.set_usage(target, Usage::Write);
                if let Some(value) = node.child_by_field_name("result") { self.expecting(value, target); }
            }
            "as_expression" => {
                self.field(node, "expr");
                let ty = self.field(node, "name").unwrap_or_else(Builder::unknown);
                return self.b.term(Term::Cast(ty));
            }
            "optional_type" | "implicitly_unwrapped_optional_type" => {
                let inner = self.children_expecting(node, expected);
                return self.b.term(Term::Optional(inner));
            }
            "directly_assignable_expression" | "prefix_expression" | "postfix_expression" | "try_expression"
            | "await_expression" | "existential_type"
            | "opaque_type" | "type_annotation" | "inheritance_specifier" | "metatype" | "tuple_type_item" => {
                return self.children_expecting(node, expected);
            }
            "directive" | "macro_invocation" | "navigation_suffix" | "value_argument_label" | "statement_label" => {}
            _ => self.children(node),
        }
        Builder::unknown()
    }
}
