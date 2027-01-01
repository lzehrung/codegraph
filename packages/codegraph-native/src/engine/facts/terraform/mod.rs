//! Terraform syntax to facts.
//!
//! A folder is a module, and each of its files sees what the others declare. The tables know what a block declares as a
//! reference writes it: `variable "region"` as `var.region`, and `resource "aws_vpc" "main"` as `aws_vpc.main`. So one table
//! has room for all kinds, and things of two kinds never have one name. The text of the name stays `region`.

pub(crate) mod values;

use std::ops::Range;

use tree_sitter::Node;

use super::builder::{first_part, parts, Builder};
use super::flags::{terraform as marks, Mark};
use super::lowering::Lowering;
use super::*;
use crate::engine::rules::DeclPresentation;

/// Forms that only stand around expressions and blocks, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 27] = [
    "attr_splat",
    "body",
    "collection_value",
    "conditional",
    "config_file",
    "for_cond",
    "for_expr",
    "full_splat",
    "function_arguments",
    "function_call",
    "get_attr",
    "heredoc_template",
    "index",
    "literal_value",
    "new_index",
    "object",
    "quoted_template",
    "splat",
    "template_directive",
    "template_else_intro",
    "template_expr",
    "template_for_end",
    "template_if",
    "template_if_end",
    "template_if_intro",
    "template_interpolation",
    "tuple",
];

/// Tokens with a kind of their own that spell no name.
pub(crate) const NOT_NAMES: &[&str] = &[
    "block_end",
    "block_start",
    "bool_lit",
    "ellipsis",
    "heredoc_identifier",
    "heredoc_start",
    "legacy_index",
    "null_lit",
    "numeric_lit",
    "object_end",
    "object_start",
    "quoted_template_end",
    "quoted_template_start",
    "strip_marker",
    "template_directive_end",
    "template_directive_start",
    "template_interpolation_end",
    "template_interpolation_start",
    "template_literal",
    "tuple_end",
    "tuple_start",
];

/// A kind of thing that a folder declares.
struct Object {
    /// The word of the block.
    block: &'static str,
    /// What stands before the name in a reference. The type stands between the two, if there is one.
    before: &'static str,
    is_typed: bool,
    mark: Mark,
    is_one: fn(Properties) -> bool,
    /// The number of the kind that a list of declarations shows, one more than its place in `BLOCK_KINDS` of the TypeScript
    /// side. Zero is a variable.
    shown_as: u16,
}

const fn plain(block: &'static str, before: &'static str, mark: Mark, is_one: fn(Properties) -> bool, shown_as: u16) -> Object {
    Object { block, before, is_typed: false, mark, is_one, shown_as }
}

const fn typed(block: &'static str, before: &'static str, mark: Mark, is_one: fn(Properties) -> bool, shown_as: u16) -> Object {
    Object { block, before, is_typed: true, mark, is_one, shown_as }
}

const LOCALS: Object = plain("locals", "local.", marks::LOCAL, marks::local, 0);

const OBJECTS: [Object; 9] = [
    LOCALS,
    plain("variable", "var.", marks::VARIABLE, marks::variable, 0),
    plain("output", "output.", marks::OUTPUT, marks::output, 4),
    plain("module", "module.", marks::MODULE, marks::module, 3),
    plain("check", "check.", marks::CHECK, marks::check, 0),
    typed("resource", "", marks::RESOURCE, marks::resource, 1),
    typed("data", "data.", marks::DATA, marks::data, 2),
    typed("ephemeral", "ephemeral.", marks::EPHEMERAL, marks::ephemeral, 1),
    typed("action", "action.", marks::ACTION, marks::action, 1),
];

impl Object {
    fn known_as(&self, ty: Option<&str>, text: &str) -> String {
        let before = self.before;
        ty.map_or_else(|| format!("{before}{text}"), |ty| format!("{before}{ty}.{text}"))
    }
}

/// Stands for each variable that a text can set which nobody can read. No text can write such a name.
pub(crate) const ANY_VARIABLE: &str = "var.";

/// Says that a file has a `check` with a data source, whose name only the check sees, and which no other one can have.
pub(crate) const CHECKED_DATA: &str = "data.";

/// Stands for each output of a module that is a value as a whole, as in `value = module.net`.
pub(crate) const ANY_OUTPUT: &str = "output.";

