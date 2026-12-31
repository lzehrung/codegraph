//! Go syntax to facts: declarations. Statements, expressions and types are in the sibling modules.

mod expressions;
mod statements;
mod types;

use tree_sitter::Node;

use super::builder::{parts, parts_of, Builder, ROOT_PATH};
use super::lowering::Lowering;
use super::*;

/// Forms that only stand around statements, expressions or types, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 28] = [
    "break_statement",
    "continue_statement",
    "dec_statement",
    "defer_statement",
    "expression_list",
    "expression_statement",
    "for_clause",
    "go_statement",
    "goto_statement",
    "import_declaration",
    "import_spec_list",
    "inc_statement",
    "literal_element",
    "negated_type",
    "parenthesized_type",
    "return_statement",
    "select_statement",
    "send_statement",
    "source_file",
    "statement_list",
    "type_arguments",
    "type_constraint",
    "type_declaration",
    "type_elem",
    "type_instantiation_expression",
    "var_declaration",
    "var_spec_list",
    "variadic_argument",
];

/// Tokens with a kind of their own that spell no name. `true` and `nil` are names, which a program can declare again.
pub(crate) const NOT_NAMES: [&str; 14] = [
    "comment",
    "dot",
    "empty_statement",
    "escape_sequence",
    "fallthrough_statement",
    "float_literal",
    "imaginary_literal",
    "import",
    "int_literal",
    "interpreted_string_literal",
    "interpreted_string_literal_content",
    "raw_string_literal",
    "raw_string_literal_content",
    "rune_literal",
];

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    builder.facts.build_tag = build_tag(root, builder);
    Go { b: builder }.children(root);
}

struct Go<'b, 's> {
    b: &'b mut Builder<'s>,
}

/// What a parameter or result list declares.
#[derive(Default)]
struct Parameters {
    terms: Vec<TermId>,
    variadic: bool,
}

/// Whether other packages can see a name.
pub(crate) fn is_exported(name: &str) -> bool {
    name.chars().next().is_some_and(char::is_uppercase)
}

/// An embedded field has the name of its type: `Type`, `pkg.Type`, `Type[int]`.
pub(crate) fn roles<'t>(node: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>) -> Option<Roles> {
    let mut used = Roles::VALUE;
    for outer in around {
        match outer.kind() {
            "generic_type" => {}
            "qualified_type" if node.kind() == "type_identifier" => used = Roles::KEY,
            "field_declaration" if outer.child_by_field_name("name").is_none() => return Some(used | Roles::DECLARES),
            _ => break,
        }
    }
    Some(Roles::ANY)
}

/// The constraint of the file, which stands in the comments before everything else.
fn build_tag(root: Node, builder: &Builder) -> Option<BuildTag> {
    let mut cursor = root.walk();
    let comments = root.children(&mut cursor).take_while(|child| child.kind() == "comment");
    let is_constraint = |text: &&str| {
        let is_legacy = || text.strip_prefix("//").is_some_and(|rest| rest.trim_start().starts_with("+build"));
        text.starts_with("//go:build") || is_legacy()
    };
    let mut lines: Vec<_> = comments.map(|comment| builder.text(comment).trim_end()).filter(is_constraint).collect();
    // The old form counts only where the new one is missing.
    if lines.iter().any(|line| line.starts_with("//go:build")) {
        lines.retain(|line| line.starts_with("//go:build"));
    }
    let written = lines.first()?;
    let constraint = written.strip_prefix("//go:build").filter(|_| lines.len() == 1).unwrap_or_default().trim();
    let (negated, tag) = constraint.strip_prefix('!').map_or((false, constraint), |tag| (true, tag));
    let is_one = !tag.is_empty() && tag.chars().all(|each| each.is_alphanumeric() || matches!(each, '_' | '.'));
    Some(match (is_one, negated) {
        (true, true) => BuildTag::Not(tag.into()),
        (true, false) => BuildTag::Is(tag.into()),
        (false, _) => BuildTag::Other(lines.join("\n").into()),
    })
}

