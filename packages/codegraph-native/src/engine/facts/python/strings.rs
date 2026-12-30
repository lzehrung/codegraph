//! Strings: what they hold, types that are written between quotes, and strings that name something of the module.

use std::ops::Range;

use super::super::spelling::words;
use super::super::tokens::is_shallow;
use super::*;
use crate::languages::language_for_id;
use crate::parser_pool::parse_range;

/// The variable that lists what `import *` takes.
const LIST: &str = "__all__";

/// How deep a type between quotes may nest. It stands somewhere in a file that can be deep itself.
const QUOTED_DEPTH: usize = 128;

/// What can stand around a type inside of a written one.
const IN_TYPES: [&str; 9] = [
    "binary_operator",
    "constrained_type",
    "generic_type",
    "list",
    "parenthesized_expression",
    "subscript",
    "tuple",
    "type_parameter",
    "union_type",
];

/// What can stand around an entry of `__all__`.
const IN_LISTS: [&str; 9] = [
    "argument_list",
    "binary_operator",
    "call",
    "expression_list",
    "list",
    "list_splat",
    "parenthesized_expression",
    "set",
    "tuple",
];

fn is_name(word: &&str) -> bool {
    word.starts_with(|first: char| first == '_' || first.is_alphabetic())
        && word.chars().all(|each| each == '_' || each.is_alphanumeric())
}

/// What stands between the quotes of a string without holes.
pub(crate) fn quoted(node: Node) -> Option<Range<usize>> {
    if node.kind() != "string" {
        return None;
    }
    let count = node.named_child_count() as u32;
    let (start, end) = (node.named_child(0)?, node.named_child(count.checked_sub(1)?)?);
    let is_whole = match count {
        2 => true,
        3 => node.named_child(1)?.kind() == "string_content",
        _ => false,
    };
    (is_whole && end.kind() == "string_end").then(|| start.end_byte()..end.start_byte())
}

/// Only literal operations in the module's body prove the whole list. Lowering still follows
/// other forms for navigation, independently of the public API report.
pub(super) fn public_api(root: Node, b: &mut Builder) -> PublicApi {
    if !b.source.contains(LIST) {
        return PublicApi::Implicit;
    }
    let mut list = PublicApi::Implicit;
    let mut walk = root.walk();
    loop {
        let node = walk.node();
        if node.kind() == "identifier" && b.text(node) == LIST {
            if !api_step(node, b, &mut list) {
                return PublicApi::Unchecked;
            }
        }
        if walk.goto_first_child() {
            continue;
        }
        while !walk.goto_next_sibling() {
            if !walk.goto_parent() {
                return list;
            }
        }
    }
}

fn api_step(name: Node, b: &mut Builder, list: &mut PublicApi) -> bool {
    let Some(parent) = name.parent() else { return false };
    let top_level = |stmt: Node| {
        stmt.parent().filter(|it| it.kind() == "expression_statement")
            .and_then(|it| it.parent()).is_some_and(|it| it.kind() == "module")
    };
    let (value, reset, single) = match parent.kind() {
        "attribute" if parent.child_by_field_name("attribute") == Some(name) => return true,
        "aliased_import" if parent.child_by_field_name("alias") != Some(name) => return true,
        // Iterating over a list of strings does not give the list itself to other code.
        "for_statement" | "for_in_clause" if parent.child_by_field_name("right") == Some(name) => return true,
        "assignment" | "augmented_assignment" if top_level(parent)
            && parent.child_by_field_name("left") == Some(name) => {
            let reset = parent.kind() == "assignment";
            if !reset && !parent.child_by_field_name("operator").is_some_and(|op| op.kind() == "+=") {
                return false;
            }
            (parent.child_by_field_name("right"), reset, false)
        }
        "attribute" => {
            let Some(call) = parent.parent().filter(|call| top_level(*call) && call.kind() == "call"
                && call.child_by_field_name("function") == Some(parent)) else { return false };
            let Some(args) = call.child_by_field_name("arguments").filter(|it| it.kind() == "argument_list")
            else { return false };
            let mut args = parts(args);
            let arg = args.next();
            match parent.child_by_field_name("attribute").map(|it| b.text(it)) {
                Some("sort" | "reverse") => return matches!(list, PublicApi::Listed(_)),
                Some("append" | "extend") if args.next().is_none() => {
                    (arg, false, last_name(b, parent) == "append")
                }
                _ => return false,
            }
        }
        _ => return false,
    };
    let Some(value) = value else { return false };
    if reset {
        *list = PublicApi::Listed(Vec::new());
    }
    let PublicApi::Listed(names) = list else { return false };
    let mut string = |node: Node| {
        let Some(span) = quoted(node) else { return false };
        let start = &b.source[node.start_byte()..span.start];
        let text = &b.source[span];
        if !start.starts_with(['\'', '"', 'u', 'U', 'r', 'R']) || text.contains('\\') {
            return false;
        }
        names.push(b.name(text));
        true
    };
    if single {
        return string(value);
    }
    matches!(value.kind(), "list" | "tuple" | "expression_list") && parts(value).all(string)
}