/// Words that already have a meaning at the start of an expression, besides resource types. `for` can also turn the
/// first element of a collection into the start of a comprehension.
pub(crate) const ROOTS: [&str; 16] = [
    "action",
    "count",
    "data",
    "each",
    "ephemeral",
    "false",
    "for",
    "local",
    "module",
    "null",
    "path",
    "resource",
    "self",
    "terraform",
    "true",
    "var",
];

/// What a module call says to Terraform. Every other argument is a variable of the module.
pub(crate) const OF_CALL: [&str; 8] =
    ["count", "depends_on", "for_each", "lifecycle", "locals", "providers", "source", "version"];

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    // Terraform ignores hidden files, editor backups, and autosaves.
    let name = builder.path.rsplit('/').next().unwrap_or(builder.path);
    if name.starts_with('.') || name.ends_with('~') || (name.starts_with('#') && name.ends_with('#')) {
        return;
    }
    // All files of a folder belong together, and none says so.
    builder.facts.package = Some(builder.name(""));
    Terraform { b: builder, around: Around::Top, paths: Paths::Values, iterators: Vec::new() }.node(root);
}

/// Whether a block of the module declares this, and no `for` or `dynamic`.
pub(crate) fn is_object(decl: &Decl) -> bool {
    object_of(decl).is_some()
}

fn object_of(decl: &Decl) -> Option<&'static Object> {
    OBJECTS.iter().find(|object| (object.is_one)(decl.flags))
}

pub(crate) fn shown(decl: &Decl) -> DeclPresentation {
    let object = object_of(decl);
    DeclPresentation { kind: decl.kind, ending: "", expression_local: object.is_none(), own: object.map_or(0, |object| object.shown_as) }
}

/// The name of a declaration with another text.
pub(crate) fn known_as(facts: &FileFacts, id: DeclId, text: &str) -> Option<String> {
    let decl = &facts.decls[id];
    let object = object_of(decl)?;
    Some(object.known_as(type_in(facts, decl.typing), text))
}

/// The type that a block says, such as `aws_vpc`.
fn type_in(facts: &FileFacts, typing: Typing) -> Option<&str> {
    let Typing::Written(ty) = typing else { return None };
    if let Term::BuiltIn(name) = facts.terms[ty] { Some(facts.text(name)) } else { None }
}

fn is_identifier(text: &str) -> bool {
    let mut each = text.chars();
    let is_first = |each: char| each == '_' || unicode_ident::is_xid_start(each);
    each.next().is_some_and(is_first) && each.all(|each| each == '-' || unicode_ident::is_xid_continue(each))
}

/// The text between the quotes of a string without holes, if it can be a name.
pub(crate) fn quoted(node: Node, source: &str) -> Option<Range<usize>> {
    let range = written(node)?;
    is_identifier(&source[range.clone()]).then_some(range)
}

fn written(node: Node) -> Option<Range<usize>> {
    let mut texts = parts(node).filter(|part| node.kind() == "string_lit" && part.kind() == "template_literal");
    texts.next().map(|text| text.byte_range())
}

/// Only the labels of a block are names between quotes.
pub(crate) fn roles<'t>(_: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>, _: &str) -> Option<Roles> {
    around.next().filter(|around| around.kind() == "block").map(|_| Roles::ANY)
}

/// The block around a place, as far as it says what its attributes and blocks are.
#[derive(Clone, Copy)]
enum Around {
    Top,
    Locals,
    /// Each instance of the module that the block calls, as a term.
    Call(TermId),
    /// It can declare data sources for itself.
    Check,
    /// `from` and `to` are addresses: `moved`, `import`.
    Move,
    /// A former address can start with a module that no longer exists.
    Removed,
    Output,
    /// A resource, or whatever else a provider gives.
    Resource,
    Lifecycle,
    /// The settings of Terraform itself.
    Settings,
    /// `required_providers`
    Providers,
    Other,
}

/// What the paths of an attribute name.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Paths {
    Values,
    /// A named output orders the caller after that output; ordering the call itself reads no output.
    Dependencies,
    /// They can lead into a module and stand between quotes.
    Addresses,
    /// Something that no rule here knows: the alias of a provider, or an attribute of the resource around them.
    Others,
}