/// The name in the package clause of a text without a tree. Only comments can stand before the clause.
fn written_package(source: &str) -> Option<&str> {
    let mut rest = source.trim_start_matches('\u{feff}').trim_start();
    while rest.starts_with("//") || rest.starts_with("/*") {
        let end = if rest.starts_with("//") { "\n" } else { "*/" };
        rest = rest.split_once(end)?.1.trim_start();
    }
    rest.strip_prefix("package")?.split_whitespace().next()
}

/// Notes the package of a text without a tree.
pub(crate) fn skim(source: &str, builder: &mut Builder) {
    builder.facts.package = written_package(source).map(|name| builder.name(name));
}

impl<'s> Lowering<'s> for Go<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "package_clause" => self.package(node),
            "import_spec" => self.import(node),
            "function_declaration" | "method_declaration" => self.function(node),
            "const_declaration" => self.constants(node),
            "var_spec" => {
                self.variables(node, &[]);
            }
            "type_spec" => self.type_declaration(node, Flags::default()),
            "type_alias" => self.type_declaration(node, Flags::ALIAS),
            "type_constraint" | "type_elem" => return self.elements(node),
            kind if TRANSPARENT.contains(&kind) && node.named_child_count() != 1 => self.children(node),
            _ => return self.expression(node),
        }
        Builder::unknown()
    }

    /// The grammar wraps it like the types that a constraint allows, but nothing is converted here.
    fn type_argument(&mut self, node: Node) -> TermId {
        if node.kind() == "type_elem" {
            self.content(node)
        } else {
            self.node(node)
        }
    }
}

impl Go<'_, '_> {
    fn package(&mut self, node: Node) {
        for name in parts(node) {
            let id = self.b.add_use(name, Place::Excluded(Exclusion::PackageClause), Usage::Read);
            self.b.facts.package = Some(self.b.facts.uses[id].name);
        }
    }

    fn import(&mut self, node: Node) {
        let Some(path) = node.child_by_field_name("path") else { return };
        let written = node.child_by_field_name("name");
        let alias = written.filter(|name| name.kind() == "package_identifier");
        let kind = match written.map(|name| name.kind()) {
            Some("dot") => ImportKind::Star,
            Some("blank_identifier") => ImportKind::Effect,
            _ => ImportKind::Namespace,
        };
        let local = alias.map(|name| self.b.name(self.b.text(name)));
        let from = self.b.text(path).trim_matches(['"', '`']).into();
        let id = self.b.import(Import {
            local,
            local_span: alias.map(|name| self.b.span(name)),
            imported_span: Some(self.b.span(path)),
            ..Import::new(from, kind, Builder::module_scope())
        });
        self.b.add_name(alias, Place::ImportAlias(id), Usage::Write);
        let blank = written.filter(|_| kind == ImportKind::Effect);
        self.b.add_name(blank, Place::Excluded(Exclusion::Blank), Usage::Write);
        self.b.add_use(path, Place::Address(Some(id)), Usage::Read);
    }

    /// Records a blank identifier, which declares nothing and is never read, or says that the name is another one.
    fn is_blank(&mut self, name: Node) -> bool {
        let is_blank = self.b.text(name) == "_";
        if is_blank {
            self.b.add_use(name, Place::Excluded(Exclusion::Blank), Usage::Write);
        }
        is_blank
    }

    /// Declares `node` unless it is blank.
    fn declare(&mut self, node: Node, kind: DeclKind, flags: impl Into<Properties>) -> Option<DeclId> {
        if self.is_blank(node) {
            return None;
        }
        let exported = if is_exported(self.b.text(node)) { Flags::EXPORTED } else { Flags::default() };
        Some(self.b.declare(node, kind, flags.into() | exported))
    }

