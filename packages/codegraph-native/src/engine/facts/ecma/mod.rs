//! JavaScript and TypeScript syntax to facts: modules and statements. Declarations, expressions and types are in the
//! sibling modules.

mod comments;
mod declarations;
mod expressions;
mod loads;
mod types;

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use tree_sitter::Node;

use super::builder::{first_part, parts, parts_of, Builder};
use super::lowering::Lowering;
use super::*;

/// Forms that only stand around statements, expressions or types, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 31] = [
    "adding_type_annotation",
    "break_statement",
    "continue_statement",
    "decorator",
    "do_statement",
    "else_clause",
    "expression_statement",
    "finally_clause",
    "flow_maybe_type",
    "jsx_element",
    "jsx_expression",
    "omitting_type_annotation",
    "opting_type_annotation",
    "program",
    "rest_type",
    "return_statement",
    "spread_element",
    "switch_case",
    "switch_default",
    "switch_statement",
    "template_substitution",
    "template_type",
    "throw_statement",
    "try_statement",
    "type_arguments",
    "unary_expression",
    "update_expression",
    "while_statement",
    "yield_expression",
    "computed_property_name",
    "optional_type",
];

/// Join lines only where the grammar split an export clause into statements. A property called `export` or `from`,
/// a comment and a string can have exactly the same spelling on their own lines without declaring anything.
pub(crate) fn mended(text: &str, root: Node) -> Option<Mended> {
    let standalone = |at: usize, end: usize| {
        let node = root.descendant_for_byte_range(at, end)?;
        let is_word = node.kind() == "identifier" && node.start_byte() == at && node.end_byte() == end;
        node.parent().filter(|parent| is_word && parent.kind() == "expression_statement" && parent.byte_range() == (at..end))
    };
    let mut exports = text.match_indices("export").peekable();
    exports.peek()?;
    let mut gaps = Vec::new();
    for (at, _) in exports {
        let end = at + "export".len();
        let tail = &text[end..];
        let next = tail.trim_start();
        if !tail[..tail.len() - next.len()].contains('\n') || next.is_empty() {
            continue;
        }
        let line = text[..at].rsplit_once('\n').map_or(&text[..at], |(_, line)| line);
        if line.trim().is_empty() && standalone(at, end).is_some() {
            gaps.push(end..text.len() - next.len());
        }
    }
    for (at, _) in text.match_indices("from") {
        if !text[at + "from".len()..].trim_start().starts_with(['"', '\'']) {
            continue;
        }
        let before = text[..at].trim_end();
        if !before.ends_with('}') || !text[before.len()..at].contains('\n') {
            continue;
        }
        let Some(previous) = standalone(at, at + "from".len()).and_then(|node| node.prev_named_sibling()) else {
            continue;
        };
        let export = previous.kind() == "export_statement";
        let split = previous.kind() == "statement_block" && gaps.iter().any(|gap| gap.end == previous.start_byte());
        if (export || split) && previous.end_byte() == before.len() {
            gaps.push(before.len()..at);
        }
    }
    if gaps.is_empty() {
        return None;
    }
    let mut bytes = text.as_bytes().to_vec();
    for gap in gaps {
        for byte in &mut bytes[gap] {
            if matches!(byte, b'\r' | b'\n') {
                *byte = b' ';
            }
        }
    }
    String::from_utf8(bytes).ok().map(|text| Mended { text, names: Vec::new() })
}

/// Tokens with a kind of their own that spell no name.
pub(crate) const NOT_NAMES: [&str; 25] = [
    "accessibility_modifier",
    "comment",
    "debugger_statement",
    "empty_statement",
    "escape_sequence",
    "existential_type",
    "false",
    "hash_bang_line",
    "html_character_reference",
    "html_comment",
    "import",
    "jsx_text",
    "null",
    "number",
    "optional_chain",
    "override_modifier",
    "predefined_type",
    "regex_flags",
    "regex_pattern",
    "string_fragment",
    "super",
    "template_string",
    "this",
    "this_type",
    "true",
];

