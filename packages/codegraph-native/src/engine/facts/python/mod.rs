//! Python syntax to facts: names and the scopes that have them. The sibling modules read everything else.
//!
//! Python has no declarations. The first plain write of a name in a scope declares its variable here, and each later one is
//! a use of that. A function, a class and an import are each a declaration of their own, however many have one name. Which
//! of them a name means follows from the order in which the code runs ([`super::flow`]).

mod definitions;
mod expressions;
mod imports;
mod statements;
mod strings;

use tree_sitter::Node;

use super::builder::{first_part, parts, parts_of, Builder, ROOT_PATH};
use super::flow::{Exit, Held};
use super::lowering::Lowering;
use super::*;
use crate::engine::name::{HashedMap, HashedSet};
pub(crate) use expressions::COPY_HOOKS;
pub(crate) use strings::{quoted, roles};

/// Forms that only stand around statements and expressions, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 21] = [
    "assert_statement",
    "block",
    "chevron",
    "dictionary_splat",
    "elif_clause",
    "else_clause",
    "exec_statement",
    "expression_statement",
    "format_expression",
    "format_specifier",
    "if_clause",
    "interpolation",
    "list_splat",
    "module",
    "pair",
    "parenthesized_list_splat",
    "print_statement",
    "slice",
    "with_clause",
    "with_item",
    "yield",
];

/// Tokens with a kind of their own that spell no name. A form without parts is a token as well.
pub(crate) const NOT_NAMES: [&str; 23] = [
    "break_statement",
    "comment",
    "continue_statement",
    "ellipsis",
    "escape_interpolation",
    "escape_sequence",
    "false",
    "float",
    "import_prefix",
    "integer",
    "keyword_separator",
    "line_continuation",
    "none",
    "pass_statement",
    "positional_separator",
    "raise_statement",
    "return_statement",
    "string_end",
    "string_start",
    "true",
    "type_conversion",
    "wildcard_import",
    "yield",
];

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    builder.follow_order();
    builder.facts.is_untyped = true;
    builder.facts.public_api = strings::public_api(root, builder);
    let mut python = Python {
        b: builder,
        variables: HashedMap::default(),
        attributes: HashedMap::default(),
        is_generic: false,
        own_variable: None,
        entered_by: "with",
        children: HashedSet::default(),
        outer: HashedMap::default(),
        overloads: HashedSet::default(),
        strings: Strings::Values,
        receiver: None,
        class: None,
        classes: HashMap::new(),
        supers: HashMap::new(),
        known: HashMap::new(),
        narrowed: Vec::new(),
        given: Vec::new(),
        repeated: None,
        is_for_types: false,
        way: Way::Plain,
    };
    python.children(root);
    python.settle_attributes();
    let given = std::mem::take(&mut python.given);
    let given = given.into_iter().filter(|(_, value)| python.has_value(*value));
    let mut given: Vec<_> = given.map(|(name, _)| name).collect();
    given.sort_unstable_by_key(|name| name.index());
    given.dedup();
    python.b.facts.given = given;
}

/// Nothing outside the syntax says where the names of a text belong.
pub(crate) fn skim(_: &str, _: &mut Builder) {}

/// `replace(row, size=1)` gives another value of the class of `row`, whose fields its labels name.
const COPYING: [&str; 2] = ["evolve", "replace"];

/// What makes a type or a variable of types. A type checker wants its first argument to be the name of the variable.
const NAMING: &str =
    "Enum Flag IntEnum IntFlag NamedTuple NewType ParamSpec StrEnum TypeAliasType TypeVar TypeVarTuple \
                      TypedDict namedtuple";

/// The modules that have them, and `Protocol`.
const KNOWN_MODULES: [&str; 8] =
    ["attr", "attrs", "collections", "copy", "dataclasses", "enum", "typing", "typing_extensions"];

/// What code can have from them.
fn known_names() -> impl Iterator<Item = &'static str> {
    COPYING.into_iter().chain(NAMING.split(' ')).chain(["Protocol"])
}

/// Whether a list of words has this one.
fn has_word(words: &str, word: &str) -> bool {
    words.split(' ').any(|each| each == word)
}

/// What the strings around the current place are.
#[derive(Clone, Copy, PartialEq)]
enum Strings {
    Values,
    /// Types that are written between quotes.
    Types,
    /// Values inside of a written type: `Literal["name"]`.
    Words,
}

/// The first parameter of the method around the current place.
#[derive(Clone, Copy)]
struct Receiver {
    name: NameId,
    /// The class, and the scope that its body is.
    class: TypePath,
    body: ScopeId,
    /// It is the class itself: `cls`.
    is_class: bool,
}

