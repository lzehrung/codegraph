//! JavaScript and TypeScript syntax to facts: modules and statements. Declarations, expressions and types are in the
//! sibling modules.

mod declarations;
mod expressions;
mod types;

use tree_sitter::Node;

use super::builder::{first_part, parts, parts_of, Builder};
use super::*;

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let receiver = Receiver::default();
    let mut ecma = Ecma { b: builder, receiver, class: None, conditional: None, publishes: false };
    ecma.children(root);
    if ecma.publishes {
        let decls = ecma.b.facts.decls.as_mut_slice();
        for decl in decls.iter_mut().filter(|decl| decl.scope == Builder::module_scope()) {
            decl.flags |= Flags::EXPORTED;
        }
    }
}

struct Ecma<'b, 's> {
    b: &'b mut Builder<'s>,
    receiver: Receiver,
    /// The class whose body this is in, also where `this` is something else.
    class: Option<TypePath>,
    /// The conditional type around the current place, which `infer` declares into.
    conditional: Option<(ScopeId, TypePath)>,
    /// Whether the file assigns to `module.exports`, whose contents nothing here follows.
    publishes: bool,
}

/// What `this` and `super` stand for at the current place.
#[derive(Clone, Copy, Default)]
struct Receiver {
    class: Option<TypePath>,
    /// The written base of the class.
    base: Option<TermId>,
    is_static: bool,
}

/// Where a binding pattern declares its names.
#[derive(Clone, Copy)]
struct Binding {
    flags: Flags,
    scope: ScopeId,
}

fn has_token(node: Node, kind: &str) -> bool {
    let mut cursor = node.walk();
    let found = node.children(&mut cursor).any(|child| child.kind() == kind);
    found
}

/// The token that spells a property name, or nothing for a computed or a numeric one.
fn key_name(node: Node) -> Option<Node> {
    match node.kind() {
        "string" => {
            node.named_child(0).filter(|text| text.kind() == "string_fragment" && node.named_child_count() == 1)
        }
        "computed_property_name" | "number" => None,
        _ => Some(node),
    }
}

/// Whether a namespace has no value of its own, so that a value of the same name is something else.
fn holds_types_only(body: Node) -> bool {
    parts(body).into_iter().all(|part| match part.kind() {
        "interface_declaration" | "type_alias_declaration" => true,
        "export_statement" | "expression_statement" => holds_types_only(part),
        "internal_module" => part.child_by_field_name("body").is_none_or(holds_types_only),
        _ => false,
    })
}

impl Ecma<'_, '_> {
    /// Reads any node. Expressions and types return their term; everything else returns the unknown term.
    fn node(&mut self, node: Node) -> TermId {
        let term = if self.b.deeper() { self.read(node) } else { Builder::unknown() };
        self.b.shallower();
        term
    }

    fn children(&mut self, node: Node) {
        for child in parts(node) {
            self.node(child);
        }
    }

    /// Reads the one part that brackets or a prefix stand around.
    fn content(&mut self, node: Node) -> TermId {
        first_part(node).map_or(Builder::unknown(), |inner| self.node(inner))
    }