pub(crate) fn is_intrinsic_element_name(name: &str) -> bool {
    name.starts_with(|first: char| first.is_ascii_lowercase())
}

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let receiver = Receiver::default();
    builder.facts.is_untyped = builder.facts.language == Language::JavaScript;
    let mut ecma = Ecma {
        b: builder,
        receiver,
        classes: Vec::new(),
        conditional: None,
        publishes: false,
        wholes: 0,
        exporting: Vec::new(),
        exported_names: Vec::new(),
        is_statement: false,
        is_link: false,
        prefix: None,
        import_type: None,
        given: Vec::new(),
        holder: None,
        loaders: Vec::new(),
        last_body: None,
        factory: None,
        handed: None,
        callback: None,
        guard: None,
        has_documented_types: false,
        keys: Vec::new(),
        key_owner: None,
        is_spelling: false,
        naming: None,
    };
    ecma.has_documented_types =
        ecma.b.facts.is_untyped && ecma.b.docs.comments(ecma.b.source).any(comments::gives_type);
    ecma.b.facts.is_module |= parts(root).any(|part| matches!(part.kind(), "import_statement" | "export_statement"));
    if !ecma.b.facts.is_module && !ecma.b.facts.is_untyped {
        ecma.b.enter_value(GLOBAL_PATH);
    }
    // Such a comment only counts above the first statement. It says of a script which others belong to it.
    let is_head = |node: &Node| matches!(node.kind(), "comment" | "hash_bang_line");
    for head in root.children(&mut root.walk()).take_while(is_head) {
        let Some(path) = comments::referenced(ecma.b.text(head)) else { continue };
        let from = if path.starts_with(['.', '/']) { path.into() } else { format!("./{path}").into() };
        ecma.load(from, ImportKind::Effect, Form::clause(true));
    }
    for statement in parts(root) {
        let content = if statement.kind() == "expression_statement" { first_part(statement) } else { Some(statement) };
        const DIRECT: [&str; 4] =
            ["assignment_expression", "call_expression", "lexical_declaration", "variable_declaration"];
        ecma.is_statement = content.is_some_and(|content| DIRECT.contains(&content.kind()));
        let (scope, first) = (ecma.b.scope_of(statement), ecma.b.facts.exports.len());
        ecma.b.scope = scope;
        ecma.node(statement);
        if scope != Builder::module_scope() {
            // Nobody else sees the names of a part, so what it exports leads to the declaration itself.
            ecma.exporting.extend((first..ecma.b.facts.exports.len()).map(|at| (Id::new(at), scope)));
        }
    }
    ecma.b.scope = Builder::module_scope();
    ecma.settle_loads();
    ecma.settle_exports();
    ecma.settle_values();
    ecma.mark_published();
    let facts = &mut builder.facts;
    facts.hints.sort_unstable_by_key(|(id, _)| id.index());
    let is_block = |scope: &Scope| scope.kind == ScopeKind::Namespace && scope.decl.is_none();
    let given = facts.exports.iter().filter_map(|(_, export)| export.name);
    // The compiler looks for a namespace `JSX` in the module that makes the elements.
    let has_jsx = given.chain(facts.decls.iter().map(|(_, decl)| decl.name)).any(|name| facts.text(name) == "JSX");
    facts.shares = !facts.is_module || has_jsx || facts.scopes.iter().any(|(_, scope)| is_block(scope));
    let has_types = builder.facts.language == Language::JavaScript;
    if has_types || builder.facts.language == Language::Tsx {
        for (name, is_parameter) in comments::names(builder.docs.comments(builder.source), has_types) {
            let name = builder.name(name);
            builder.facts.documented.push((name, is_parameter));
        }
    }
}