/// A name behind a dot is a member. One that a method gives a class can be one of a class above as well.
///
/// A string in a written type is a type itself, an entry of `__all__` names something of the module, and the first argument
/// in `T = TypeVar("T")` repeats the name of the variable. Everywhere else it is a value.
pub(crate) fn roles<'t>(node: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>, source: &str) -> Option<Roles> {
    if node.kind() == "identifier" {
        let of = around.next().filter(|outer| outer.kind() == "attribute");
        let Some(of) = of.filter(|of| of.child_by_field_name("attribute") == Some(node)) else {
            return Some(Roles::ANY);
        };
        // Whatever gives an attribute a value can also be where the class gets it from.
        return Some(if is_target(of, around) { Roles::PROPERTY } else { Roles::KEY });
    }
    let (mut is_type, mut is_entry, mut is_first) = (true, true, false);
    for outer in around {
        let kind = outer.kind();
        let is_listed =
            |method: Node| method.child_by_field_name("object").is_some_and(|of| source[of.byte_range()] == *LIST);
        match kind {
            "type" if is_type => return Some(Roles::WORDS),
            "assignment" | "augmented_assignment" => {
                let left = outer.child_by_field_name("left").filter(|left| left.kind() == "identifier")?;
                let left = &source[left.byte_range()];
                let is_named = is_entry && left == LIST || is_first && *left == source[quoted(node)?];
                return is_named.then_some(Roles::VALUE);
            }
            "call" if outer.child_by_field_name("function").is_some_and(is_listed) => return Some(Roles::VALUE),
            "argument_list" => is_first = first_part(outer) == Some(node),
            // Whether it is the function of that name shows where the call is read.
            "call" => {
                let function = outer.child_by_field_name("function")?;
                let name = function.child_by_field_name("attribute").unwrap_or(function);
                is_first &= has_word(NAMING, &source[name.byte_range()]);
            }
            _ => is_first = false,
        }
        is_type &= IN_TYPES.contains(&kind);
        is_entry &= IN_LISTS.contains(&kind);
        if !is_type && !is_entry && !is_first {
            return None;
        }
    }
    None
}

/// Whether the code around a node gives it a value or takes it away.
fn is_target<'t>(node: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>) -> bool {
    const LISTS: [&str; 9] = [
        "expression_list",
        "list",
        "list_pattern",
        "list_splat",
        "list_splat_pattern",
        "parenthesized_expression",
        "pattern_list",
        "tuple",
        "tuple_pattern",
    ];
    let mut inner = node;
    for outer in around {
        match outer.kind() {
            "as_pattern_target" | "delete_statement" => return true,
            // To the grammar, `type(value).name = 1` is an alias as well.
            "type" => {}
            kind if LISTS.contains(&kind) => {}
            // A sum has a left side as well.
            kind if kind.ends_with("operator") => return false,
            _ => return outer.child_by_field_name("left") == Some(inner),
        }
        inner = outer;
    }
    false
}

impl Python<'_, '_> {
    /// Reads a written type.
    pub(super) fn annotation(&mut self, node: Node) -> TermId {
        self.within(Strings::Types, |python| python.node(node))
    }

