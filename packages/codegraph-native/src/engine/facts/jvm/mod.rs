//! Java syntax. The package and its imports belong to the file, while the members of each type
//! live under the same path in every file. Only a local declaration binds a bare name directly.
mod comments;
mod declarations;
pub(crate) mod kotlin;
mod statements;

use super::lowering::Lowering;
use super::*;
pub(crate) use comments::names_in_comment;
use tree_sitter::Node;

pub(crate) const NOT_NAMES: &[&str] = &[
    "asterisk",
    "boolean_type",
    "character_literal",
    "decimal_floating_point_literal",
    "decimal_integer_literal",
    "escape_sequence",
    "false",
    "floating_point_type",
    "hex_floating_point_literal",
    "hex_integer_literal",
    "binary_integer_literal",
    "integral_type",
    "null_literal",
    "octal_integer_literal",
    "requires_modifier",
    "super",
    "this",
    "true",
    "underscore_pattern",
    "void_type",
];

/// Java identifiers compare without identifier-ignorable controls or Unicode format characters.
pub(crate) fn normal(name: std::borrow::Cow<'_, str>) -> std::borrow::Cow<'_, str> {
    let ignorable = |c: char| {
        matches!(c as u32,
        0..=8 | 14..=27 | 0x7f..=0x9f | 0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 | 0x180e | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 | 0x2066..=0x206f | 0xfeff | 0xfff9..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f | 0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a | 0xe0001 | 0xe0020..=0xe007f)
    };
    if name.chars().any(ignorable) {
        return name.replace(ignorable, "").into();
    }
    name
}

/// The property part of a bean accessor or a Spring Data query.
pub(crate) fn property(text: &str, prefixes: &[&str]) -> Option<String> {
    let part = prefixes.iter().find_map(|prefix| text.strip_prefix(prefix))?;
    let first = part.chars().next().filter(|ch| ch.is_uppercase())?;
    if part.chars().nth(1).is_some_and(char::is_uppercase) {
        return Some(part.to_owned());
    }
    Some(format!("{}{}", first.to_lowercase(), &part[first.len_utf8()..]))
}
pub(crate) const CONSTRUCTOR: &str = "<init>";
pub(crate) const QUERIES: &[&str] =
    &["findBy", "findAllBy", "getBy", "readBy", "countBy", "deleteBy", "existsBy", "queryBy", "removeBy"];

/// A diagnostic text is not a key. Only arguments of calls can be lookups.
pub(crate) fn is_message(call: Node, source: &str) -> bool {
    let get = |key| field(call, key).map(|node| &source[node.byte_range()]).unwrap_or_default();
    if call.kind() == "object_creation_expression" {
        return get("type").ends_with("Exception") || get("type").ends_with("Error");
    }
    let method = get("name");
    let guards = "check checkState checkArgument checkNotNull requireNonNull assertTrue assertFalse assertEquals";
    guards.split_ascii_whitespace().any(|word| word == method)
        || matches!(get("object"), "log" | "logger" | "LOG" | "LOGGER" | "System.err" | "System.out")
            && matches!(method, "info" | "debug" | "warn" | "error" | "trace" | "log" | "print" | "println")
}
/// Even if the parser cannot read the file, its words may declare names in its package.
pub(crate) fn skim(source: &str, b: &mut Builder) {
    let mut text = source.trim_start_matches('\u{feff}').trim_start();
    while text.starts_with("//") || text.starts_with("/*") {
        let end = if text.starts_with("//") { "\n" } else { "*/" };
        let Some((_, rest)) = text.split_once(end) else { return };
        text = rest.trim_start();
    }
    let package = text
        .strip_prefix("package")
        .and_then(|rest| rest.strip_prefix(char::is_whitespace))
        .and_then(|rest| rest.trim_start().split([';', ' ', '\t', '\n', '\r']).next());
    b.facts.package = package.map(|name| b.name(name));
    b.enter_value(package.map_or(ROOT_PATH, package_path));
    b.open(ScopeKind::Namespace, b.byte_span(&(0..source.len())));
    b.leave_container();
}
pub(crate) fn lower(root: Node, b: &mut Builder) {
    let mut java = Java { b, components: Vec::new(), selector: Builder::unknown() };
    java.node(root);
    // Java translates escapes before tokenising. The grammar may split one name
    // across an error and a valid identifier; keep the whole spelling as a doubt.
    if root.has_error() && b.source.contains("\\u") {
        let names: Vec<_> = spelling::words(b.source)
            .filter_map(|range| {
                let word = &b.source[range.clone()];
                word.contains("\\u").then(|| Beside::new(&normal(spelling::canonical(word)), b.byte_span(&range)))
            })
            .collect();
        b.beside(&names);
    }
}

struct Java<'b, 's> {
    b: &'b mut Builder<'s>,
    /// A compact constructor implicitly declares the parameters that the record wrote.
    components: Vec<DeclId>,
    selector: TermId,
}

fn has(node: Node, kind: &str) -> bool {
    (0..node.child_count() as u32).filter_map(|i| node.child(i)).any(|n| n.kind() == kind)
}
fn child<'t>(node: Node<'t>, kind: &str) -> Option<Node<'t>> {
    parts(node).find(|n| n.kind() == kind)
}
fn field<'t>(node: Node<'t>, key: &str) -> Option<Node<'t>> {
    node.child_by_field_name(key)
}
fn is_annotation(node: Node) -> bool {
    matches!(node.kind(), "annotation" | "marker_annotation")
}
fn is_name(node: Node) -> bool {
    matches!(node.kind(), "identifier" | "type_identifier")
}
/// What stands before the dot of `lib.Item`. Other files look the type up by the path of its package, because only this
/// one knows what else has the name of a word in it.
fn packaged(b: &mut Builder, before: TermId) -> TermId {
    fn path(b: &Builder, of: TermId) -> Option<TypePath> {
        let Term::Name(id) = b.facts.terms[of] else { return None };
        let each = &b.facts.uses[id];
        let around = match each.place {
            Place::Bare if b.meant(each.scope, each.name).0.is_none() => ROOT_PATH,
            Place::Member(of) => match b.facts.terms[of] {
                Term::Cast(space) => if let Term::Space(path) = b.facts.terms[space] { path } else { return None },
                _ => path(b, of)?,
            },
            _ => return None,
        };
        let is_package = b.facts.text(each.name).starts_with(char::is_lowercase);
        is_package.then(|| path_of(around, b.facts.name(each.name)))
    }
    let Some(path) = path(b, before) else { return before };
    let space = b.term(Term::Space(path));
    b.term(Term::Cast(space))
}
fn is_path(node: Node) -> bool {
    is_name(node) || matches!(node.kind(), "scoped_identifier" | "scoped_type_identifier")
}