/// The bytes between the quotes of a string without holes, or nothing for another node.
pub(crate) fn quoted(node: Node) -> Option<Range<usize>> {
    let is_whole = match node.kind() {
        "string" => true,
        "template_string" | "template_literal_type" => {
            parts(node).all(|part| matches!(part.kind(), "string_fragment" | "escape_sequence"))
        }
        _ => false,
    };
    (is_whole && node.end_byte() >= node.start_byte() + 2).then(|| node.start_byte() + 1..node.end_byte() - 1)
}

/// The nodes that give a type a member with a name.
const MEMBERS: [&str; 6] = [
    "abstract_method_signature",
    "enum_assignment",
    "method_definition",
    "method_signature",
    "property_signature",
    "public_field_definition",
];

/// What else can stand between `declare module "./other"` and the name of something that it declares.
const HOLDERS: [&str; 18] = [
    "abstract_class_declaration",
    "ambient_declaration",
    "class_body",
    "class_declaration",
    "enum_body",
    "enum_declaration",
    "export_statement",
    "expression_statement",
    "function_signature",
    "interface_body",
    "interface_declaration",
    "internal_module",
    "lexical_declaration",
    "module",
    "object_type",
    "statement_block",
    "variable_declaration",
    "variable_declarator",
];

/// What a token has to be accounted for as, or nothing where it spells no name. A string spells one only where a name can
/// stand: `object["name"]`, `{ "name": value }`, `Type["name"]`.
pub(crate) fn roles<'t>(node: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>) -> Option<Roles> {
    let kind = node.kind();
    let is_string = matches!(kind, "string" | "template_string" | "template_literal_type");
    let (mut named, mut parent) = (node, around.next()?);
    let is_computed = is_string && parent.kind() == "computed_property_name";
    if is_computed {
        (named, parent) = (parent, around.next()?);
    }
    let is_at = |field: &str| parent.child_by_field_name(field) == Some(named);
    let is_name = match parent.kind() {
        "object" => return Some(Roles::VALUE | Roles::PROPERTY),
        "object_pattern" | "object_assignment_pattern" if kind == "shorthand_property_identifier_pattern" => {
            return Some(Roles::VALUE | Roles::KEY);
        }
        // `constructor(private store: Store)`
        "required_parameter" | "optional_parameter"
            if parent.start_byte() < node.start_byte() && is_at("pattern") && can_be_field(parent) =>
        {
            return Some(Roles::VALUE | Roles::DECLARES);
        }
        "pair" if kind == "property_identifier" || is_string && is_at("key") => return Some(Roles::PROPERTY),
        "method_definition" if around.next().is_some_and(|outer| outer.kind() == "object") => {
            return Some(Roles::PROPERTY);
        }
        "subscript_expression" => is_at("index"),
        "pair_pattern" => is_at("key"),
        "enum_body" | "import_specifier" | "export_specifier" | "namespace_export" => true,
        of if MEMBERS.contains(&of) => is_at("name"),
        "field_definition" => is_at("property"),
        // `undefined` in a type is a type of the language.
        "literal_type" if !is_string => return (kind != "undefined").then_some(Roles::ANY),
        "literal_type" => {
            let outer = around.next().filter(|outer| outer.kind() == "lookup_type");
            outer.is_some_and(|outer| first_part(outer) != Some(parent))
        }
        _ => false,
    };
    if is_string && !is_name && !is_computed {
        return None;
    }
    let is_declared = parent.kind() == "enum_body" || is_at("name");
    if !is_declared || !is_in_block(parent, around) {
        return Some(Roles::ANY);
    }
    let is_member = parent.kind() == "enum_body" || MEMBERS.contains(&parent.kind());
    Some(Roles::ADDS | if is_member { Roles::DECLARES } else { Roles::VALUE })
}

/// Whether `declaration` stands in `declare module "./other"` or in `declare global`, where its name can be the one of
/// something elsewhere as well. The nodes around it come from the inside out.
fn is_in_block<'t>(declaration: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>) -> bool {
    let mut is_alias = false;
    for node in std::iter::once(declaration).chain(around) {
        match node.kind() {
            "module" if node.child_by_field_name("name").is_some_and(|name| name.kind() == "string") => return true,
            // Nothing adds to an alias of the platform.
            "ambient_declaration" if has_token(node, "global") => return !is_alias,
            "type_alias_declaration" => is_alias = true,
            kind if !HOLDERS.contains(&kind) && !MEMBERS.contains(&kind) => return false,
            _ => {}
        }
    }
    false
}