/// What a class says before its body.
#[derive(Default)]
struct Class<'s> {
    name: &'s str,
    bases: Vec<TermId>,
    /// Its variables are values of the class itself.
    is_enum: bool,
    /// Whatever has the same members can stand for it.
    is_protocol: bool,
    /// What a call takes if nothing else creates a value: `name: Type` in the body of a dataclass.
    fields: Vec<(TermId, Tag)>,
    /// Whether the class has `__init__`, and what its own `__new__` takes.
    has_init: bool,
    /// A decorator can make another class of it, so nobody knows what its attributes hold.
    is_open: bool,
    new: Option<SignatureId>,
}

struct Python<'b, 's> {
    b: &'b mut Builder<'s>,
    /// The one declaration of each variable.
    variables: HashedMap<(ScopeId, Name), DeclId>,
    /// The attributes that methods give a class, by the scope of its body.
    attributes: HashedMap<(ScopeId, Name), DeclId>,
    /// The parameters around the current place are those of a function with type parameters.
    is_generic: bool,
    /// The variable of types that stands for the class around the code: `self: T`.
    own_variable: Option<&'s str>,
    /// The words that start the `with` around the current place.
    entered_by: &'static str,
    /// The names of modules beside this one that the text imports something from: `from .child import name`.
    children: HashedSet<NameId>,
    /// The scope that `nonlocal name` leads to, or nothing if one of several binds the name later in the text.
    outer: HashedMap<(ScopeId, Name), Option<ScopeId>>,
    /// The names whose last function was an `@overload`, so that the next one belongs to it.
    overloads: HashedSet<(ScopeId, Name)>,
    strings: Strings,
    receiver: Option<Receiver>,
    /// The class around the current place, whose private names the code there sees.
    class: Option<TypePath>,
    classes: HashMap<TypePath, Class<'s>>,
    /// The types that stand for what classes get from others: `super()`.
    supers: HashMap<TypePath, TypePath>,
    /// The names that the file has for something of [`KNOWN_MODULES`], and nothing for the name of such a module.
    known: HashMap<NameId, Option<&'static str>>,
    /// What the function around has asked for its class, so that its written type says too little: `isinstance(it, Box)`.
    narrowed: Vec<&'s str>,
    /// The attributes that code gives a value for an object that can be anything, and the values. What a class or a module
    /// says of such a name without writing a type is only a start. The empty name stands for one that code works out.
    given: Vec<(NameId, TermId)>,
    /// Where the string starts that has to repeat the name of a variable.
    repeated: Option<(usize, DeclId)>,
    /// Whether the code around only runs for a type checker.
    is_for_types: bool,
    /// How the imports of the current statement are loaded.
    way: Way,
}

/// Where a name is bound, and what a declaration there says.
struct Home {
    scope: ScopeId,
    container: TypePath,
    flags: Flags,
}

impl<'s> Lowering<'s> for Python<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            kind if TRANSPARENT.contains(&kind) => self.children(node),
            _ if self.statement(node) => {}
            _ => return self.expression(node),
        }
        Builder::unknown()
    }
}

