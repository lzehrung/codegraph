//! Kotlin source files. A package opens declarations from every file of the package;
//! parameters, type parameters and locals are bindings of a particular scope instead.
mod bridge;
mod declarations;
mod documentation;
mod expressions;
mod flow;

use super::{child, enum_reader, field, has, package_path};
use crate::engine::facts::lowering::Lowering;
use crate::engine::facts::*;
pub(crate) use documentation::names_in_comment;
use std::borrow::Cow;
use std::ops::Range;
use tree_sitter::Node;

pub(crate) const NOT_NAMES: &[&str] = &[
    "number_literal",
    "character_literal",
    "escape_sequence",
    "class_modifier",
    "function_modifier",
    "member_modifier",
    "parameter_modifier",
    "inheritance_modifier",
    "property_modifier",
    "platform_modifier",
    "reification_modifier",
    "variance_modifier",
    "visibility_modifier",
    "type_modifiers",
    "use_site_target",
    "super_expression",
    "return_expression",
    "throw_expression",
    "shebang_line",
];

fn spelling(text: &str) -> &str {
    text.strip_prefix('`').and_then(|name| name.strip_suffix('`')).unwrap_or(text)
}

pub(crate) fn normal(name: Cow<'_, str>) -> Cow<'_, str> {
    match name {
        Cow::Borrowed(text) => spelling(text).into(),
        Cow::Owned(text) if text.starts_with('`') => spelling(&text).to_owned().into(),
        name => name,
    }
}

/// The grammar gives a simple template in a regular string as two adjacent content
/// tokens. Raw and multi-dollar strings have actual interpolation nodes instead.
fn identifier(text: &str) -> Option<&str> {
    if let Some(rest) = text.strip_prefix('`') {
        return Some(&text[..rest.find('`')? + 2]);
    }
    if !text.starts_with(|c: char| c == '_' || c.is_alphabetic()) {
        return None;
    }
    let end = text.find(|c: char| c != '_' && !c.is_alphanumeric()).unwrap_or(text.len());
    Some(&text[..end])
}

/// The accounting walk and lowering must see precisely the same span, including
/// backticks, which are part of a use but not part of its identity.
pub(crate) fn token(node: Node, source: &str) -> Option<Range<usize>> {
    let range = node.byte_range();
    match node.kind() {
        "identifier" if source[range.clone()].starts_with('`') => Some(range),
        // A combining mark outside backticks can be a separate error node.
        // Keep the whole word as an open name, not a use of its valid prefix.
        "identifier" => {
            let rest = &source[range.end..];
            if !rest.starts_with(unicode_ident::is_xid_continue) {
                return None;
            }
            let extra = rest.find(|c| !unicode_ident::is_xid_continue(c)).unwrap_or(rest.len());
            Some(range.start..range.end + extra)
        }
        "this_expression" => Some(range.start..range.start + 4),
        "label" if source[range.clone()].ends_with('@') => Some(range.start..range.end - 1),
        "string_content" if node.parent()?.is_error() => Some(range),
        "string_content" if node.parent()?.kind() == "string_literal" => {
            let before = node.prev_sibling()?;
            if before.kind() != "string_content"
                || before.end_byte() != range.start
                || &source[before.byte_range()] != "$"
            {
                return None;
            }
            let name = identifier(&source[range.clone()])?;
            Some(range.start..range.start + name.len())
        }
        _ => None,
    }
}

pub(crate) fn roles<'t>(node: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>, _: &str) -> Option<Roles> {
    if node.kind() == "string_content" && node.parent()?.is_error() {
        return Some(Roles::WORDS);
    }
    // `this@Box` spells no name but the one behind the sign.
    if node.kind() == "this_expression" && child(node, "identifier").is_some() {
        return None;
    }
    // A bare default value is another direct identifier of the same parameter.
    let property = node.kind() == "identifier" && around.next().is_some_and(|p| {
        p.kind() == "class_parameter" && is_property(p) && child(p, "identifier") == Some(node)
    });
    Some(if property { Roles::VALUE | Roles::DECLARES } else { Roles::ANY })
}

fn is_property(node: Node) -> bool {
    has(node, "val") || has(node, "var")
}
fn is_type(node: Node) -> bool {
    matches!(node.kind(), "user_type" | "nullable_type" | "non_nullable_type" | "function_type" | "parenthesized_type")
}
fn is_binding(node: Node) -> bool {
    matches!(node.kind(), "variable_declaration" | "multi_variable_declaration")
}
fn modified(node: Node, b: &Builder, word: &str) -> bool {
    child(node, "modifiers").into_iter().flat_map(parts).any(|m| b.text(m) == word)
}