/// Whether a word before a parameter makes it a field as well if the function is a constructor.
fn can_be_field(parameter: Node) -> bool {
    ["accessibility_modifier", "override_modifier", "readonly"].iter().any(|word| has_token(parameter, word))
}

/// Whether a text without a tree imports or exports anything, so that its other names are its own.
fn is_written_as_module(source: &str) -> bool {
    let is_one = |line: &str| {
        let rest = line.strip_prefix("import").or_else(|| line.strip_prefix("export"));
        rest.is_some_and(|rest| rest.starts_with([' ', '{', '*', '"', '\'']))
    };
    source.lines().any(is_one)
}

/// Notes whether a text without a tree is a module.
pub(crate) fn skim(source: &str, builder: &mut Builder) {
    builder.facts.is_module = is_written_as_module(source);
}

/// The member of some type.
const MEMBER: Option<Place> = Some(Place::Key(Builder::unknown()));

/// The functions that are values.
const FUNCTIONS: [&str; 3] = ["arrow_function", "function_expression", "generator_function"];

struct Ecma<'b, 's> {
    b: &'b mut Builder<'s>,
    receiver: Receiver,
    /// The classes whose bodies this is in, also where `this` is something else, with the private names that each
    /// declares.
    classes: Vec<(TypePath, HashSet<Name>)>,
    /// The conditional type around the current place, which `infer` declares into.
    conditional: Option<(ScopeId, TypePath)>,
    /// Whether the file exports something in a way that nothing here follows.
    publishes: bool,
    /// How often the file assigns to `module.exports`.
    wholes: u32,
    /// The exports that an assignment makes, with the scope around it.
    exporting: Vec<(ExportId, ScopeId)>,
    /// The names that an exported expression reads itself, with the scope around it, and whether its value can be what
    /// such a name stands for.
    exported_names: Vec<(NameId, ScopeId, bool)>,
    /// Whether the current statement always runs when the file does.
    is_statement: bool,
    /// Whether the next expression goes on behind this one: with a dot, an index or a call.
    is_link: bool,
    /// The operator in front of the expression that was read last.
    prefix: Option<Prefix>,
    /// The end of the last `import("./other").Name` in a written type.
    import_type: Option<TermId>,
    /// The names that code gives a value, with the value.
    given: Vec<(UseId, TermId)>,
    /// What holds the next function: the `run` in `const run = function go() {}`. Only the function itself knows `go`.
    holder: Option<DeclId>,
    /// The scopes that declare a `require` of their own which loads what the one of the platform does.
    loaders: Vec<ScopeId>,
    /// The body of the last namespace, by the id of its node. The walk can come to it once more, behind the statement.
    last_body: Option<usize>,
    /// The last argument of a `define` that is being read, by the id of its node.
    factory: Option<usize>,
    /// The next function that gets a known value for its first parameter, by the id of its node, with the value.
    handed: Option<(usize, TermId)>,
    /// The literal and the parameter of the call that receives it.
    callback: Option<(usize, TermId)>,
    /// A positive `instanceof` test around the expression.
    guard: Option<(NameId, Term)>,
    /// Whether some comment of the file gives a type.
    has_documented_types: bool,
    /// The type parameters that stand for the keys of a type, by their names.
    keys: Vec<(&'s str, TermId)>,
    /// The type behind the last `keyof`.
    key_owner: Option<TermId>,
    /// Whether the current type makes names out of other ones: a template, `Capitalize<K>`.
    is_spelling: bool,
    /// The place of a string here if it can be the name of a member: in an index, a computed key, the argument of a type.
    naming: Option<Place>,
}

/// An operator that the parser library takes for a part of the callee although it applies to the whole expression behind
/// it: it reads `await load<T>()` like `(await load)<T>()`.
#[derive(Clone, Copy)]
enum Prefix {
    Await,
    /// `!`, `1 +`
    Other,
}

/// What `this` and `super` stand for at the current place.
#[derive(Clone, Copy, Default)]
struct Receiver {
    class: Option<TypePath>,
    /// The written base of the class.
    base: Option<TermId>,
    is_static: bool,
}

/// How an import is written: where its name is known, whether it takes types only, and whether it is a `require`.
#[derive(Clone, Copy)]
struct Form {
    scope: ScopeId,
    type_only: bool,
    way: Way,
}

impl Form {
    fn clause(type_only: bool) -> Self {
        Self { scope: Builder::module_scope(), type_only, way: Way::Plain }
    }