    fn function(&mut self, node: Node) {
        let whole = self.b.span(node);
        let outer = self.b.scope();
        let scope = self.b.enter(ScopeKind::Function, whole);
        // Parameter names are in force in the body only: `func f(string string)` still uses the type.
        let body = node.child_by_field_name("body");
        let inside = body.map_or(whole.end, |body| self.b.span(body).start);
        self.b.facts.scopes[scope].body = inside;
        let mut container = ROOT_PATH;
        let mut flags = Flags::default();
        let mut owner = None;
        if let Some((path, term)) = node.child_by_field_name("receiver").and_then(|list| self.receiver(list, inside)) {
            container = path;
            owner = Some(term);
            flags = Flags::MEMBER | Flags::METHOD;
        }
        if let Some(name) = node.child_by_field_name("name") {
            if is_exported(self.b.text(name)) {
                flags |= Flags::EXPORTED;
            }
            if owner.is_none() && self.b.text(name) == "init" {
                flags |= Flags::REPLACED;
            }
            // The compiler checks a blank function like any other, so what it uses is used.
            let is_blank = self.is_blank(name);
            self.b.facts.scopes[scope].is_discarded = is_blank;
            let decl = (!is_blank).then(|| self.b.declare_in(name, DeclKind::Function, flags, outer, container));
            self.b.facts.scopes[scope].decl = decl;
            self.type_parameters(node, None);
            let signature = self.signature(node, inside);
            self.b.facts.signatures[signature].receiver = owner;
            if let Some(decl) = decl {
                self.b.facts.decls[decl].signature = Some(signature);
                container = self.b.facts.decls[decl].path;
            }
        }
        self.b.enter_container(container);
        if let Some(body) = body {
            self.children(body);
        }
        self.b.leave_container();
        self.b.leave();
    }

    /// Declares the receiver and returns the type that owns the method: its path and its written name. `T`, `*T` and
    /// `T[P]` are one owner, and `P` is declared here, not used.
    fn receiver(&mut self, list: Node, visible_from: u32) -> Option<(TypePath, TermId)> {
        let parameter = parts(list).next()?;
        let names = parts_of(parameter, "name");
        let declared: Vec<_> =
            names.into_iter().filter_map(|name| self.declare(name, DeclKind::Variable, Flags::PARAMETER)).collect();
        let mut base = parameter.child_by_field_name("type")?;
        let mut parameters = None;
        while matches!(base.kind(), "pointer_type" | "parenthesized_type" | "generic_type") {
            if base.kind() == "generic_type" {
                parameters = base.child_by_field_name("type_arguments");
            }
            base = base.named_child(0)?;
        }
        let name = Name::new(self.b.text(base));
        let ty = self.node(base);
        for (index, parameter) in parameters.into_iter().flat_map(parts).enumerate() {
            let name = parameter.named_child(0).unwrap_or(parameter);
            // It repeats a parameter of the type, so the index does not list it again.
            if let Some(decl) = self.declare(name, DeclKind::Type, Flags::TYPE_PARAMETER | Flags::UNLISTED) {
                let constraint = self.b.term(Term::ConstraintOf { base: ty, index: index as u32 });
                self.b.facts.decls[decl].typing = Typing::Written(constraint);
            }
        }
        for decl in declared {
            self.b.facts.decls[decl].typing = Typing::Written(ty);
            self.b.facts.decls[decl].visible_from = visible_from;
        }
        Some((path_of(ROOT_PATH, name), ty))
    }

    fn type_parameters(&mut self, node: Node, owner: Option<DeclId>) {
        let Some(list) = node.child_by_field_name("type_parameters") else { return };
        let mut first = 0;
        for parameter in parts(list) {
            let names = parts_of(parameter, "name");
            let end = first + names.len() as u32;
            let declared: Vec<_> = names
                .into_iter()
                .filter_map(|name| self.declare(name, DeclKind::Type, Flags::TYPE_PARAMETER))
                .collect();
            if let Some(constraint) = self.field(parameter, "type") {
                if let Some(decl) = owner.filter(|_| first != end) {
                    self.b.facts.constraints.push(Constraint { decl, first, end, term: constraint });
                }
                for decl in declared {
                    self.b.facts.decls[decl].typing = Typing::Written(constraint);
                }
            }
            first = end;
        }
    }