impl<'s> Lowering<'s> for Java<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }
    fn read(&mut self, node: Node) -> TermId {
        let unknown = Builder::unknown();
        match node.kind() {
            "program" => self.program(node),
            "package_declaration" => self.package(node),
            "import_declaration" => self.import(node),
            "class_declaration"
            | "interface_declaration"
            | "record_declaration"
            | "annotation_type_declaration"
            | "enum_declaration" => self.named_type(node),
            "class_body" | "interface_body" | "enum_body" | "annotation_type_body" | "enum_body_declarations" => {
                self.children(node)
            }
            "method_declaration"
            | "constructor_declaration"
            | "compact_constructor_declaration"
            | "annotation_type_element_declaration" => self.method(node),
            "enum_constant" => self.constant(node),
            "field_declaration" | "constant_declaration" | "local_variable_declaration" => self.variables(node),
            "identifier" => return self.b.name_term(node, Place::Bare, Usage::Read),
            "type_identifier" | "scoped_type_identifier" | "scoped_identifier" => return self.path(node, Usage::Type),
            "annotation" | "marker_annotation" => {
                let ty = field(node, "name").map_or(unknown, |name| self.path(name, Usage::Type));
                if let Some(args) = field(node, "arguments") {
                    for arg in parts(args) {
                        if arg.kind() == "element_value_pair" {
                            self.b.add_name(field(arg, "key"), Place::Key(ty), Usage::Read);
                            self.field(arg, "value");
                        } else {
                            self.node(arg);
                        }
                    }
                }
            }
            "generic_type" => {
                let base = self.content(node);
                return self.applied(child(node, "type_arguments"), base);
            }
            "annotated_type" => {
                let mut ty = unknown;
                for item in parts(node) {
                    ty = self.node(item);
                }
                return ty;
            }
            "integral_type" | "floating_point_type" | "boolean_type" | "void_type" => {
                let name = self.b.name(self.b.text(node));
                return self.b.term(Term::BuiltIn(name));
            }
            "array_type" => {
                let ty = self.field(node, "element").unwrap_or(unknown);
                return self.array(ty, field(node, "dimensions"));
            }
            "array_creation_expression" => {
                let mut ty = unknown;
                for part in parts(node) {
                    match part.kind() {
                        "dimensions" => ty = self.array(ty, Some(part)),
                        "dimensions_expr" => {
                            self.children(part);
                            ty = self.b.term(Term::Sequence(ty));
                        }
                        "array_initializer" | "annotation" | "marker_annotation" => {
                            self.node(part);
                        }
                        _ => ty = self.node(part),
                    }
                }
                return self.b.term(Term::Cast(ty));
            }
            "array_access" => {
                let of = self.field(node, "array").unwrap_or(unknown);
                self.field(node, "index");
                return self.b.term(Term::Element { of, part: Part::Value });
            }
            "cast_expression" => {
                let ty = self.field(node, "type").unwrap_or(unknown);
                for each in parts(node).skip(1) {
                    self.supplied(each, ty);
                }
                return self.b.term(Term::Cast(ty));
            }
            "field_access" => return self.access(node, Usage::Read),
            "method_invocation" | "object_creation_expression" | "explicit_constructor_invocation" => {
                return self.call(node)
            }
            "method_reference" => return self.method_reference(node, unknown),
            "parenthesized_expression" => return self.content(node),
            "class_literal" => {
                let ty = self.content(node);
                let class = self.b.name("Class");
                let base = self.b.term(Term::BuiltIn(class));
                let args = self.b.list(&[ty]);
                let literal = self.b.term(Term::Applied { base, args });
                return self.b.term(Term::Cast(literal));
            }
            "return_statement" => {
                let owner = self.b.facts.scopes_from(self.b.scope()).find(|(_, s)| s.kind == ScopeKind::Function);
                let method = owner.and_then(|(_, scope)| scope.decl);
                let signature = method.and_then(|decl| self.b.facts.decls[decl].signature);
                let result =
                    signature.and_then(|sig| self.b.facts.list(self.b.facts.signatures[sig].results).first().copied());
                for value in parts(node) {
                    self.supplied(value, result.unwrap_or(unknown));
                }
            }
            "assignment_expression" | "update_expression" => {
                let mut each = parts(node);
                if let Some(left) = each.next() {
                    match left.kind() {
                        "identifier" => {
                            self.b.add_use(left, Place::Bare, Usage::Write);
                        }
                        "field_access" => {
                            self.access(left, Usage::Write);
                        }
                        _ => {
                            self.node(left);
                        }
                    }
                }
                for part in each {
                    self.node(part);
                }
            }
            "switch_expression" => {
                let selector = self.field(node, "condition").unwrap_or(unknown);
                let old = std::mem::replace(&mut self.selector, selector);
                self.field(node, "body");
                self.selector = old;
            }
            "switch_label" => {
                for choice in parts(node) {
                    if choice.kind() == "identifier" {
                        self.b.add_use(choice, Place::KeyOrName(self.selector), Usage::Read);
                    } else {
                        self.node(choice);
                    }
                }
            }
            "null_literal" => return self.literal("null"),
            "true" | "false" => return self.literal("boolean"),
            "string_literal" => {
                self.children(node);
                return self.literal("String");
            }
            "character_literal" => return self.literal("char"),
            "decimal_integer_literal" | "hex_integer_literal" | "octal_integer_literal" | "binary_integer_literal" => {
                return self.literal(if self.b.text(node).ends_with(['l', 'L']) { "long" } else { "int" })
            }
            "decimal_floating_point_literal" | "hex_floating_point_literal" => {
                return self.literal(if self.b.text(node).ends_with(['f', 'F']) { "float" } else { "double" })
            }
            "super" => return self.superclass(None),
            "this" => {
                let class = self
                    .b
                    .facts
                    .scopes_from(self.b.scope())
                    .find(|(_, s)| s.kind == ScopeKind::Type)
                    .map(|(_, s)| s.container);
                if let Some(class) = class {
                    return self.b.term(Term::This { class, instance: true });
                }
            }
            "lambda_expression" => return self.lambda(node, unknown),
            "block"
            | "constructor_body"
            | "switch_block"
            | "switch_rule"
            | "switch_block_statement_group"
            | "catch_clause" => self.scoped(node, |this| this.children(node)),
            "enhanced_for_statement" | "try_with_resources_statement" => self.header(node),
            "catch_formal_parameter" | "resource" => self.header_name(node),
            "if_statement" | "while_statement" | "ternary_expression" | "for_statement" => return self.branch(node),
            "instanceof_expression" | "binary_expression" => {
                self.condition(node);
            }
            "record_pattern" | "type_pattern" | "record_pattern_component" => {
                self.pattern(node);
            }
            "labeled_statement" | "break_statement" | "continue_statement" => self.label(node),
            "module_declaration" => {
                for part in parts(node) {
                    if is_path(part) {
                        self.describe(part);
                    } else {
                        self.node(part);
                    }
                }
            }
            "exports_module_directive" | "opens_module_directive" | "requires_module_directive" => self.describe(node),
            "provides_module_directive" | "uses_module_directive" => {
                for name in parts(node) {
                    self.path(name, Usage::Type);
                }
            }
            "modifiers"
            | "argument_list"
            | "annotation_argument_list"
            | "array_initializer"
            | "assert_statement"
            | "dimensions"
            | "dimensions_expr"
            | "do_statement"
            | "element_value_array_initializer"
            | "expression_statement"
            | "finally_clause"
            | "guard"
            | "module_body"
            | "pattern"
            | "permits"
            | "resource_specification"
            | "static_initializer"
            | "string_interpolation"
            | "synchronized_statement"
            | "template_expression"
            | "throw_statement"
            | "throws"
            | "try_statement"
            | "type_arguments"
            | "type_bound"
            | "type_list"
            | "unary_expression"
            | "wildcard"
            | "yield_statement" => self.children(node),
            // Literals carry no names. Unrecognized syntax stays with the accounting walk.
            _ => {}
        }
        unknown
    }
}