    fn require(scope: ScopeId) -> Self {
        Self { scope, type_only: false, way: Way::Require }
    }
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

/// Whether the word `using` is a name, for which the JavaScript grammar has no rule: a line ends behind it, or something
/// that begins no declaration follows. The names behind it are not declared there.
fn is_cut(node: Node) -> bool {
    let mut cursor = node.walk();
    let mut words = node.children(&mut cursor).filter(|child| !child.is_extra() || child.is_error());
    let word = words.find(|child| child.kind() == "using");
    let next = words.next();
    word.zip(next).is_some_and(|(word, next)| next.is_error() || word.end_position().row != next.start_position().row)
}

/// The token that spells a property name, or nothing for one that is worked out or a number.
fn key_name(node: Node) -> Option<Node> {
    match node.kind() {
        // `["name"]` is the same as `"name"`.
        "computed_property_name" => first_part(node).filter(|key| quoted(*key).is_some()),
        "string" | "template_string" => quoted(node).map(|_| node),
        "number" => None,
        _ => Some(node),
    }
}

/// The parser library ends the statement of a namespace with the line, although its body can stand on the next one.
fn namespace_body(node: Node) -> Option<Node> {
    node.child_by_field_name("body").or_else(|| {
        let statement = node.parent().filter(|around| around.kind() == "expression_statement")?;
        let mut behind = std::iter::successors(statement.next_sibling(), Node::next_sibling);
        behind.find(|next| !next.is_extra()).filter(|next| next.kind() == "statement_block")
    })
}

/// Whether a namespace has no value of its own, so that a value of the same name is something else.
fn holds_types_only(body: Node) -> bool {
    let mut last_body = None;
    parts(body).all(|part| match part.kind() {
        "interface_declaration" | "type_alias_declaration" => true,
        "ambient_declaration" | "export_statement" | "expression_statement" => {
            last_body = first_part(part).and_then(namespace_body);
            holds_types_only(part)
        }
        "internal_module" | "module" => namespace_body(part).is_none_or(holds_types_only),
        // Any other block is code that runs.
        _ => last_body == Some(part),
    })
}

impl<'s> Lowering<'s> for Ecma<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn type_argument(&mut self, node: Node) -> TermId {
        self.naming(MEMBER, |ecma| ecma.node(node))
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "import_statement" => self.import(node),
            "export_statement" => self.export(node),
            "statement_block" if self.last_body == Some(node.id()) => {}
            "statement_block" | "switch_body" | "for_statement" => self.scoped(node),
            "for_in_statement" => self.for_in(node),
            "if_statement" => self.guarded(node),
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
            "using_declaration" if is_cut(node) => {
                for declarator in parts(node) {
                    if let Some(name) = declarator.child_by_field_name("name") {
                        self.pattern(name, Builder::unknown(), None);
                    }
                    self.field(declarator, "value");
                }
            }
            "lexical_declaration" | "variable_declaration" | "using_declaration" => {
                let hoisted = node.kind() == "variable_declaration";
                let scope = if hoisted { self.b.function_scope() } else { self.b.scope() };
                for declarator in parts(node) {
                    self.variable(declarator, scope);
                }
            }
            "function_declaration" | "generator_function_declaration" | "function_signature" => self.function(node),
            "class_declaration" | "abstract_class_declaration" | "class" => return self.class(node, None),
            "interface_declaration" | "type_alias_declaration" => self.named_type(node),
            "enum_declaration" => self.enumeration(node),
            "internal_module" | "module" => self.namespace(node),
            "ambient_declaration" => {
                let names = parts(node).find(|part| part.kind() == "statement_block");
                match names.filter(|_| has_token(node, "global")) {
                    Some(names) => self.block(node, names, GLOBAL_PATH, Builder::unknown()),
                    None => self.children(node),
                }
            }
            "augmented_assignment_expression" => {
                let target = self.field(node, "left");
                let value = self.field(node, "right");
                let operator = node.child_by_field_name("operator").map_or("", |operator| operator.kind());
                if let (Some((target, value)), "||=" | "&&=" | "??=") = (target.zip(value), operator) {
                    self.give(target, value);
                }
            }
            kind if TRANSPARENT.contains(&kind) => self.children(node),
            _ => return self.expression(node),
        }
        Builder::unknown()
    }
}