/// One step of a path such as `module.net["a"].id`.
enum Step<'s, 't> {
    Word(&'s str, Range<usize>),
    /// Something in brackets, or the star of a splat.
    Index(Option<Node<'t>>),
}

struct Terraform<'b, 's> {
    b: &'b mut Builder<'s>,
    around: Around,
    paths: Paths,
    /// Iterator names in scope whose declarations can still be ahead of the current token.
    iterators: Vec<&'s str>,
}

impl<'s> Lowering<'s> for Terraform<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            kind if TRANSPARENT.contains(&kind) => self.children(node),
            "identifier" => self.describe(node),
            "block" => self.block(node),
            "attribute" => self.attribute(node),
            "expression" | "operation" | "binary_operation" | "unary_operation" => self.expression(node, &[]),
            "object_elem" => self.element(node),
            "for_tuple_expr" | "for_object_expr" | "template_for" => self.repeated(node),
            "string_lit" if matches!(self.paths, Paths::Addresses | Paths::Dependencies) => self.quoted_address(node),
            _ => {}
        }
        Builder::unknown()
    }
}

impl<'s> Terraform<'_, 's> {
    fn each<'t>(&mut self, nodes: impl IntoIterator<Item = Node<'t>>) {
        for node in nodes {
            self.node(node);
        }
    }

    /// A word that names nothing of the project: an argument of a resource, a type, a function.
    fn describe(&mut self, node: Node) {
        if is_name(node, self.b.source) {
            self.b.add_use(node, Place::Excluded(Exclusion::Description), Usage::Read);
        }
    }

    fn block(&mut self, node: Node) {
        let mut header = parts(node).take_while(|part| matches!(part.kind(), "identifier" | "string_lit"));
        let Some(word) = header.next() else { return };
        let labels: Vec<_> = header.collect();
        let body = parts(node).find(|part| part.kind() == "body");
        let (text, around) = (self.b.text(word), self.around);
        self.describe(word);
        let is_top = matches!(around, Around::Top);
        let object = OBJECTS.iter().find(|object| object.block == text);
        let object = object.filter(|_| is_top || matches!(around, Around::Check) && text == "data");
        let mut inside = match (around, text) {
            _ if object.is_some_and(|object| object.is_typed) => Around::Resource,
            (Around::Top, "locals") => Around::Locals,
            (Around::Top, "check") => Around::Check,
            (Around::Top, "output") => Around::Output,
            (Around::Top, "import" | "moved") => Around::Move,
            (Around::Top, "removed") => Around::Removed,
            (Around::Top, "terraform") => Around::Settings,
            (Around::Settings, "required_providers") => Around::Providers,
            (Around::Resource, "lifecycle") => Around::Lifecycle,
            _ => Around::Other,
        };
        match (object, &labels[..]) {
            (Some(object), [name]) if !object.is_typed => {
                let said = body.filter(|_| text == "module").map(|body| self.instances(body));
                let named = self.declare(*name, object, said.map_or(Typing::Unknown, Typing::Value));
                if text == "module" {
                    let called = named.map_or(Builder::unknown(), |named| self.call(named));
                    inside = Around::Call(self.instance(called, Part::Rest));
                }
            }
            (Some(object), [ty, name]) if object.is_typed && is_name(*ty, self.b.source) => {
                self.describe(*ty);
                let ty = self.b.spelled(*ty).1;
                let ty = self.b.term(Term::BuiltIn(ty));
                self.declare(*name, object, Typing::Written(ty));
                if !is_top {
                    self.stands_for(CHECKED_DATA, Builder::unknown(), self.b.span(*name).end);
                }
            }
            (None, [name]) if !is_top && text == "dynamic" => return self.dynamic(node, *name, body),
            // What a block declares that nobody here knows stays open. No rule finds providers yet, but nothing else has
            // their names.
            _ if is_top && text != "provider" => {}
            _ => labels.into_iter().for_each(|label| self.describe(label)),
        }
        self.around = inside;
        if matches!(inside, Around::Check) {
            // Only the block itself sees the data sources in it.
            let scope = self.b.open(ScopeKind::Block, self.b.span(node));
            self.inside(scope, |terraform| terraform.each(body));
        } else {
            self.each(body);
        }
        self.around = around;
    }

    /// Gives the use that the name of the block is.
    fn declare(&mut self, node: Node, object: &Object, typing: Typing) -> Option<UseId> {
        if !is_name(node, self.b.source) {
            return None;
        }
        let plain = self.b.spelled(node).1;
        let text = self.b.facts.text(plain).to_string();
        let known = object.known_as(type_in(&self.b.facts, typing), &text);
        let name = self.b.name_as(&known, &text);
        // Only these two are for the code around the module.
        let is_shown = matches!(object.block, "variable" | "output");
        let flags = if is_shown { Flags::EXPORTED } else { Flags::INTERNAL } | Flags::PART | object.mark;
        let (scope, container) = (self.b.scope(), self.b.container());
        let decl = self.b.declare_at(node, name, DeclKind::Variable, flags, scope, container);
        self.b.facts.decls[decl].typing = typing;
        // Text that nobody can read names it by its text alone.
        self.b.facts.also.push((decl, plain));
        self.b.facts.declaring_use(decl)
    }

    /// What a block says about the module that it calls. Another block can say the rest ([`Resolver::terraform_call`]).
    fn called<'t>(&mut self, body: Node<'t>) -> TermId {
        let source = self.b.source;
        let Some(value) = attribute_of(body, "source", source) else { return Builder::unknown() };
        let only = |node: &Node<'t>| {
            if !matches!(node.kind(), "expression" | "literal_value") {
                return None;
            }
            let mut each = parts(*node);
            each.next().filter(|_| each.next().is_none())
        };
        let text = std::iter::successors(Some(value), only).find(|node| node.kind() == "string_lit");
        let said = match text.and_then(|node| source_string(self.b.text(node))) {
            Some(from) => Term::Loaded(self.b.import(Import::new(from, ImportKind::Effect, self.b.scope()))),
            // An address that only Terraform can work out.
            None => Term::Literal(Literal::String),
        };
        self.b.term(said)
    }

    /// The module that a call loads, a list with one for each number, or a map with one for each key.
    fn instances(&mut self, body: Node) -> TermId {
        let module = self.called(body);
        let has = |name| attribute_of(body, name, self.b.source).is_some();
        match (has("count"), has("for_each")) {
            (true, _) => self.b.term(Term::Sequence(module)),
            (_, true) => {
                let key = self.b.term(Term::Literal(Literal::String));
                self.b.term(Term::Map(key, module))
            }
            _ => module,
        }
    }

    fn attribute(&mut self, node: Node) {
        let mut inside = parts(node);
        let Some(name) = inside.next() else { return };
        let text = self.b.text(name);
        match self.around {
            Around::Locals => {
                self.declare(name, &LOCALS, Typing::Unknown);
            }
            Around::Call(module) if !OF_CALL.contains(&text) => {
                let known = self.b.name_as(&format!("var.{text}"), text);
                self.b.add_use_as(name, known, Place::Member(module), Usage::Write);
            }
            _ => self.describe(name),
        }
        self.paths = match (self.around, text) {
            (Around::Call(_) | Around::Resource | Around::Output, "depends_on") => Paths::Dependencies,
            (Around::Move, "from" | "to") | (Around::Removed, "from") => Paths::Addresses,
            (Around::Resource | Around::Move, "provider")
            | (Around::Call(_), "providers")
            | (Around::Lifecycle, "ignore_changes")
            | (Around::Providers, _) => Paths::Others,
            _ => Paths::Values,
        };
        self.each(inside);
        self.paths = Paths::Values;
    }

    /// The parts of an expression. The grammar hangs the steps behind the last operand of an operation behind the whole
    /// operation, such as `.b` in `var.a && var.b`.
    fn expression<'t>(&mut self, node: Node<'t>, behind: &[Node<'t>]) {
        let all: Vec<_> = parts(node).collect();
        let is_step = |part: &Node| matches!(part.kind(), "get_attr" | "index" | "splat");
        let mut rest = &all[..];
        while let [first, others @ ..] = rest {
            let count = others.iter().take_while(|part| is_step(part)).count();
            let mut steps = others[..count].to_vec();
            rest = &others[count..];
            if rest.is_empty() {
                steps.extend_from_slice(behind);
            }
            match first.kind() {
                "variable_expr" => self.variable(*first, &steps),
                "operation" | "binary_operation" | "unary_operation" => self.expression(*first, &steps),
                _ => self.each([*first].into_iter().chain(steps)),
            }
        }
    }

    fn variable<'t>(&mut self, node: Node<'t>, behind: &[Node<'t>]) {
        let word = |step: Node<'t>| first_part(step).map(|word| (self.b.text(word), word.byte_range()));
        let word = |step| word(step).map(|(text, range)| Step::Word(text, range));
        let mut steps: Vec<_> = word(node).into_iter().collect();
        for step in behind {
            match step.kind() {
                "splat" => {
                    steps.push(Step::Index(None));
                    let of_each = first_part(*step).into_iter().flat_map(parts);
                    steps.extend(of_each.filter_map(|step| match step.kind() {
                        "get_attr" => word(step),
                        _ => Some(Step::Index(Some(step))),
                    }));
                }
                "get_attr" => steps.extend(word(*step)),
                _ => steps.push(Step::Index(Some(*step))),
            }
        }
        self.path(steps);
    }

    /// `depends_on = ["aws_vpc.main[0]"]`
    fn quoted_address(&mut self, node: Node) {
        let (source, range) = (self.b.source, node.byte_range());
        let (mut at, end) = (range.start + 1, range.end - 1);
        let mut words = Vec::new();
        while at < end {
            let text = &source[at..end];
            let word = &text[..text.find(['.', '[']).unwrap_or(text.len())];
            if !is_identifier(word) {
                return;
            }
            words.push(Step::Word(word, at..at + word.len()));
            // An address means all instances, so nobody has to know the key.
            let mut behind = &text[word.len()..];
            while behind.starts_with('[') {
                let ends = |(i, _): &(usize, &str)| behind[i + 1..].is_empty() || behind[i + 1..].starts_with(['.', '[']);
                let Some((close, _)) = behind.match_indices(']').find(ends) else { return };
                behind = &behind[close + 1..];
            }
            at = end - behind.len() + 1;
        }
        self.path(words);
    }

    fn path(&mut self, steps: Vec<Step>) {
        let texts: Vec<_> = steps.iter().map(|step| if let Step::Word(text, _) = step { *text } else { "" }).collect();
        let root = texts.first().copied().unwrap_or_default();
        // What `for` and `dynamic` name comes before everything else.
        let is_variable = self.iterators.contains(&root) || self.b.declaring_scope(root).is_some();
        let is_call = !is_variable && self.paths == Paths::Values && root == "module";
        let objects = match self.paths {
            Paths::Others => Vec::new(),
            _ if is_variable => vec![(0, root.to_string())],
            _ => self.objects(&texts),
        };
        let mut objects = objects.into_iter().peekable();
        // What stands before the next name, how many words behind a call can still be an output, and where the path ends.
        let (mut last, mut outputs, mut end) = (None, 0, 0);
        for (at, step) in steps.into_iter().enumerate() {
            let (text, range) = match step {
                Step::Word(text, range) => (text, range),
                Step::Index(index) => {
                    let part = if index.is_none() { Part::Each } else { Part::Value };
                    if let (Some(of), Some(index), true) = (last, index, is_call) {
                        self.output_in(of, index);
                    }
                    last = last.map(|of| if is_call { self.instance(of, part) } else { of });
                    end = index.map_or(end, |index| self.b.span(index).end);
                    let paths = std::mem::replace(&mut self.paths, Paths::Values);
                    self.each(index);
                    self.paths = paths;
                    continue;
                }
            };
            let span = self.b.byte_span(&range);
            end = span.end;
            let mut known = objects.next_if(|(object, _)| *object == at).map(|(_, known)| known);
            if known.is_none() && outputs > 0 {
                known = Some(format!("output.{text}"));
                outputs -= 1;
            }
            if let Some(known) = known {
                let name = self.b.name_as(&known, text);
                let is_module = known.starts_with("module.");
                let former = is_module && matches!(self.around, Around::Removed) && self.paths == Paths::Addresses;
                let usage = if former { Usage::Qualifier } else { Usage::Read };
                let id = self.b.push_use(name, span, last.map_or(Place::Bare, Place::Member), usage);
                let call = is_module.then(|| self.call(id));
                last = match last {
                    // With `for_each`, the first word is the key of an instance, and the second one its output.
                    Some(of) if is_call => (outputs > 0).then(|| self.instance(of, Part::Key)),
                    _ if is_call => {
                        outputs = 2;
                        call
                    }
                    // An address can leave out the key, and then means all instances.
                    _ => call.map(|call| self.instance(call, Part::Rest)),
                };
            } else {
                let name = self.b.name(text);
                // A variable of `for` with this name would hide what the first word means.
                let usage = if at == 0 { Usage::Qualifier } else { Usage::Read };
                self.b.push_use(name, span, Place::Excluded(Exclusion::Description), usage);
            }
        }
        if let Some(whole) = last.filter(|_| is_call) {
            self.takes_whole(whole, end);
        }
    }

    /// The module behind the name of a call.
    fn call(&mut self, name: UseId) -> TermId {
        let callee = self.b.term(Term::Name(name));
        let args = self.b.list(&[]);
        self.b.term(Term::Call { callee, args })
    }

    fn takes_whole(&mut self, module: TermId, at: u32) {
        self.stands_for(ANY_OUTPUT, module, at);
    }

    /// A use of a name that no text can write.
    fn stands_for(&mut self, name: &str, of: TermId, at: u32) {
        let name = self.b.name(name);
        self.b.push_use(name, Span { start: at, end: at }, Place::Key(of), Usage::Read);
    }

    /// `module.net["id"]` is the output of a single module. Any other index than a plain string can give each of them.
    fn output_in<'t>(&mut self, module: TermId, index: Node<'t>) {
        let inside = |node: &Node<'t>| first_part(*node).filter(|_| parts(*node).count() == 1);
        let text = std::iter::successors(Some(index), inside).find(|node| node.kind() == "string_lit");
        if let Some(range) = text.and_then(|text| quoted(text, self.b.source)) {
            let text = &self.b.source[range.clone()];
            let (name, span) = (self.b.name_as(&format!("output.{text}"), text), self.b.byte_span(&range));
            self.b.push_use(name, span, Place::Member(module), Usage::Read);
        } else {
            let (single, start) = (self.instance(module, Part::Nth(0)), self.b.span(index).start);
            self.takes_whole(single, start);
        }
    }

    /// See [`Resolver::terraform_part`].
    fn instance(&mut self, of: TermId, part: Part) -> TermId {
        self.b.term(Term::Element { of, part })
    }

    /// Which words of a path name something, and as what the tables know it. Each stands in the folder that the one before it
    /// leads to. An index has no text.
    fn objects(&self, texts: &[&str]) -> Vec<(usize, String)> {
        let (mut found, mut at) = (Vec::new(), 0);
        while let ["module", name, ..] = texts[at..] {
            found.push((at + 1, format!("module.{name}")));
            at += 2;
            at += texts[at..].iter().take_while(|text| text.is_empty()).count();
            if self.paths == Paths::Dependencies {
                if let Some(output) = texts.get(at) {
                    found.push((at, format!("output.{output}")));
                }
                return found;
            }
            if self.paths != Paths::Addresses {
                return found;
            }
        }
        // `resource.aws_vpc.main` is `aws_vpc.main`.
        if let ["resource", _, _, ..] = texts[at..] {
            at += 1;
        }
        let object = match texts[at..] {
            ["count" | "each" | "path" | "self" | "terraform", ..] => None,
            [kind @ ("local" | "var"), name, ..] => Some((1, name, format!("{kind}.{name}"))),
            [kind @ ("action" | "data" | "ephemeral"), ty, name, ..] => Some((2, name, format!("{kind}.{ty}.{name}"))),
            [ty, name, ..] => Some((1, name, format!("{ty}.{name}"))),
            _ => None,
        };
        found.extend(object.filter(|(_, name, _)| !name.is_empty()).map(|(behind, _, known)| (at + behind, known)));
        found
    }

    /// `key = value` in an object. A bare word is the key itself, also if a variable has the name.
    fn element(&mut self, node: Node) {
        for (at, part) in parts(node).enumerate() {
            let word = first_part(part).filter(|word| at == 0 && word.kind() == "variable_expr");
            match word.filter(|_| part.named_child_count() == 1).and_then(first_part) {
                Some(word) => self.describe(word),
                None => self.each([part]),
            }
        }
    }

    /// `[for zone in var.zones : zone.id]`, `%{ for zone in var.zones }`
    fn repeated(&mut self, node: Node) {
        let scope = self.b.open(ScopeKind::Block, self.b.span(node));
        for part in parts(node) {
            if !matches!(part.kind(), "for_intro" | "template_for_start") {
                self.inside(scope, |terraform| terraform.each([part]));
                continue;
            }
            for each in parts(part) {
                match each.kind() {
                    "identifier" => self.bind(scope, each, Properties::default()),
                    // What is repeated does not know the variable.
                    _ => self.each([each]),
                }
            }
        }
    }

    /// `dynamic "ingress" { for_each = var.rules, content { port = ingress.value } }`
    fn dynamic(&mut self, node: Node, label: Node, body: Option<Node>) {
        let scope = self.b.open(ScopeKind::Block, self.b.span(node));
        let named = body.and_then(|body| attribute_of(body, "iterator", self.b.source));
        let named = named.and_then(first_part).and_then(first_part).filter(|word| word.kind() == "identifier");
        if named.is_some() {
            self.describe(label);
        } else if is_name(label, self.b.source) {
            self.bind(scope, label, marks::BLOCK.into());
        }
        let around = std::mem::replace(&mut self.around, Around::Other);
        for part in body.into_iter().flat_map(parts) {
            if let Some(name) = first_part(part).filter(|_| part.kind() == "attribute") {
                match (self.b.text(name), named) {
                    ("iterator", Some(word)) => {
                        self.describe(name);
                        self.bind(scope, word, Properties::default());
                        continue;
                    }
                    // The list is evaluated outside this iterator's scope.
                    ("for_each", _) => {
                        self.each([part]);
                        continue;
                    }
                    _ => {}
                }
            }
            self.inside(scope, |terraform| {
                // Treat earlier uses as bare variables without emitting the declaration out of source order.
                if let Some(word) = named {
                    terraform.iterators.push(terraform.b.text(word));
                }
                terraform.each([part]);
                if named.is_some() {
                    terraform.iterators.pop();
                }
            });
        }
        self.around = around;
    }

    fn inside(&mut self, scope: ScopeId, read: impl FnOnce(&mut Self)) {
        let outer = self.b.stand_in(scope);
        read(self);
        self.b.stand_in(outer);
    }

    fn bind(&mut self, scope: ScopeId, name: Node, flags: Properties) {
        self.inside(scope, |terraform| {
            terraform.b.declare(name, DeclKind::Variable, flags);
        });
    }
}