impl Java<'_, '_> {
    fn scoped<T>(&mut self, node: Node, work: impl FnOnce(&mut Self) -> T) -> T {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        let value = work(self);
        self.b.leave();
        value
    }

    fn describe(&mut self, node: Node) {
        if is_name(node) {
            self.b.add_use(node, Place::Excluded(Exclusion::PackageClause), Usage::Read);
        } else {
            for part in parts(node) {
                self.describe(part);
            }
        }
    }
    fn program(&mut self, node: Node) {
        let mut package = ROOT_PATH;
        if let Some(decl) = child(node, "package_declaration") {
            if let Some(name) = parts(decl).find(|p| is_path(*p)) {
                let mut text = String::new();
                self.spelling(name, &mut text);
                package = package_path(&text);
                self.b.facts.package = Some(self.b.name(&text));
            }
        }
        let scope = self.b.enter(ScopeKind::Namespace, self.b.span(node));
        self.b.facts.scopes[scope].container = package;
        let space = self.b.term(Term::Space(package));
        self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(space));
        self.b.enter_value(package);
        if let Some(clause) = child(node, "package_declaration") {
            self.documented(clause, scope);
        }
        self.children(node);
        self.b.leave_container();
        self.b.leave();
    }
    fn package(&mut self, node: Node) {
        for part in parts(node) {
            if is_annotation(part) {
                self.node(part);
            } else {
                self.describe(part);
            }
        }
    }
    fn spelling(&self, node: Node, out: &mut String) {
        if is_name(node) {
            if !out.is_empty() {
                out.push('.');
            }
            out.push_str(&normal(self.b.text(node).into()));
        } else {
            for part in parts(node) {
                self.spelling(part, out);
            }
        }
    }
    fn import(&mut self, node: Node) {
        let Some(path) = parts(node).find(|p| is_path(*p)) else { return };
        let mut text = String::new();
        self.spelling(path, &mut text);
        let star = child(node, "asterisk").is_some();
        let is_static = has(node, "static");
        let name = field(path, "name").unwrap_or(path);
        let kind = if star { ImportKind::Star } else { ImportKind::Named(self.b.spelled(name).1) };
        let mut import = Import::new(text.into(), kind, self.b.scope());
        import.type_only = !is_static;
        import.imported_span = (!star).then(|| self.b.span(name));
        self.b.import(import);
        let root = self.b.term(Term::Space(ROOT_PATH));
        self.absolute(path, root, (is_static && !star).then_some(name));
    }
    /// In an import a package name starts at the root, never at another import.
    fn absolute(&mut self, node: Node, mut parent: TermId, member: Option<Node>) -> TermId {
        if is_name(node) {
            let usage = if member == Some(node) { Usage::Either } else { Usage::Type };
            return self.b.name_term(node, Place::Key(parent), usage);
        }
        for part in parts(node) {
            parent = self.absolute(part, parent, member);
        }
        parent
    }
    fn path(&mut self, node: Node, usage: Usage) -> TermId {
        if is_name(node) {
            return self.b.name_term(node, Place::Bare, usage);
        }
        let mut of = None;
        for part in parts(node) {
            if is_annotation(part) {
                self.node(part);
                continue;
            }
            let term = match of {
                Some(before) if is_name(part) => {
                    let of = if usage == Usage::Type { packaged(self.b, before) } else { before };
                    self.b.name_term(part, Place::Member(of), usage)
                }
                _ => self.node(part),
            };
            of = Some(term);
        }
        of.unwrap_or_else(Builder::unknown)
    }
    fn array(&mut self, mut ty: TermId, dims: Option<Node>) -> TermId {
        if let Some(dims) = dims {
            self.children(dims);
            for _ in (0..dims.child_count() as u32).filter(|i| dims.child(*i).is_some_and(|n| n.kind() == "[")) {
                ty = self.b.term(Term::Sequence(ty));
            }
        }
        ty
    }
    /// In front of a dot, a value takes precedence over a type of the same name.
    fn receiver(&mut self, node: Node) -> TermId {
        if is_name(node) {
            return self.b.name_term(node, Place::Bare, Usage::ElementName);
        }
        if node.kind() == "field_access" {
            return self.access(node, Usage::ElementName);
        }
        self.node(node)
    }
    // T.super names the superclass of an enclosing class T, but the default methods
    // of T itself for a superinterface. Both qualifiers are types, never local values.
    fn superclass(&self, qualifier: Option<TermId>) -> TermId {
        let facts = &self.b.facts;
        let name = qualifier.and_then(|term| name_in(facts, term)).map(|id| facts.name(facts.uses[id].name));
        let class = facts.scopes_from(self.b.scope()).find(|(_, s)| {
            s.kind == ScopeKind::Type
                && name.is_none_or(|n| s.decl.is_some_and(|id| facts.name(facts.decls[id].name) == n))
        });
        let Some((_, class)) = class else { return qualifier.unwrap_or_else(Builder::unknown) };
        facts
            .bases
            .iter()
            .rev()
            .find(|b| b.of == class.container && b.kind == BaseKind::Extends)
            .map_or_else(Builder::unknown, |b| b.term)
    }
    fn object(&mut self, node: Node, head: Node) -> TermId {
        if head.kind() != "super" && child(node, "super").is_some() {
            let of = self.path(head, Usage::Type);
            return self.superclass(Some(of));
        }
        self.receiver(head)
    }
    fn access(&mut self, node: Node, usage: Usage) -> TermId {
        let of = field(node, "object").map_or_else(Builder::unknown, |head| self.object(node, head));
        if field(node, "field").is_some_and(|p| p.kind() == "this") {
            return self.b.term(Term::Cast(of));
        }
        let Some(name) = field(node, "field").filter(|n| is_name(*n)) else { return Builder::unknown() };
        self.b.name_term(name, Place::Member(of), usage)
    }
    fn literal(&mut self, name: &str) -> TermId {
        let name = self.b.name(name);
        let ty = self.b.term(Term::BuiltIn(name));
        self.b.term(Term::Cast(ty))
    }

    fn method_reference(&mut self, node: Node, target: TermId) -> TermId {
        let mut items = parts(node);
        let Some(receiver) = items.next() else { return Builder::unknown() };
        let value = self.receiver(receiver);
        for name in items {
            if is_name(name) {
                if self.b.text(name) == "valueOf" {
                    self.b.facts.derived.push(value);
                }
                let key = self.b.term(Term::WithTarget { value, target });
                return self.b.name_term(name, Place::Key(key), Usage::Read);
            }
            self.node(name);
        }
        Builder::unknown()
    }
    fn supplied(&mut self, node: Node, wanted: TermId) -> TermId {
        match node.kind() {
            "lambda_expression" => self.lambda(node, wanted),
            "method_reference" => self.method_reference(node, wanted),
            _ => self.node(node),
        }
    }
    fn call(&mut self, node: Node) -> TermId {
        let unknown = Builder::unknown();
        let mut of = None;
        let mut callee = unknown;
        let mut args = List::default();
        let mut body = None;
        let mut types = None;
        let construct = node.kind() == "object_creation_expression";
        for part in parts(node) {
            if Some(part) == field(node, "arguments") {
                let given: Vec<_> = parts(part)
                    .enumerate()
                    .map(|(i, arg)| {
                        if matches!(arg.kind(), "lambda_expression" | "method_reference") {
                            let wanted = self.b.term(Term::Element { of: callee, part: Part::Nth(i as u32) });
                            self.supplied(arg, wanted)
                        } else {
                            self.node(arg)
                        }
                    })
                    .collect();
                args = self.b.list(&given);
            } else if Some(part) == field(node, "name") {
                let place = of.map_or(Place::Bare, Place::Member);
                callee = self.b.name_term(part, place, Usage::Call(None));
                if let Some((prefix, _)) =
                    self.b.text(part).rsplit_once('$').filter(|(p, s)| !p.is_empty() && !s.is_empty())
                {
                    let full = self.b.name(self.b.text(part));
                    let base = self.b.name(prefix);
                    self.b.facts.use_names.push((full, base));
                }
                if let Some(args) = types {
                    callee = self.b.term(Term::Applied { base: callee, args });
                }
            } else if Some(part) == field(node, "type") {
                callee = match of {
                    Some(owner) if is_name(part) => self.b.name_term(part, Place::Member(owner), Usage::Type),
                    _ => self.node(part),
                };
            } else if part.kind() == "class_body" {
                body = Some(part);
            } else if part.kind() == "type_arguments" {
                let args: Vec<_> = parts(part).map(|arg| self.node(arg)).collect();
                types = Some(self.b.list(&args));
            } else if is_annotation(part) {
                self.node(part);
            } else if part.kind() != "super" || of.is_none() {
                of = Some(self.object(node, part));
            }
        }
        let n = count(args.len as usize);
        if let Some(name) = name_in(&self.b.facts, callee) {
            self.b.facts.uses[name].usage = if construct { Usage::Construct(n) } else { Usage::Call(n) };
        }
        if let Some(body) = body {
            let class = self.anonymous(body, callee, None);
            return self.b.term(Term::This { class, instance: true });
        }
        if construct {
            return self.b.term(Term::Construct(callee, args));
        }
        enum_reader(self.b, callee, args, &[], || field(node, "arguments").and_then(|a| parts(a).last()));
        self.b.term(Term::Call { callee, args })
    }
}