pub(crate) fn lower(root: Node, b: &mut Builder) {
    let mut kotlin = Kotlin {
        b,
        init: None,
        variant: Flags::default(),
        companion_of: None,
        parents: Vec::new(),
        callback: None,
        enum_aliases: Vec::new(),
        lambdas: Vec::new(),
        flow: flow::Flow::default(),
    };
    kotlin.node(root);
    kotlin.finish_writes();
}
struct Lambda {
    scope: ScopeId,
    label: Option<NameId>,
    callee: TermId,
    implicit: Option<TermId>,
}

struct Kotlin<'b, 's> {
    b: &'b mut Builder<'s>,
    /// Only initializers, delegation and the primary constructor see its non-property parameters.
    init: Option<ScopeId>,
    variant: Flags,
    companion_of: Option<TypePath>,
    /// What the class around the code extends.
    parents: Vec<TermId>,
    callback: Option<(TermId, u32)>,
    enum_aliases: Vec<(NameId, NameId)>,
    lambdas: Vec<Lambda>,
    flow: flow::Flow,
}

impl<'s> Lowering<'s> for Kotlin<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }
    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "source_file" => self.file(node),
            "package_header" => {
                for name in parts(node).flat_map(parts) {
                    self.b.add_use(name, Place::Excluded(Exclusion::PackageClause), Usage::Read);
                }
            }
            "file_annotation" => {
                self.documented(node, self.b.scope());
                self.children(node);
            }
            "import" => self.import(node),
            "class_declaration" | "object_declaration" | "companion_object" | "object_literal" | "type_alias" => {
                return self.class(node);
            }
            "class_body" | "enum_class_body" => self.body(node),
            "enum_entry" => self.entry(node),
            "anonymous_initializer" => self.initializer(node),
            "function_declaration" | "secondary_constructor" | "anonymous_function" => return self.function(node),
            "property_declaration" => self.property(node),
            // Delegation asks for the supplied value, not an element at an index.
            "property_delegate" => {
                let of = self.content(node);
                return self.b.term(Term::Element { of, part: Part::Key });
            }
            "type_parameters" => self.type_parameters(node),
            "function_type" => return self.function_type(node),
            "user_type" => return self.user_type(node),
            "nullable_type" | "non_nullable_type" | "type_projection" | "parenthesized_type" => {
                let mut ty = Builder::unknown();
                for part in parts(node) {
                    let term = self.node(part);
                    if is_type(part) && ty == Builder::unknown() {
                        ty = term;
                    }
                }
                // The grammar wraps both () -> T? and (() -> T)? in nullable_type.
                // Only the parenthesized callback is itself nullable.
                if node.kind() == "nullable_type" && child(node, "function_type").is_none() {
                    return self.b.term(Term::Pointer(ty));
                }
                return ty;
            }
            "identifier" => return self.bare(node, Usage::Read),
            "this_expression" => return self.receiver(node),
            "number_literal"
            | "character_literal"
            | "string_literal"
            | "multi_dollar_string_literal"
            | "multiline_string_literal" => return self.literal(node),
            "index_expression" => {
                let of = self.content(node);
                return self.b.term(Term::Element { of, part: Part::Value });
            }
            "as_expression" => {
                let ty = parts(node).map(|part| self.node(part)).last().unwrap_or_else(Builder::unknown);
                return self.b.term(Term::Cast(ty));
            }
            "unary_expression" => return self.unary(node),
            "super_expression" => {
                if let Some(ty) = parts(node).find(|p| is_type(*p)) {
                    let ty = self.node(ty);
                    return self.b.term(Term::Cast(ty));
                }
                // A label can select an outer instance. With multiple parents
                // an unqualified super can dispatch to more than one type.
                if child(node, "identifier").is_none() {
                    return self.superclass();
                }
            }
            "string_content" if token(node, self.b.source).is_some() => return self.bare(node, Usage::Read),
            "navigation_expression" => return self.navigation(node, Usage::Read),
            "call_expression" | "constructor_invocation" | "constructor_delegation_call" => return self.call(node),
            "callable_reference" => {
                let mut receiver = None;
                for part in parts(node) {
                    if part.kind() == "identifier" {
                        let place = receiver.map_or(Place::Bare, Place::Member);
                        let value = self.b.name_term(part, place, Usage::ElementName);
                        enum_reader(self.b, value, List::default(), &self.enum_aliases, || None);
                        return value;
                    }
                    let ty = self.node(part);
                    receiver = Some(self.b.term(Term::Cast(ty)));
                }
            }
            "infix_expression" => return self.infix(node),
            "binary_expression" => return self.generic_call(node).unwrap_or_else(|| self.binary(node)),
            "assignment" => self.assign(node),
            "parenthesized_expression" | "function_body" => return self.content(node),
            "lambda_literal" => return self.lambda(node, None),
            "block" | "catch_block" | "for_statement" | "while_statement" | "do_while_statement"
            | "when_expression" | "labeled_expression" => return self.block(node),
            "when_subject" => {
                self.subject(node);
            }
            "is_expression" => return self.test(node, None),
            "return_expression" => {
                for part in parts(node) {
                    if Some(part) == field(node, "label") {
                        self.label_use(part);
                    } else {
                        self.node(part);
                    }
                }
            }
            "if_expression" => return self.conditional(node),
            "try_expression" => return self.alternatives(node),
            "type_constraint" => self.constraint(node),
            "when_entry" => return self.entry_result(node, None),
            "annotation"
            | "modifiers"
            | "parameter_modifiers"
            | "type_parameter_modifiers"
            | "type_modifiers"
            | "type_constraints"
            | "type_arguments"
            | "interpolation"
            | "spread_expression"
            | "range_expression"
            | "in_expression"
            | "range_test"
            | "type_test"
            | "collection_literal"
            | "annotated_lambda"
            | "annotated_expression"
            | "finally_block"
            | "throw_expression" => self.children(node),
            // Any names in a leaf or an unfamiliar form are left to the accounting walk.
            _ => {}
        }
        Builder::unknown()
    }
}