impl Ecma<'_, '_> {
    /// Marks what a clause exports, which can stand before the declaration, and everything if some way out is open.
    fn mark_published(&mut self) {
        let names = self.b.facts.exports.iter().filter_map(|(_, export)| match export.target {
            ExportTarget::Local(name) => Some(name),
            _ => None,
        });
        let names: HashSet<_> = names.collect();
        let decls = self.b.facts.decls.as_mut_slice().iter_mut();
        for decl in decls.filter(|decl| decl.scope == Builder::module_scope()) {
            if self.publishes || names.contains(&decl.name) {
                decl.flags |= Flags::EXPORTED;
            }
        }
    }

    fn scoped(&mut self, node: Node) {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        self.children(node);
        self.b.leave();
    }

    /// A direct `if (x instanceof C)` suggests C in the positive arm only, as a fallback for this binding of x.
    fn guarded(&mut self, node: Node) {
        let test = || {
            let condition = node.child_by_field_name("condition")?;
            let test = first_part(condition)?;
            let left = test.child_by_field_name("left")?;
            let right = test.child_by_field_name("right")?;
            let simple = left.kind() == "identifier" && right.kind() == "identifier";
            (simple && !self.b.facts.is_untyped && has_token(test, "instanceof")).then_some((condition, left, right))
        };
        let Some((condition, left, right)) = test() else { return self.children(node) };
        let arm = node.child_by_field_name("consequence");
        let outer = self.guard;
        let mut guard = None;
        for child in parts(node) {
            if Some(child) == arm {
                self.guard = guard;
            }
            let start = self.b.facts.uses.len();
            self.node(child);
            self.guard = outer;
            if child == condition {
                let [tested, class] = &self.b.facts.uses.as_slice()[start..] else { continue };
                if tested.span == self.b.span(left) && class.span == self.b.span(right) {
                    let name = tested.name;
                    let value = self.b.term(Term::Name(Id::new(start)));
                    let ty = self.b.term(Term::Name(Id::new(start + 1)));
                    guard = Some((name, Term::Either(value, ty)));
                }
            }
        }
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
            if values { Term::Element { of, part: Part::Each } } else { Term::Literal(Literal::String) };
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

    /// Whether an import or export clause is about types only. The JavaScript grammar has no rule for the word.
    fn is_of_types(&self, clause: Node) -> bool {
        let mut cursor = clause.walk();
        let mut words = clause.children(&mut cursor);
        words.any(|word| word.kind() == "type" || word.is_error() && self.b.text(word) == "type")
    }

    /// Takes a string for a value or an address, unless it can be the name of a member. Nobody works out of which one.
    fn text(&mut self, node: Node) {
        if let Some(place) = self.naming.filter(|_| quoted(node).is_some()) {
            self.b.add_use(node, place, Usage::Perhaps);
            return;
        }
        let end = self.b.span(node).end;
        let is_address = |last: &Use| matches!(last.place, Place::Address(_)) && last.span.end + 1 == end;
        if !self.b.facts.uses.as_slice().last().is_some_and(is_address) {
            self.b.lacks(node, Roles::KEY);
        }
    }

    /// Takes a string for the address of a module, which an import has or an export clause.
    fn address(&mut self, node: Option<Node>, import: Option<ImportId>) {
        self.b.add_name(node.filter(|node| quoted(*node).is_some()), Place::Address(import), Usage::Read);
    }

    /// Reads something in which strings can stand at a place for names, or are only values.
    fn naming<T>(&mut self, place: Option<Place>, read: impl FnOnce(&mut Self) -> T) -> T {
        let outer = std::mem::replace(&mut self.naming, place);
        let result = read(self);
        self.naming = outer;
        result
    }

    /// The text of a string literal without its quotes.
    fn string(&self, node: Node) -> Box<str> {
        self.b.text(node).trim_matches(['"', '\'', '`']).into()
    }

    fn import(&mut self, node: Node) {
        let clause = parts(node).find(|part| part.kind() == "import_require_clause");
        if let Some((clause, name)) = clause.zip(clause.and_then(first_part)) {
            // `import name = require("./other")`
            if let Some(source) = clause.child_by_field_name("source") {
                let form = Form::require(Builder::module_scope());
                let import = self.bind(&self.string(source), ImportKind::Whole, None, name, form);
                self.address(Some(source), Some(import));
            }
            return;
        }
        let Some(source) = node.child_by_field_name("source") else { return };
        let from = self.string(source);
        let type_only = self.is_of_types(node);
        let form = Form::clause(type_only);
        let count = self.b.facts.imports.len();
        for part in parts(node).filter(|part| part.kind() == "import_clause").flat_map(parts) {
            match part.kind() {
                "identifier" => {
                    self.bind(&from, ImportKind::Default, None, part, form);
                }
                "namespace_import" => {
                    if let Some(name) = part.named_child(0) {
                        self.bind(&from, ImportKind::Namespace, None, name, form);
                    }
                }
                _ => {
                    for each in parts(part) {
                        let Some(name) = each.child_by_field_name("name").and_then(key_name) else { continue };
                        let kind = ImportKind::Named(self.b.spelled(name).1);
                        let local = each.child_by_field_name("alias").unwrap_or(name);
                        self.bind(&from, kind, Some(name), local, Form::clause(type_only || has_token(each, "type")));
                    }
                }
            }
        }
        if self.b.facts.imports.len() == count {
            self.load(from, ImportKind::Effect, form);
        }
        // All of them lead to the same place.
        self.address(Some(source), Some(Id::new(count)));
        for options in parts(node).filter(|part| part.kind() == "import_attribute") {
            self.exclude(options, Exclusion::LoaderOption);
        }
    }

    /// Leaves out every name inside `node`.
    fn exclude(&mut self, node: Node, why: Exclusion) {
        for part in parts(node) {
            if quoted(part).is_some() {
                self.text(part);
            } else if part.named_child_count() > 0 {
                self.exclude(part, why);
            } else if part.kind().ends_with("identifier") {
                self.b.add_use(part, Place::Excluded(why), Usage::Read);
            }
        }
    }

    /// An import that binds nothing here.
    fn load(&mut self, from: Box<str>, kind: ImportKind, form: Form) -> ImportId {
        let Form { scope, type_only, way } = form;
        self.b.import(Import { type_only, way, ..Import::new(from, kind, scope) })
    }

    fn bind(&mut self, from: &str, kind: ImportKind, imported: Option<Node>, local: Node, form: Form) -> ImportId {
        let Form { scope, type_only, way } = form;
        let (local_span, name) = self.b.spelled(local);
        let imported_span = imported.map(|name| self.b.spelled(name).0);
        let id = self.b.import(Import {
            local: Some(name),
            local_span: Some(local_span),
            imported_span,
            type_only,
            way,
            ..Import::new(from.into(), kind, scope)
        });
        if let Some(name) = imported {
            self.b.add_use(name, Place::Import(id), Usage::Either);
        }
        if imported != Some(local) {
            self.b.add_use(local, Place::ImportAlias(id), Usage::Either);
        }
        id
    }

    fn export(&mut self, node: Node) {
        // A namespace exports its names to those who go through it, which its container already says.
        if !self.b.is_top(self.b.scope()) {
            return self.children(node);
        }
        let from = node.child_by_field_name("source").map(|source| self.string(source));
        let is_default = has_token(node, "default");
        let type_only = self.is_of_types(node);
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
                ("string", Some(_)) => self.address(Some(part), None),
                ("string", None) => self.text(part),
                ("import_attribute", _) => self.exclude(part, Exclusion::LoaderOption),
                // `export default name` and `export = name`, which hands out one value in place of names.
                ("identifier", _) if is_default || has_token(node, "=") => {
                    let name = self.b.spelled(part).1;
                    self.b.add_use(part, Place::Bare, Usage::Either);
                    self.publish_as(if is_default { "default" } else { WHOLE }, ExportTarget::Local(name), type_only);
                }
                // `export as namespace Name` declares a name for scripts.
                ("identifier", _) => {}
                _ if is_default && part.child_by_field_name("name").is_none() => {
                    self.export_value(node, "default", part)
                }
                _ if has_token(node, "=") => self.export_value(node, WHOLE, part),
                _ => self.export_declared(part, is_default),
            }
        }
        if let (Some(from), false) = (from, names_itself) {
            self.b.facts.exports.push(Export {
                name: None,
                target: ExportTarget::Star { from },
                type_only,
                is_kept: false,
            });
        }
    }

    /// `name as alias`, taken from this module or, with `from`, from another one.
    fn export_name(&mut self, node: Node, from: Option<&str>, type_only: bool) {
        let Some(name) = node.child_by_field_name("name").and_then(key_name) else { return };
        let alias = node.child_by_field_name("alias").and_then(key_name);
        let known = self.b.spelled(name).1;
        let target = match from {
            Some(from) => ExportTarget::From { from: from.into(), imported: known },
            None => ExportTarget::Local(known),
        };
        let export = self.publish(alias.unwrap_or(name), target, type_only);
        self.b.facts.exports[export].is_kept = alias.is_some();
        let place = if from.is_some() { Place::ReExport(export) } else { Place::Bare };
        self.b.add_use(name, place, Usage::Either);
        if let Some(alias) = alias {
            self.b.add_use(alias, Place::ExportAlias(export), Usage::Either);
        }
    }

    fn publish(&mut self, name: Node, target: ExportTarget, type_only: bool) -> ExportId {
        let name = Some(self.b.spelled(name).1);
        self.b.facts.exports.push(Export { name, target, type_only, is_kept: false })
    }

    fn publish_as(&mut self, name: &str, target: ExportTarget, type_only: bool) -> ExportId {
        let name = Some(self.b.name(name));
        self.b.facts.exports.push(Export { name, target, type_only, is_kept: false })
    }

    /// Reads a declaration and exports the module-level names it declares.
    fn export_declared(&mut self, node: Node, is_default: bool) {
        let first = self.b.facts.decls.len();
        self.node(node);
        for index in first..self.b.facts.decls.len() {
            let Decl { name, scope, flags, .. } = self.b.facts.decls[Id::new(index)];
            if !self.b.is_top(scope) || flags.has(Flags::MEMBER) {
                continue;
            }
            let public = if is_default { self.b.name("default") } else { name };
            let target = ExportTarget::Local(name);
            // The overloads of a function are one export.
            let is_known = |last: &Export| last.name == Some(public) && last.target == target;
            if self.b.facts.exports.as_slice().last().is_some_and(is_known) {
                continue;
            }
            self.b.facts.exports.push(Export { name: Some(public), target, type_only: false, is_kept: false });
        }
    }
}