    fn field(&mut self, node: Node, field: &str) -> Option<TermId> {
        node.child_by_field_name(field).map(|child| self.node(child))
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "import_statement" => self.import(node),
            "export_statement" => self.export(node),
            "statement_block" | "switch_body" | "for_statement" => self.scoped(node),
            "for_in_statement" => self.for_in(node),
            "catch_clause" => self.catch(node),
            "labeled_statement" => {
                if let Some(label) = node.child_by_field_name("label") {
                    self.b.declare(label, DeclKind::Label, Flags::default());
                }
                self.field(node, "body");
            }
            "statement_identifier" => {
                self.b.add_use(node, Place::Label, Usage::Read);
            }
            "lexical_declaration" | "variable_declaration" => {
                let hoisted = node.kind() == "variable_declaration";
                let scope = if hoisted { self.b.function_scope() } else { self.b.scope() };
                for declarator in parts(node) {
                    self.variable(declarator, scope);
                }
            }
            "function_declaration" | "generator_function_declaration" | "function_signature" => self.function(node),
            "class_declaration" | "abstract_class_declaration" | "class" => return self.class(node),
            "interface_declaration" | "type_alias_declaration" => self.named_type(node),
            "enum_declaration" => self.enumeration(node),
            "internal_module" | "module" => self.namespace(node),
            "ambient_declaration" => {
                let names = parts(node).into_iter().find(|part| part.kind() == "statement_block");
                match names.filter(|_| has_token(node, "global")) {
                    Some(names) => self.names_in(node, Some(names), None),
                    None => self.children(node),
                }
            }
            _ => return self.expression(node),
        }
        Builder::unknown()
    }

    fn scoped(&mut self, node: Node) {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        self.children(node);
        self.b.leave();
    }

    /// `for (const each of all)`, which can also assign to names that exist.
    fn for_in(&mut self, node: Node) {
        let whole = self.b.span(node);
        self.b.enter(ScopeKind::Block, whole);
        let element = self.b.term(Term::Unknown);
        let kind = node.child_by_field_name("kind");
        let scope =
            if kind.is_some_and(|kind| kind.kind() == "var") { self.b.function_scope() } else { self.b.scope() };
        if let Some(left) = node.child_by_field_name("left") {
            self.pattern(left, element, kind.map(|_| Binding { flags: Flags::default(), scope }));
        }
        let of = self.field(node, "right").unwrap_or(Builder::unknown());
        let values = node.child_by_field_name("operator").is_some_and(|operator| operator.kind() == "of");
        self.b.facts.terms[element] =
            if values { Term::Element { of, part: Part::Value } } else { Term::Literal(Literal::String) };
        self.field(node, "body");
        self.b.leave();
    }

    fn catch(&mut self, node: Node) {
        let whole = self.b.span(node);
        let scope = self.b.enter(ScopeKind::Block, whole);
        if let Some(parameter) = node.child_by_field_name("parameter") {
            self.pattern(parameter, Builder::unknown(), Some(Binding { flags: Flags::default(), scope }));
        }
        self.field(node, "type");
        self.field(node, "body");
        self.b.leave();
    }

    /// The text of a string literal without its quotes.
    fn string(&self, node: Node) -> Box<str> {
        self.b.text(node).trim_matches(['"', '\'', '`']).into()
    }

    fn import(&mut self, node: Node) {
        self.b.facts.is_module = true;
        let Some(source) = node.child_by_field_name("source") else { return self.children(node) };
        let from = self.string(source);
        let type_only = has_token(node, "type");
        let count = self.b.facts.imports.len();
        for part in parts(node).into_iter().filter(|part| part.kind() == "import_clause").flat_map(parts) {
            match part.kind() {
                "identifier" => self.bind(&from, ImportKind::Default, None, part, type_only),
                "namespace_import" => {
                    if let Some(name) = part.named_child(0) {
                        self.bind(&from, ImportKind::Namespace, None, name, type_only);
                    }
                }
                _ => {
                    for each in parts(part) {
                        let Some(name) = each.child_by_field_name("name").and_then(key_name) else { continue };
                        let kind = ImportKind::Named(self.b.name(self.b.text(name)));
                        let local = each.child_by_field_name("alias").unwrap_or(name);
                        self.bind(&from, kind, Some(name), local, type_only || has_token(each, "type"));
                    }
                }
            }
        }
        if self.b.facts.imports.len() == count {
            self.load(from, ImportKind::Effect);
        }
    }

    /// An import that binds nothing here.
    fn load(&mut self, from: Box<str>, kind: ImportKind) {
        self.b.import(Import { from, kind, local: None, local_span: None, imported_span: None, type_only: false });
    }

    fn bind(&mut self, from: &str, kind: ImportKind, imported: Option<Node>, local: Node, type_only: bool) {
        let name = self.b.name(self.b.text(local));
        let id = self.b.import(Import {
            from: from.into(),
            kind,
            local: Some(name),
            local_span: Some(self.b.span(local)),
            imported_span: imported.map(|name| self.b.span(name)),
            type_only,
        });
        if let Some(name) = imported {
            self.b.add_use(name, Place::Import(id), Usage::Either);
        }
        if imported != Some(local) {
            self.b.add_use(local, Place::ImportAlias(id), Usage::Either);
        }
    }

    fn export(&mut self, node: Node) {
        // A namespace exports its names to those who go through it, which its container already says.
        if self.b.scope() != Builder::module_scope() {
            return self.children(node);
        }
        self.b.facts.is_module = true;
        let from = node.child_by_field_name("source").map(|source| self.string(source));
        let is_default = has_token(node, "default");
        let type_only = has_token(node, "type");
        let mut names_itself = false;
        for part in parts(node) {
            match (part.kind(), &from) {
                ("export_clause", _) => {
                    for each in parts(part) {
                        self.export_name(each, from.as_deref(), type_only || has_token(each, "type"));
                    }
                    names_itself = true;
                }
                ("namespace_export", Some(from)) => {
                    let Some(name) = part.named_child(0) else { continue };
                    let export = self.publish(name, ExportTarget::Namespace { from: from.clone() }, type_only);
                    self.b.add_use(name, Place::ExportAlias(export), Usage::Either);
                    names_itself = true;
                }
                ("string", _) => {}
                ("identifier", _) if is_default => {
                    let name = self.b.name(self.b.text(part));
                    self.b.add_use(part, Place::Bare, Usage::Either);
                    self.publish_as("default", ExportTarget::Local(name), type_only);
                }
                _ => self.export_declared(part, is_default),
            }
        }
        if let (Some(from), false) = (from, names_itself) {
            self.b.facts.exports.push(Export { name: None, target: ExportTarget::Star { from }, type_only });
        }
    }

    /// `name as alias`, taken from this module or, with `from`, from another one.
    fn export_name(&mut self, node: Node, from: Option<&str>, type_only: bool) {
        let Some(name) = node.child_by_field_name("name").and_then(key_name) else { return };
        let alias = node.child_by_field_name("alias").and_then(key_name);
        let known = self.b.name(self.b.text(name));
        let target = match from {
            Some(from) => ExportTarget::From { from: from.into(), imported: known },
            None => ExportTarget::Local(known),
        };
        let export = self.publish(alias.unwrap_or(name), target, type_only);
        let place = if from.is_some() { Place::ReExport(export) } else { Place::Bare };
        self.b.add_use(name, place, Usage::Either);
        if let Some(alias) = alias {
            self.b.add_use(alias, Place::ExportAlias(export), Usage::Either);
        }
    }

    fn publish(&mut self, name: Node, target: ExportTarget, type_only: bool) -> ExportId {
        self.publish_as(self.b.text(name), target, type_only)
    }

    fn publish_as(&mut self, name: &str, target: ExportTarget, type_only: bool) -> ExportId {
        let name = Some(self.b.name(name));
        self.b.facts.exports.push(Export { name, target, type_only })
    }

    /// Reads a declaration and exports the module-level names it declares.
    fn export_declared(&mut self, node: Node, is_default: bool) {
        let first = self.b.facts.decls.len();
        self.node(node);
        for index in first..self.b.facts.decls.len() {
            let decl = &mut self.b.facts.decls[Id::new(index)];
            if decl.scope != Builder::module_scope() || decl.flags.has(Flags::MEMBER) {
                continue;
            }
            decl.flags |= Flags::EXPORTED;
            let name = decl.name;
            let public = if is_default { self.b.name("default") } else { name };
            let target = ExportTarget::Local(name);
            // The overloads of a function are one export.
            if self.b.facts.exports.as_slice().last().is_some_and(|last| last.name == Some(public)) {
                continue;
            }
            self.b.facts.exports.push(Export { name: Some(public), target, type_only: false });
        }
    }
}