impl Kotlin<'_, '_> {
    fn path(&self, node: Node) -> String {
        let mut path = String::new();
        for name in parts(node) {
            if !path.is_empty() {
                path.push('.');
            }
            path.push_str(spelling(self.b.text(name)));
        }
        path
    }
    fn file(&mut self, root: Node) {
        let mut package = ROOT_PATH;
        if let Some(header) = child(root, "package_header").and_then(first_part) {
            let path = self.path(header);
            package = package_path(&path);
            self.b.facts.package = Some(self.b.name(&path));
        }
        let scope = self.b.enter(ScopeKind::Namespace, self.b.span(root));
        self.b.facts.scopes[scope].container = package;
        let space = self.b.term(Term::Space(package));
        self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(space));
        self.b.enter_value(package);
        // A script is an executable block. Its own declarations bind here,
        // even across Gradle callbacks, but never join the package or a facade.
        if self.b.path.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("kts")) {
            self.b.enter(ScopeKind::Block, self.b.span(root));
            self.children(root);
            self.b.leave();
        } else {
            self.declarations(root);
        }
        self.b.leave_container();
        self.b.leave();
    }
    fn declarations(&mut self, root: Node) {
        let mut has_facade = false;
        let mut facade = None;
        for part in parts(root) {
            // A loose expression at file scope can be a context parameter list or a
            // backing field parsed as an assignment. Neither is an ordinary call.
            if matches!(
                part.kind(),
                "file_annotation"
                    | "package_header"
                    | "import"
                    | "class_declaration"
                    | "object_declaration"
                    | "function_declaration"
                    | "property_declaration"
                    | "type_alias"
            ) {
                has_facade |= matches!(part.kind(), "function_declaration" | "property_declaration");
                if part.kind() == "file_annotation" {
                    for call in parts(part).filter(|part| part.kind() == "constructor_invocation") {
                        let Some(ty) = child(call, "user_type") else { continue };
                        if !matches!(self.b.text(ty), "JvmName" | "kotlin.jvm.JvmName") {
                            continue;
                        }
                        let name = bridge::jvm_name(call);
                        facade = Some(self.b.name(name.map_or("", |n| self.b.text(n))));
                    }
                }
                self.node(part);
            }
        }
        if has_facade {
            let target = ExportTarget::Namespace { from: "".into() };
            self.b.facts.exports.push(Export { name: facade, target, type_only: false, is_kept: true });
        }
    }
    fn import(&mut self, node: Node) {
        let Some(path) = child(node, "qualified_identifier") else {
            return;
        };
        let Some(last) = parts(path).last() else {
            return;
        };
        if token(last, self.b.source).is_some_and(|word| word.end > last.end_byte()) {
            return;
        }
        let star = has(node, "*");
        let alias = child(node, "identifier");
        let kind = if star { ImportKind::Star } else { ImportKind::Named(self.b.spelled(last).1) };
        let mut import = Import::new(self.path(path).into(), kind, self.b.scope());
        if !star {
            import.imported_span = Some(self.b.span(last));
            import.local = Some(self.b.spelled(alias.unwrap_or(last)).1);
            import.local_span = Some(self.b.span(alias.unwrap_or(last)));
        }
        if let (Some(_), Some(local), ImportKind::Named(word)) = (alias, import.local, import.kind) {
            if matches!(self.b.facts.text(word), "valueOf" | "enumValueOf") {
                self.enum_aliases.push((local, word));
            }
        }
        let id = self.b.import(import);
        let mut prefix = self.b.term(Term::Space(ROOT_PATH));
        for name in parts(path) {
            if name == last && !star {
                self.b.add_use(name, Place::Import(id), Usage::Either);
            } else {
                prefix = self.b.name_term(name, Place::Key(prefix), Usage::Type);
            }
        }
        // List both spellings. Only the imported token changes with its declaration.
        self.b.add_name(alias, Place::ImportAlias(id), Usage::Either);
    }
    /// `where T : Closeable`, which can stand next to other bounds of the parameter.
    fn constraint(&mut self, node: Node) {
        let parameter = child(node, "identifier").map(|name| self.b.name_term(name, Place::Bare, Usage::Type));
        let bound = parts(node).find(|part| is_type(*part)).map(|part| self.node(part));
        let Some((decl, bound)) = parameter.and_then(|name| self.local(name)).zip(bound) else { return };
        let bound = if let Typing::Written(before) = self.b.facts.decls[decl].typing {
            let path = self.b.unnamed_path();
            for base in [before, bound] {
                self.b.base(path, BaseKind::Extends, base, None);
            }
            self.b.term(Term::This { class: path, instance: true })
        } else {
            bound
        };
        self.b.facts.decls[decl].typing = Typing::Written(bound);
    }
    fn user_type(&mut self, node: Node) -> TermId {
        let mut ty = None;
        for part in parts(node) {
            match part.kind() {
                "navigation_expression" => ty = Some(self.user_type(part)),
                "identifier" => {
                    let place = ty.map_or(Place::Bare, |of| Place::Member(super::packaged(self.b, of)));
                    ty = Some(self.b.name_term(part, place, Usage::Type));
                }
                "type_arguments" => ty = Some(self.applied(Some(part), ty.unwrap_or_else(Builder::unknown))),
                _ => {
                    self.node(part);
                }
            }
        }
        ty.unwrap_or_else(Builder::unknown)
    }
}