    pub(super) fn string(&mut self, node: Node) -> TermId {
        let term = Term::Literal(Literal::String);
        match self.strings {
            Strings::Types => return self.quoted_type(node),
            Strings::Words => self.exclude_words(node),
            // A name that code looks up by it is a doubt of its own.
            Strings::Values => {
                self.b.lacks(node, Roles::KEY);
                self.path_in_text(node);
                self.fields_in_text(node);
                if quoted(node).is_some_and(|text| &self.b.source[text] == "__dict__") {
                    self.sets(None, None);
                }
            }
        }
        if let Some((_, decl)) = self.repeated.take_if(|(start, _)| *start == node.start_byte()) {
            let id = self.b.add_use(node, Place::Bare, Usage::Listed);
            self.b.facts.uses[id].lexical = Lexical::Local(decl);
        }
        // The holes of an f-string.
        self.within(Strings::Values, |python| {
            for hole in parts(node).filter(|part| part.kind() == "interpolation") {
                let first = python.b.facts.uses.len();
                python.node(hole);
                let mut cursor = hole.walk();
                if hole.children(&mut cursor).any(|part| part.kind() == "=") {
                    // `f"{name=}"` prints the name as well.
                    let shown = &python.b.facts.uses.as_slice()[first..];
                    let shown: Vec<_> = shown.iter().map(|each| (each.name, each.span)).collect();
                    python.b.facts.quotes.extend(shown);
                }
            }
        });
        self.b.term(term)
    }

    /// `patch("kit.Row.save")` and `run("main:app")`: takes note of each name together with what it stands in.
    fn path_in_text(&mut self, node: Node) {
        let Some(text) = quoted(node).map(|range| &self.b.source[range]) else { return };
        let words: Vec<_> = text.split(['.', ':']).collect();
        if words.len() > 1 && words.iter().all(is_name) {
            let span = self.b.span(node);
            for pair in words.windows(2) {
                // By the first one, somebody who only knows the name finds the second one.
                for name in [format!(".{}", pair[1]), pair.join(".")] {
                    let name = self.b.name(&name);
                    self.b.facts.quotes.push((name, span));
                }
            }
        }
    }

    /// `"{0.name:>9}".format(row)` and `"%(name)s" % vars(row)`: takes note of each name with a brace in front of it.
    fn fields_in_text(&mut self, node: Node) {
        let Some(text) = quoted(node).map(|range| &self.b.source[range]) else { return };
        let braces = text.split('{').skip(1).filter_map(|rest| rest.split_once(['!', ':', '}']));
        let fields = braces.chain(text.split("%(").skip(1).filter_map(|rest| rest.split_once(')')));
        let is_part = |each: char| each.is_alphanumeric() || "_.[]".contains(each);
        let span = self.b.span(node);
        for (field, _) in fields.filter(|(field, _)| field.chars().all(is_part)) {
            for word in field.split(['.', '[', ']']).filter(is_name) {
                let name = self.b.name(&format!("{{{word}"));
                self.b.facts.quotes.push((name, span));
            }
        }
    }

    /// Says of each word in a string that it names nothing.
    fn exclude_words(&mut self, node: Node) {
        let Some(range) = quoted(node) else { return };
        for word in words(&self.b.source[range.clone()]) {
            // To the syntax, `Kind = Literal["name"]` has a string as any other.
            self.b.lacking.insert(range.start + word.start, Roles::ANY | Roles::KEY);
        }
    }

    /// `"module.Type[Other]"` between quotes. Of a text that nobody can read, each word can be a use.
    fn quoted_type(&mut self, node: Node) -> TermId {
        if let Some(ty) = self.read_quoted(node) {
            return ty;
        }
        let (source, range) = (self.b.source, quoted(node).unwrap_or_default());
        for word in words(&source[range.clone()]) {
            let word = range.start + word.start..range.start + word.end;
            let (name, span) = (self.b.name(&source[word.clone()]), self.b.byte_span(&word));
            self.b.push_use(name, span, Place::Unplaced, Usage::Read);
        }
        Builder::unknown()
    }

    fn read_quoted(&mut self, node: Node) -> Option<TermId> {
        let content = parts(node).find(|part| part.kind() == "string_content")?;
        let range = quoted(node)?;
        let source = self.b.source;
        let text = &source[range.clone()];
        let blank = text.len() - text.trim_start().len();
        if text.contains(['\\', '\n']) || text.trim().is_empty() {
            return None;
        }
        let mut place = content.start_position();
        place.column += blank;
        let inside = range.start + blank..range.start + text.trim_end().len();
        let id = Language::Python.id();
        let tree = language_for_id(id).and_then(|grammar| parse_range(source, inside, place, id, &grammar).ok());
        let is_readable = |root: Node| !root.has_error() && is_shallow(root, QUOTED_DEPTH);
        let tree = tree.filter(|tree| is_readable(tree.root_node()))?;
        let root = tree.root_node();
        let statement =
            first_part(root).filter(|only| root.named_child_count() == 1 && only.kind() == "expression_statement");
        let ty = statement.and_then(first_part).filter(|ty| !ty.kind().ends_with("assignment"))?;
        // The words in it have their own roles now.
        self.b.lacks(node, Roles::KEY);
        Some(self.node(ty))
    }