/// The text of a literal HCL source path, including HCL's two widths of Unicode escape.
fn source_string(quoted: &str) -> Option<Box<str>> {
    let mut text = quoted.strip_prefix('"')?.strip_suffix('"')?;
    if !text.contains('\\') {
        return Some(text.into());
    }
    let mut decoded = String::with_capacity(text.len());
    while let Some((literal, rest)) = text.split_once('\\') {
        decoded.push_str(literal);
        let (escape, rest) = rest.split_at_checked(1)?;
        let width = match escape { "u" => 4, "U" => 8, _ => 0 };
        let (digits, rest) = rest.split_at_checked(width)?;
        let ch = match escape {
            "u" | "U" => char::from_u32(u32::from_str_radix(digits, 16).ok()?)?,
            "\\" => '\\',
            "\"" => '"',
            "n" => '\n',
            "r" => '\r',
            "t" => '\t',
            _ => return None,
        };
        decoded.push(ch);
        text = rest;
    }
    decoded.push_str(text);
    Some(decoded.into_boxed_str())
}

/// Whether a label spells a name, with quotes or without.
fn is_name(label: Node, source: &str) -> bool {
    label.kind() == "identifier" || quoted(label, source).is_some()
}

/// The value of an attribute in a block.
fn attribute_of<'t>(body: Node<'t>, name: &str, source: &str) -> Option<Node<'t>> {
    let mut all = parts(body).filter(|part| part.kind() == "attribute");
    all.find_map(|attribute| {
        let mut each = parts(attribute);
        each.next().filter(|word| source[word.byte_range()] == *name)?;
        each.next()
    })
}