/// A string literal is checked by spelling. A name from input can select any
/// constant of the receiving enum, including through an imported reader.
fn enum_reader<'t>(
    b: &mut Builder,
    callee: TermId,
    args: List,
    alias: &[(NameId, NameId)],
    argument: impl FnOnce() -> Option<Node<'t>>,
) {
    if args.len > 2 {
        return;
    }
    let Some(id) = name_in(&b.facts, callee) else { return };
    let site = &b.facts.uses[id];
    let name = site.name;
    let real = alias.iter().find(|(local, _)| *local == name).map_or(name, |(_, imported)| *imported);
    let word = b.facts.text(real);
    if !matches!(word, "valueOf" | "enumValueOf") {
        return;
    }
    if let Some(text) = argument() {
        if matches!(text.kind(), "string_literal" | "multiline_string_literal") && !b.text(text).contains(['$', '\\']) {
            return;
        }
    }
    let owner = match (word, b.facts.list(args)) {
        ("enumValueOf", [_]) => {
            let Term::Applied { args, .. } = b.facts.terms[callee] else { return };
            b.facts.list(args).first().copied()
        }
        ("valueOf", [class, _]) => {
            let Term::Cast(ty) = b.facts.terms[*class] else { return };
            let Term::Applied { args, .. } = b.facts.terms[ty] else { return };
            b.facts.list(args).first().copied()
        }
        ("valueOf", [_] | []) => match site.place {
            Place::Member(of) => Some(match b.facts.terms[of] {
                Term::Cast(ty) => ty,
                _ => of,
            }),
            Place::Bare => {
                // Generated methods have no declaration to resolve. A static import
                // still gives the full path of the enum that owns the reader.
                let here = b.facts.scopes_from(site.scope).find_map(|(_, scope)| {
                    let ty = &b.facts.decls[scope.decl?];
                    (ty.kind == DeclKind::Enum).then_some(ty.path)
                });
                let facts = &mut b.facts;
                for (_, import) in facts.imports.iter() {
                    let path = match import.kind {
                        ImportKind::Star if !import.type_only && name == real => &*import.from,
                        ImportKind::Named(id) if id == real && import.local.unwrap_or(id) == name => {
                            let Some((path, _)) = import.from.rsplit_once('.') else { continue };
                            path
                        }
                        _ => continue,
                    };
                    let ty = facts.details.terms.push(Term::Space(of_name(package_path(path))));
                    facts.details.derived.push(ty);
                }
                here.map(|path| b.term(Term::Space(path)))
            }
            _ => None,
        },
        _ => None,
    };
    b.facts.derived.extend(owner);
}

/// A package and a nested type contribute their names in the same order to the path of a type.
pub(crate) fn package_path(name: &str) -> TypePath {
    name.split('.').filter(|part| !part.is_empty()).fold(ROOT_PATH, |path, part| path_of(path, Name::new(part)))
}