    /// Whether a name is `__all__` at the top of the file, the list of what `import *` takes.
    pub(super) fn is_list(&self, name: Node) -> bool {
        name.kind() == "identifier" && self.b.text(name) == LIST && self.b.scope() == Builder::module_scope()
    }

    pub(super) fn is_list_method(&self, callee: Node) -> bool {
        callee.kind() == "attribute" && callee.child_by_field_name("object").is_some_and(|object| self.is_list(object))
    }

    /// `__all__ = ["name", *other.__all__]`: each string is a use of what has the name. This also says in the facts whether
    /// all entries are known.
    pub(super) fn list(&mut self, value: Node) -> TermId {
        let is_closed = self.entries(value);
        self.end_list(is_closed);
        Builder::unknown()
    }

    /// `__all__.append("name")`, `__all__.extend(["name"])` and `__all__.remove("name")`
    pub(super) fn extend_list(&mut self, method: Node, given: Node) -> TermId {
        let name = last_name(self.b, method);
        let is_known = matches!(name, "append" | "extend");
        let is_closed = parts(given).fold(true, |all, entry| self.entries(entry) && all);
        if matches!(name, "clear" | "pop" | "remove") {
            // Nobody works out which entries are left.
            self.b.facts.exports = Default::default();
        }
        self.end_list(is_closed && is_known);
        Builder::unknown()
    }

    fn end_list(&mut self, is_closed: bool) {
        let own = self.variables.get(&(Builder::module_scope(), Name::new(LIST))).filter(|_| is_closed);
        let target = own.map_or(ExportTarget::Open, |own| ExportTarget::Own(*own));
        self.export(LIST, target);
    }

    fn export(&mut self, name: &str, target: ExportTarget) {
        let name = Some(self.b.name(name));
        self.b.facts.exports.push(Export { name, target, type_only: false, is_kept: false });
    }

    /// Reads the entries of such a list, and says whether these are all.
    fn entries(&mut self, node: Node) -> bool {
        match node.kind() {
            "string" if quoted(node).is_some_and(|text| !text.is_empty()) => {
                let id = self.b.add_use(node, Place::Bare, Usage::Listed);
                let name = self.b.facts.uses[id].name;
                self.b.facts.exports.push(Export {
                    name: Some(name),
                    target: ExportTarget::Local(name),
                    type_only: false,
                    is_kept: false,
                });
                true
            }
            "list" | "tuple" | "set" | "list_splat" | "parenthesized_expression" | "expression_list" => {
                parts(node).fold(true, |all, part| self.entries(part) && all)
            }
            "binary_operator" => parts(node).fold(true, |all, side| self.entries(side) && all),
            "call" if matches!(last_name(self.b, node), "list" | "tuple" | "sorted") => {
                self.field(node, "function");
                let given = node.child_by_field_name("arguments");
                given.into_iter().flat_map(parts).fold(true, |all, part| self.entries(part) && all)
            }
            "attribute" if last_name(self.b, node) == LIST => {
                self.node(node);
                let module = node.child_by_field_name("object").filter(|module| module.kind() == "identifier");
                let Some(module) = module.map(|module| self.b.name(self.b.text(module))) else { return false };
                self.export(LIST, ExportTarget::Local(module));
                true
            }
            "identifier" => {
                self.node(node);
                self.is_list(node)
            }
            _ => {
                self.node(node);
                false
            }
        }
    }

    /// `T = TypeVar("T")`: a type checker wants the string to be the name of the variable. Gives the place of the string.
    pub(super) fn repeating(&self, variable: Node, value: Node, decl: DeclId) -> Option<(usize, DeclId)> {
        let function = value.child_by_field_name("function").filter(|_| value.kind() == "call")?;
        self.known_as(function).filter(|name| has_word(NAMING, name))?;
        let given = value.child_by_field_name("arguments")?;
        let first = first_part(given)?;
        (self.b.source[quoted(first)?] == *self.b.text(variable)).then(|| (first.start_byte(), decl))
    }
}