impl<'s> Python<'_, 's> {
    /// Nothing for a name that some function around has only later in the text.
    fn home(&self, name: NameId) -> Option<Home> {
        let is_passed =
            |scope: &ScopeId| matches!(self.b.facts.scopes[*scope].kind, ScopeKind::Block | ScopeKind::Head);
        let mut around = self.b.facts.scopes_from(self.b.scope()).map(|(scope, _)| scope);
        // A name that `:=` binds in a comprehension, or in what a parameter is set to, belongs to the code around it.
        let own = around.find(|scope| !is_passed(scope)).unwrap_or(Builder::module_scope());
        let spot = (own, self.b.facts.name(name));
        let is_global = self.b.flow.globals.contains(&spot);
        let scope =
            if is_global { Builder::module_scope() } else { self.outer.get(&spot).copied().unwrap_or(Some(own))? };
        let (container, flags) = match self.b.facts.scopes[scope].kind {
            ScopeKind::Module if self.is_for_types || own != scope => (ROOT_PATH, Flags::EXPORTED | Flags::IMPLICIT_PRIVATE),
            ScopeKind::Module => (ROOT_PATH, Flags::EXPORTED),
            ScopeKind::Type => {
                let class = self.b.container();
                let is_protocol = self.classes.get(&class).is_some_and(|class| class.is_protocol);
                (class, if is_protocol { Flags::MEMBER | Flags::SIGNATURE } else { Flags::MEMBER })
            }
            _ => (self.b.container(), Flags::default()),
        };
        Some(Home { scope, container, flags })
    }

    /// Declares a name where the code stands.
    fn declare(&mut self, node: Node, kind: DeclKind, flags: impl Into<Properties>) -> Option<DeclId> {
        let name = self.b.spelled(node).1;
        let home = self.home(name)?;
        self.beside_child(node);
        let decl = self.b.declare_in(node, kind, flags.into() | home.flags, home.scope, home.container);
        if home.flags.has(Flags::MEMBER) {
            // The names of a class are bare names in its own body.
            self.b.bind(decl);
        }
        Some(decl)
    }

    /// Doubts a name that only some ways through the code give another value than a module of the package that was imported.
    fn beside_child(&mut self, node: Node) {
        const SOMETIMES: [&str; 6] =
            ["for_statement", "if_statement", "match_statement", "try_statement", "while_statement", "with_statement"];
        if self.children.is_empty() {
            return;
        }
        let name = self.b.spelled(node).1;
        let is_public = self.home(name).is_some_and(|home| home.scope == Builder::module_scope());
        if is_public && self.children.contains(&name) {
            let mut around = std::iter::successors(node.parent(), Node::parent);
            if around.any(|node| SOMETIMES.contains(&node.kind())) {
                self.b.add_use(node, Place::Unplaced, Usage::Read);
            }
        }
    }

    /// Gives a name a value. This says which variable that is, and whether the write declares it.
    fn write(&mut self, node: Node) -> Option<(DeclId, bool)> {
        let name = self.b.spelled(node).1;
        let Home { scope, .. } = self.home(name)?;
        let spot = (scope, self.b.facts.name(name));
        let Some(&known) = self.variables.get(&spot) else {
            let decl = self.declare(node, DeclKind::Variable, Flags::default())?;
            self.variables.insert(spot, decl);
            return Some((decl, true));
        };
        self.write_known(node, known);
        if self.b.scope() == scope && scope == Builder::module_scope() && !self.is_for_types {
            self.b.facts.decls[known].flags.remove(Flags::IMPLICIT_PRIVATE);
        }
        self.b.bind_in(scope, known);
        self.b.flow.reassigned.insert(known);
        Some((known, false))
    }

    fn write_known(&mut self, node: Node, variable: DeclId) {
        let id = self.b.add_use(node, Place::Bare, Usage::Write);
        self.b.facts.uses[id].lexical = Lexical::Local(variable);
    }

    /// `name: Type` without a value. It says that there is a variable, and binds nothing.
    fn note(&mut self, node: Node) -> Option<(DeclId, bool)> {
        let name = self.b.spelled(node).1;
        let Home { scope, .. } = self.home(name)?;
        let spot = (scope, self.b.facts.name(name));
        if let Some(&known) = self.variables.get(&spot) {
            self.write_known(node, known);
            return Some((known, false));
        }
        // Until the variable has a value, a name in the body of a class is the one of the file: `date: date`.
        let is_weak = self.b.facts.scopes[scope].kind == ScopeKind::Type;
        let (written, held) = self.held(|python| python.write(node));
        if !is_weak {
            self.b.release(held);
        }
        written
    }

    /// Reads something whose bindings count only later, because the text writes the name first: `name = value`.
    fn held<T>(&mut self, read: impl FnOnce(&mut Self) -> T) -> (T, Held) {
        let outer = self.b.hold();
        let result = read(self);
        (result, self.b.held(outer))
    }

    /// Reads something in another context of strings.
    fn within<T>(&mut self, strings: Strings, read: impl FnOnce(&mut Self) -> T) -> T {
        let around = std::mem::replace(&mut self.strings, strings);
        let result = read(self);
        self.strings = around;
        result
    }

    /// What code of a module that everybody knows has at a node, under whatever name the file has for it.
    fn known_as(&self, node: Node) -> Option<&'static str> {
        let known = |node: Node| {
            let name = self.b.known(self.b.text(node)).filter(|_| node.kind() == "identifier")?;
            self.known.get(&name).copied()
        };
        let Some(object) = node.child_by_field_name("object") else { return known(node).flatten() };
        let name = last_name(self.b, node);
        known_names().find(|each| known(object) == Some(None) && *each == name)
    }

    /// The name at a node. Python takes several spellings for one.
    fn name_at(&mut self, node: Node) -> Name {
        let name = self.b.spelled(node).1;
        self.b.facts.name(name)
    }

    fn each<'t>(&mut self, nodes: impl IntoIterator<Item = Node<'t>>) {
        for node in nodes {
            self.node(node);
        }
    }

    fn typing(&mut self, decl: DeclId, typing: Typing) {
        self.b.facts.decls[decl].typing = typing;
    }

    /// Takes note of a value that a variable or an attribute gets. Of several, those count on which its values agree.
    fn gains(&mut self, decl: DeclId, value: TermId, is_first: bool) {
        let Decl { typing, scope, container, .. } = self.b.facts.decls[decl];
        let around = self.b.facts.scopes[scope].kind;
        let is_member = around == ScopeKind::Type;
        let is_enum = is_member && self.receiver.is_none() && self.classes.get(&container).is_some_and(|it| it.is_enum);
        if around == ScopeKind::Module || is_member && !is_enum {
            // Other code can give it another value.
            self.b.facts.decls[decl].flags |= Flags::LOOSE;
        }
        let typing = match typing {
            Typing::Written(_) => typing,
            _ if is_enum => Typing::Value(self.b.term(Term::This { class: container, instance: true })),
            _ if is_first => Typing::Value(value),
            Typing::Value(known) => Typing::Value(self.any(&[known, value])),
            Typing::Unknown => typing,
        };
        self.typing(decl, typing);
    }

    /// Says what the values of each attribute have in common, once all of them are read. `None` beside another one has no
    /// members, a number or a text has other ones than an object. `None` alone, also in a variable of the module, only says
    /// that somebody else gives it a value.
    fn settle_attributes(&mut self) {
        for at in 0..self.b.facts.decls.len() {
            let id = DeclId::new(at);
            let Decl { name, flags, scope, container, typing, .. } = self.b.facts.decls[id];
            let Typing::Value(value) = typing else { continue };
            if !flags.has(Flags::LOOSE) {
                continue;
            }
            let mut values = Vec::new();
            self.values_of(value, &mut values);
            let is_literal = |value: &TermId| matches!(self.b.facts.terms[*value], Term::Literal(_));
            let others: Vec<_> = values.iter().copied().filter(|value| self.has_value(*value)).collect();
            let is_mixed = others.iter().any(is_literal) && !others.iter().all(is_literal);
            let is_open = self.classes.get(&container).is_some_and(|class| class.is_open);
            let is_member = flags.has(Flags::MEMBER);
            // `import fast` can stand beside `except ImportError: fast = None`.
            let chain = self.b.bindings.get(&(scope, self.b.facts.name(name)));
            let is_sole = is_member || chain.is_some_and(|chain| chain.iter().all(|each| each == Binder::Decl(id)));
            let known = match others[..] {
                _ if is_member && (is_mixed || is_open) => Typing::Value(Builder::unknown()),
                [] if is_sole => Typing::Unknown,
                _ if !is_member => continue,
                _ => Typing::Value(if let [only] = others[..] { only } else { self.any(&others) }),
            };
            self.typing(id, known);
        }
    }

    /// Only `None` says nothing about the members that a write can introduce.
    fn has_value(&self, value: TermId) -> bool {
        match self.b.facts.terms[value] {
            Term::Literal(Literal::Nothing) => false,
            Term::OneOf(list) => self.b.facts.list(list).iter().any(|&value| self.has_value(value)),
            _ => true,
        }
    }

    /// The single values behind one that stands for several.
    fn values_of(&self, value: TermId, found: &mut Vec<TermId>) {
        match self.b.facts.terms[value] {
            Term::OneOf(list) => self.b.facts.list(list).iter().for_each(|each| self.values_of(*each, found)),
            _ => found.push(value),
        }
    }

    fn any(&mut self, values: &[TermId]) -> TermId {
        let list = self.b.list(values);
        self.b.term(Term::OneOf(list))
    }

    fn exclude(&mut self, node: Node, why: Exclusion) {
        self.b.add_use(node, Place::Excluded(why), Usage::Read);
    }
}

/// Whether only the class around the code has a name: `__name`.
pub(crate) fn is_private(name: &str) -> bool {
    name.starts_with("__") && !name.ends_with("__")
}

/// Where the private name starts in `_Account__limit`, by which code outside of the class `Account` knows it.
pub(crate) fn behind_class(name: &str) -> Option<usize> {
    let class = name.strip_prefix('_').filter(|rest| rest.starts_with(char::is_uppercase))?;
    let at = class.find("__")? + 1;
    is_private(&name[at..]).then_some(at)
}

/// The last word of `name`, `module.name` and `module.name(...)`, by which decorators and typing forms are known.
fn last_name<'s>(builder: &Builder<'s>, node: Node) -> &'s str {
    match node.kind() {
        "call" => node.child_by_field_name("function").map_or("", |callee| last_name(builder, callee)),
        "attribute" => node.child_by_field_name("attribute").map_or("", |name| builder.text(name)),
        "identifier" => builder.text(node),
        _ => "",
    }
}