    fn signature(&mut self, node: Node, visible_from: u32) -> SignatureId {
        let read = |go: &mut Self, field: &str| match node.child_by_field_name(field) {
            Some(list) if list.kind() == "parameter_list" => go.parameters(list, visible_from),
            Some(single) => Parameters { terms: vec![go.node(single)], variadic: false },
            None => Parameters::default(),
        };
        let params = read(self, "parameters");
        let results = read(self, "result");
        let count = count(params.terms.len()).unwrap_or(u16::MAX);
        let signature = Signature {
            receiver: None,
            params: self.b.list(&params.terms),
            results: self.b.list(&results.terms),
            min_args: count - u16::from(params.variadic),
            max_args: (!params.variadic).then_some(count),
            construct_only: false,
        };
        self.b.facts.signatures.push(signature)
    }

    fn parameters(&mut self, list: Node, visible_from: u32) -> Parameters {
        let mut read = Parameters::default();
        for parameter in parts(list) {
            let names = parts_of(parameter, "name");
            let count = names.len().max(1);
            let declared: Vec<_> =
                names.into_iter().filter_map(|name| self.declare(name, DeclKind::Variable, Flags::PARAMETER)).collect();
            let mut ty = self.field(parameter, "type").unwrap_or(Builder::unknown());
            if parameter.kind() == "variadic_parameter_declaration" {
                read.variadic = true;
                ty = self.b.term(Term::Sequence(ty));
            }
            for decl in declared {
                self.b.facts.decls[decl].typing = Typing::Written(ty);
                self.b.facts.decls[decl].visible_from = visible_from;
            }
            read.terms.extend(std::iter::repeat_n(ty, count));
        }
        read
    }

    /// A constant without a value repeats the previous one, type included: `const ( A Kind = iota; B )`.
    fn constants(&mut self, node: Node) {
        let mut previous = Vec::new();
        for spec in parts(node) {
            previous = self.variables(spec, &previous);
        }
    }

    fn variables(&mut self, spec: Node, repeated: &[Typing]) -> Vec<Typing> {
        let whole = self.b.span(spec);
        let names: Vec<_> = parts_of(spec, "name")
            .into_iter()
            .map(|name| self.declare(name, DeclKind::Variable, Flags::default()))
            .collect();
        let written = self.field(spec, "type");
        let values = spec.child_by_field_name("value").map(|list| self.values(list, names.len()));
        let typing = match (written, values) {
            (Some(ty), _) => vec![Typing::Written(ty); names.len()],
            (None, Some(values)) => values,
            (None, None) => repeated.to_vec(),
        };
        self.give_types(&names, &typing, whole.end);
        typing
    }

    /// The types of `count` targets assigned from `list`: one value each, or the results of a single call.
    fn values(&mut self, list: Node, count: usize) -> Vec<Typing> {
        let values: Vec<_> = parts(list).map(|value| self.node(value)).collect();
        match values[..] {
            [single] if count > 1 => (0..count)
                .map(|index| {
                    Typing::Value(self.b.term(Term::Item { of: single, index: index as u32, count: count as u32 }))
                })
                .collect(),
            _ if values.len() != count => vec![Typing::Unknown; count],
            _ => values.into_iter().map(Typing::Value).collect(),
        }
    }

    fn give_types(&mut self, targets: &[Option<DeclId>], typing: &[Typing], visible_from: u32) {
        for (decl, typing) in targets.iter().zip(typing) {
            let Some(decl) = *decl else { continue };
            self.b.facts.decls[decl].typing = *typing;
            if self.b.facts.decls[decl].flags.has(Flags::LOCAL) {
                self.b.facts.decls[decl].visible_from = visible_from;
            }
        }
    }
}
