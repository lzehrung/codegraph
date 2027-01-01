//! Swift declarations and expressions. Names in a type body go through the same
//! member lookup as `self.name`, including when the body is an extension.

mod calls;
mod owners;
mod package;
mod patterns;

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
    Swift { b, owner: None, is_static: false }.node(root);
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
                _ => {}
            }
        }
        flags | access
    }

    fn declare(&mut self, node: Node, kind: DeclKind, flags: impl Into<Properties>) -> DeclId {
        let mut flags = flags.into() | Flags::OPEN_USES;
        let at = self.b.span(node).start;
        if !self.b.facts.conditions.is_empty() && self.b.facts.condition_at(at).is_some() {
            flags |= marks::IN_ARM;
        }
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
            "self" | "Self" if place == Place::Bare => {
                let Some(owner) = self.owner else { return Builder::unknown() };
                if self.is_static || self.b.text(node) == "Self" {
                    owner.receiver
                } else {
                    self.b.term(Term::Cast(owner.receiver))
                }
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

    fn navigation(&mut self, node: Node) -> TermId {
        let Some(target) = node.child_by_field_name("target").or_else(|| first_part(node)) else { return Builder::unknown() };
        let of = self.node(target);
        let suffix = child(node, "navigation_suffix").and_then(first_part);
        let Some(word) = suffix.filter(|word| is_name(*word)) else { return Builder::unknown() };
        if self.b.text(word) == "self" { return of; }
        self.identifier(word, Place::Member(of), Usage::Read)
    }

    fn type_path(&mut self, node: Node) -> TermId {
        let mut base = Builder::unknown();
        let mut place = Place::Bare;
        for part in parts(node) {
            if is_name(part) {
                base = self.identifier(part, place, Usage::Type);
                place = Place::Member(base);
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
        match node.kind() {
            "import_declaration" => self.import(node),
            "class_declaration" | "protocol_declaration" => self.nominal(node),
            "typealias_declaration" | "associatedtype_declaration" => self.alias(node),
            "type_parameter" => self.generic(node),
            "function_declaration" | "protocol_function_declaration" | "init_declaration" | "deinit_declaration"
            | "subscript_declaration" => self.function(node),
            "enum_entry" => self.cases(node),
            "property_declaration" | "protocol_property_declaration" => self.property(node),
            "lambda_literal" => {
                let scope = self.scope(node, ScopeKind::Function);
                self.b.facts.scopes[scope].unnamed = Unnamed::Closure;
                self.children(node);
                self.b.leave();
            }
            "capture_list_item" | "lambda_parameter" => self.input(node),
            "statements" | "switch_entry" | "catch_block" | "computed_getter" | "computed_setter"
            | "willset_clause" | "didset_clause" | "do_statement" => {
                let outer = self.b.scope();
                self.scope(node, ScopeKind::Block);
                self.children(node);
                self.b.stand_in(outer);
            }
            "for_statement" => self.iteration(node),
            "guard_statement" | "if_statement" | "while_statement" => self.condition(node),
            "pattern" => self.pattern(node, false, Typing::Unknown, 0, Flags::default().into()),
            "self_expression" | "simple_identifier" => return self.identifier(node, Place::Bare, Usage::Read),
            "super_expression" => return self.owner.map_or(Builder::unknown(), |owner| owner.parent),
            "type_identifier" => return self.identifier(node, Place::Bare, Usage::Type),
            "identifier" | "user_type" => return self.type_path(node),
            "navigation_expression" => return self.navigation(node),
            "additive_expression" | "multiplicative_expression" | "infix_expression"
            | "comparison_expression" | "equality_expression" | "range_expression" | "open_end_range_expression"
            | "conjunction_expression" | "disjunction_expression" | "nil_coalescing_expression" => return self.infix(node),
            "key_path_expression" => {
                let ty = self.type_path(node);
                return self.b.term(Term::Cast(ty));
            }
            "constructor_expression" | "call_expression" => return self.call(node),
            "prefix_expression" if token(node, ".").is_some() => {
                if let Some(word) = first_part(node).filter(|part| is_name(*part)) {
                    return self.identifier(word, Place::Member(Builder::unknown()), Usage::Read);
                }
            }
            "assignment" => {
                if let Some(target) = self.field(node, "target") { self.b.set_usage(target, Usage::Write); }
                self.field(node, "result");
            }
            "directly_assignable_expression" | "prefix_expression" | "postfix_expression" | "try_expression"
            | "await_expression" | "optional_type" | "implicitly_unwrapped_optional_type" | "existential_type"
            | "opaque_type" | "type_annotation" | "inheritance_specifier" | "metatype" => {
                let mut value = Builder::unknown();
                for part in parts(node) {
                    let term = self.node(part);
                    if term != Builder::unknown() { value = term; }
                }
                return value;
            }
            "tuple_expression" if node.named_child_count() == 1 => return self.content(node),
            "directive" | "macro_invocation" | "navigation_suffix" | "value_argument_label" | "statement_label" => {}
            _ => self.children(node),
        }
        Builder::unknown()
    }
}