/// A file of top-level callables is a class to a Java import. It has no
/// declaration token. Only the dependency, not a definition, leads to the file.
pub(crate) fn facade<'p>(path: &'p str, facts: Option<&FileFacts>) -> Option<crate::engine::rules::ModuleName<'p>> {
    use crate::engine::name::Name;
    let facts = facts?;
    let (_, export) = facts.exports.iter().next()?;
    let mut name = String::new();
    if let Some(package) = facts.package {
        name.push_str(facts.text(package));
        name.push('.');
    }
    if let Some(id) = export.name {
        let explicit = facts.text(id);
        if explicit.is_empty() {
            return None;
        }
        name.push_str(explicit);
    } else {
        let file = path.rsplit('/').next()?.strip_suffix(".kt")?;
        let mut chars = file.chars().map(|c| if c.is_alphanumeric() { c } else { '_' });
        let first = chars.next()?;
        if first.is_numeric() {
            name.push('_');
        }
        name.push(first.to_ascii_uppercase());
        name.extend(chars);
        name.push_str("Kt");
    }
    Some(crate::engine::rules::ModuleName::Qualified(Name::new(&name), package_path(&name)))
}

/// Counterparts of an overloaded function can stand in different orders in the
/// two files. Never combine two unrelated overloads just because the names agree.
pub(crate) fn counterparts(left: &FileFacts, a: &Decl, right: &FileFacts, b: &Decl) -> bool {
    if a.flags.has(Flags::SIGNATURE) == b.flags.has(Flags::SIGNATURE) {
        return !a.flags.has(Flags::SIGNATURE) && a.stable == b.stable && a.kind != DeclKind::Function;
    }
    if a.kind != DeclKind::Function || b.kind != DeclKind::Function {
        return a.kind == b.kind || a.flags.has(Flags::ALIAS) || b.flags.has(Flags::ALIAS);
    }
    let (Some(one), Some(other)) = (a.signature, b.signature) else {
        return false;
    };
    let (one, other) = (&left.signatures[one], &right.signatures[other]);
    let names = |facts: &FileFacts, term: TermId| name_in(facts, term).map(|id| facts.name(facts.uses[id].name));
    let same = |x, y| names(left, x).is_some_and(|n| Some(n) == names(right, y));
    let receiver = match (one.receiver, other.receiver) {
        (None, None) => true,
        (Some(x), Some(y)) => same(x, y),
        _ => false,
    };
    let (a, b) = (left.list(one.params), right.list(other.params));
    receiver && a.len() == b.len() && a.iter().zip(b).all(|(&x, &y)| same(x, y))
}
