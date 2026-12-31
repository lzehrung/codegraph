//! Ruby syntax to facts: names, and what `self` is around them. The sibling modules read definitions and variables.
//!
//! Ruby knows three kinds of names around a place, and each has scopes of its own here. Variables belong to the method, the
//! block or the body around them, and no `def`, `class` or `module` lets one through. So the code of a body stands in a
//! block of its own, and whatever is defined in the body stands beside that block. Constants belong to the modules that are
//! written around the place. Methods and `@name` belong to `self`.
//!
//! A group of tests, `describe "a box" do`, is a class without a name that extends the group around it.

mod definitions;
mod made;
mod variables;

use std::collections::{HashMap, HashSet, VecDeque};
use std::ops::Range;

use tree_sitter::Node;

use super::builder::{first_part, parts, Builder, EXPORTS_PATH, ROOT_PATH};
use super::flags::ruby as marks;
use super::lowering::Lowering;
use super::*;
use crate::engine::name::hash_of;

/// Forms that only stand around statements and expressions, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 59] = [
    "argument_list",
    "array",
    "bare_string",
    "begin",
    "begin_block",
    "binary",
    "block_body",
    "body_statement",
    "break",
    "case",
    "case_match",
    "chained_string",
    "conditional",
    "delimited_symbol",
    "do",
    "element_reference",
    "else",
    "elsif",
    "end_block",
    "ensure",
    "exceptions",
    "expression_reference_pattern",
    "hash",
    "hash_splat_argument",
    "heredoc_body",
    "if",
    "if_guard",
    "if_modifier",
    "in",
    "interpolation",
    "next",
    "parenthesized_statements",
    "pattern",
    "program",
    "range",
    "redo",
    "regex",
    "rescue",
    "rescue_modifier",
    "retry",
    "return",
    "right_assignment_list",
    "splat_argument",
    "string",
    "string_array",
    "subshell",
    "superclass",
    "symbol_array",
    "then",
    "unary",
    "unless",
    "unless_guard",
    "unless_modifier",
    "until",
    "until_modifier",
    "when",
    "while",
    "while_modifier",
    "yield",
];

/// Calls with a block that open a group of tests.
const GROUPS: [&str; 12] = [
    "context",
    "describe",
    "example_group",
    "fcontext",
    "fdescribe",
    "feature",
    "include_examples",
    "it_behaves_like",
    "shared_context",
    "shared_examples",
    "shared_examples_for",
    "xdescribe",
];

/// Methods of Ruby and of test libraries that run a block as the code around it.
const KEEPING: [&str; 22] = [
    "Array", "Hash", "Thread", "assert", "assert_difference", "assert_equal", "assert_nil", "assert_no_difference",
    "assert_nothing_raised", "assert_raises", "at_exit", "catch", "expect", "fork", "format", "lambda", "loop", "open", "proc",
    "refute", "silence_warnings", "trap",
];

/// Calls by which a method can run its block for another object.
const HANDING_ON: [&str; 7] =
    ["class_eval", "class_exec", "define_method", "instance_eval", "instance_exec", "module_eval", "module_exec"];

/// The module that gives whoever includes the one around it methods for the class.
pub(crate) const CLASS_METHODS: &str = "ClassMethods";

/// Tokens with a kind of their own that spell no name.
pub(crate) const NOT_NAMES: &[&str] = &[
    "character",
    "encoding",
    "escape_sequence",
    "false",
    "file",
    "float",
    "forward_argument",
    "forward_parameter",
    "hash_splat_nil",
    "heredoc_beginning",
    "heredoc_end",
    "integer",
    "line",
    "nil",
    "self",
    "super",
    "true",
    "uninterpreted",
];

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let module = Builder::module_scope();
    let main = builder.unnamed_path();
    let around = Around {
        class: ROOT_PATH,
        home: module,
        nesting: module,
        itself: Itself::Main,
        asked: builder.term(Term::Inline(main)),
        is_body: true,
        is_meta: false,
        is_group: false,
    };
    let mut ruby = Ruby {
        b: builder,
        around,
        texts: VecDeque::new(),
        main,
        is_torn: root.is_error(),
        read: HashSet::new(),
        methods: HashMap::new(),
        hands_on: false,
    };
    if ruby.b.source.contains("<<") {
        ruby.collect_texts(root);
    }
    let whole = ruby.b.span(root);
    ruby.b.enter(ScopeKind::Block, whole);
    // An error at the root can have torn a class apart, and the forms in it still are what they are.
    ruby.children(root);
    ruby.read_texts(root.end_byte());
    ruby.b.leave();
}

/// Where to find all constants that somebody reads from a module of this name, whatever stands around the module.
pub(crate) fn read_from(module: Name) -> TypePath {
    of_values(path_of(EXPORTS_PATH, module))
}

/// Where to find whatever has a module of this name directly above it. The kind of the base says how.
pub(crate) fn below(module: Name) -> TypePath {
    of_values(path_of(path_of(EXPORTS_PATH, module), Name::new("<")))
}

/// The same for a class without a name, which only its own file knows, by its identity.
pub(crate) fn below_unnamed(stable: u64) -> TypePath {
    own_file_path(hash_of((stable, "<")))
}

/// What has the methods that `def self.size` makes outside of every class. All files share that object.
pub(crate) fn of_main() -> TypePath {
    of_values(path_of(EXPORTS_PATH, Name::new("main")))
}

/// The name that a symbol spells: `size` in `:size` and in `%i[size]`.
pub(crate) fn symbol(node: Node, source: &str) -> Option<Range<usize>> {
    let range = node.byte_range();
    let start = range.start + usize::from(node.kind() == "simple_symbol");
    let is_name = source[start..range.end].starts_with(|first: char| matches!(first, '_' | '@' | '$') || first.is_alphabetic());
    (is_name && !source[start..range.end].contains("#{")).then_some(start..range.end)
}

/// What `self` is at a place.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Itself {
    /// The object that runs a file outside of any class.
    Main,
    /// The class or module around the place.
    Class,
    /// A value of it.
    Instance,
    /// Either of the two: a block in the body of a class, as in `before_action { @row = row }`.
    Either,
    Unknown,
}

/// What a place belongs to.
#[derive(Clone, Copy)]
struct Around {
    /// The module that methods and `@name` belong to, and the scope that has them.
    class: TypePath,
    home: ScopeId,
    /// The scope of the module that constants belong to.
    nesting: ScopeId,
    itself: Itself,
    /// `self` as a term.
    asked: TermId,
    /// The code runs while the module is defined, and not when somebody calls it.
    is_body: bool,
    /// What the code defines is for the class itself: `class << self`.
    is_meta: bool,
    /// The class is a group of tests.
    is_group: bool,
}

struct Ruby<'b, 's, 't> {
    b: &'b mut Builder<'s>,
    around: Around,
    /// The texts behind `<<~TEXT` that nobody has read yet. They stand on the lines below the expression that they are in,
    /// wherever the tree has room for them.
    texts: VecDeque<Node<'t>>,
    /// The path of what `self` has outside of any class.
    main: TypePath,
    /// Whether the parser lost the root of the file, so that nobody knows which class a method belongs to.
    is_torn: bool,
    /// The names with `::` that the file has read, each once for the module around it.
    read: HashSet<(TypePath, &'s str)>,
    /// The last definition of each method so far, by the path of the name.
    methods: HashMap<TypePath, DeclId>,
    /// Whether the method around the place hands its block on.
    hands_on: bool,
}

impl<'s> Lowering<'s> for Ruby<'_, 's, '_> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        self.read_texts(node.start_byte());
        match node.kind() {
            kind if TRANSPARENT.contains(&kind) => self.children(node),
            "identifier" => return self.identifier(node),
            "constant" => return self.name_term(node, Place::Bare, Usage::Type),
            "scope_resolution" => return self.path(node),
            "self" => return self.around.asked,
            "call" => return self.call(node),
            "class" | "module" => self.module(node),
            "singleton_class" => self.singleton_class(node),
            "method" | "singleton_method" => self.method(node),
            "lambda" => self.lambda(node),
            "pair" => self.pair(node),
            "block_argument" => {
                self.hands_on |= first_part(node).is_none_or(|block| block.kind() == "identifier");
                self.children(node);
            }
            "simple_symbol" | "bare_symbol" => self.symbol(node),
            "alias" => self.alias(node),
            "undef" => parts(node).for_each(|name| self.unknown(name)),
            _ => return self.variable_form(node),
        }
        Builder::unknown()
    }
}

impl<'s, 't> Ruby<'_, 's, 't> {
    fn collect_texts(&mut self, root: Node<'t>) {
        let mut cursor = root.walk();
        loop {
            let node = cursor.node();
            if node.kind() == "heredoc_body" {
                self.texts.push_back(node);
            } else if cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    return;
                }
            }
        }
    }

    /// Reads the texts that stand before a place, so that all names come in the order of the source.
    fn read_texts(&mut self, until: usize) {
        while self.texts.front().is_some_and(|text| text.start_byte() < until) {
            if let Some(text) = self.texts.pop_front() {
                self.children(text);
            }
        }
    }

    fn name_term(&mut self, node: Node, place: Place, usage: Usage) -> TermId {
        self.read_texts(node.start_byte());
        self.b.name_term(node, place, usage)
    }

    /// A name of which nobody knows here what it belongs to.
    fn unknown(&mut self, node: Node) {
        match node.kind() {
            "identifier" | "constant" | "hash_key_symbol" | "simple_symbol" | "bare_symbol" | "global_variable" => {
                self.name_term(node, Place::Member(Builder::unknown()), Usage::Read);
            }
            "setter" => first_part(node).into_iter().for_each(|name| self.unknown(name)),
            _ => {
                self.node(node);
            }
        }
    }

    fn itself(&mut self, around: &Around) -> TermId {
        let class = around.class;
        match around.itself {
            Itself::Main => self.b.term(Term::Inline(self.main)),
            Itself::Class => self.b.term(Term::This { class, instance: false }),
            Itself::Instance => self.b.term(Term::This { class, instance: true }),
            Itself::Either => {
                let each = [true, false].map(|instance| self.b.term(Term::This { class, instance }));
                let each = self.b.list(&each);
                self.b.term(Term::OneOf(each))
            }
            Itself::Unknown => Builder::unknown(),
        }
    }

    /// Goes on with another `self`, and gives the one so far.
    fn stand_for(&mut self, around: Around) -> Around {
        let asked = self.itself(&around);
        std::mem::replace(&mut self.around, Around { asked, ..around })
    }

    /// A word alone is a variable from its first write on, and a call before.
    fn identifier(&mut self, node: Node) -> TermId {
        let text = self.b.text(node);
        if self.b.declaring_scope(text).is_some() {
            return self.name_term(node, Place::Bare, Usage::Read);
        }
        if self.is_given(node) {
            self.name_term(node, Place::Excluded(Exclusion::Description), Usage::Read);
        } else {
            self.called(node, self.around.asked, Usage::Call(Some(0)));
            if text == "module_function" && self.around.is_body && self.around.itself == Itself::Class {
                self.add_modules(text, None);
            }
        }
        Builder::unknown()
    }

    /// The parameter that a block has without writing one: `it`, `_1`.
    fn is_given(&self, node: Node) -> bool {
        let is_block = |scope: &Scope| scope.kind == ScopeKind::Block && scope.decl.is_none();
        let is_word = matches!(self.b.text(node), "it" | "_1" | "_2" | "_3");
        is_word && self.b.facts.scopes_from(self.b.scope()).take_while(|(_, scope)| is_block(scope)).count() > 1
    }

    /// The name of a method in a call.
    fn called(&mut self, name: Node, of: TermId, usage: Usage) -> UseId {
        self.read_texts(name.start_byte());
        self.b.add_use(name, Place::Member(of), usage)
    }

    /// `Outer::Inner`, `::Top`, `Outer::method`
    fn path(&mut self, node: Node) -> TermId {
        let of = match node.child_by_field_name("scope") {
            Some(of) => self.node(of),
            None => self.b.term(Term::Space(ROOT_PATH)),
        };
        let Some(name) = node.child_by_field_name("name") else { return Builder::unknown() };
        if name.kind() == "constant" {
            let term = self.name_term(name, Place::Member(of), Usage::Type);
            let before = node.child_by_field_name("scope").map(|before| before.child_by_field_name("name").unwrap_or(before));
            let is_new = before.is_some() && self.read.insert((self.around.class, self.b.text(node)));
            if let Some(module) = before.filter(|before| is_new && before.kind() == "constant") {
                self.b.base(read_from(Name::new(self.b.text(module))), BaseKind::Reads, term, None);
            }
            return term;
        }
        self.called(name, of, Usage::Call(Some(0)));
        Builder::unknown()
    }

    fn call(&mut self, node: Node) -> TermId {
        let field = |name| node.child_by_field_name(name);
        let (receiver, method, arguments, block) = (field("receiver"), field("method"), field("arguments"), field("block"));
        let name = method.map_or("call", |method| self.b.text(method));
        if let (None, Some(method), Some(arguments), None) = (receiver, method, arguments, block) {
            if self.is_operand(method, arguments) {
                self.name_term(method, Place::Bare, Usage::Read);
                self.children(arguments);
                return Builder::unknown();
            }
        }
        if definitions::makes_class(self.b.source, node) {
            return self.made_class(node, None);
        }
        let of = receiver.map_or(self.around.asked, |receiver| self.node(receiver));
        let is_own = receiver.is_none_or(|receiver| receiver.kind() == "self");
        let is_in_class = is_own && self.around.is_body && self.around.itself == Itself::Class;
        let called = method.filter(|method| method.kind() != "super").map(|method| {
            let count = count(arguments.map_or(0, |arguments| parts(arguments).count()));
            self.called(method, of, Usage::Call(count))
        });
        self.hands_on |= HANDING_ON.contains(&name);
        if let ("require" | "require_relative" | "load" | "autoload", None, Some(arguments)) = (name, receiver, arguments) {
            self.load(name, arguments);
        }
        match made::by_word(name).filter(|_| is_own && self.around.itself == Itself::Class) {
            Some(makes) => arguments.into_iter().for_each(|arguments| self.make(arguments, makes)),
            None if is_in_class => self.add_modules(name, arguments),
            None => arguments.into_iter().for_each(|arguments| self.children(arguments)),
        }
        if let Some(block) = block {
            if self.opens_group(name, receiver) {
                self.group(block);
            } else if name == "class_methods" && is_in_class {
                self.class_methods(block);
            } else {
                let around = self.inside_block_of(name, receiver);
                let is_same = around.itself == self.around.itself;
                let is_as_before = receiver.is_none() && is_same && !KEEPING.contains(&name);
                self.block(block, around, called.filter(|_| is_as_before));
            }
        }
        // The class of whatever runs the method. That can be one below the class around it, as with `self`.
        if name == "class" && receiver.is_some_and(|receiver| receiver.kind() == "self") && self.around.itself == Itself::Instance {
            return self.b.term(Term::This { class: self.around.class, instance: false });
        }
        Builder::unknown()
    }

    /// `require "kit"` and `autoload :Kit, "kit"`, of which only a plain text says what is loaded.
    fn load(&mut self, word: &str, arguments: Node) {
        let Some(path) = parts(arguments).last().filter(|path| path.kind() == "string") else { return };
        let mut texts = parts(path);
        let (Some(text), None) = (texts.next().filter(|text| text.kind() == "string_content"), texts.next()) else { return };
        let mut import = Import::new(self.b.text(text).into(), ImportKind::Effect, self.b.scope());
        import.way = if word == "require_relative" { Way::Plain } else { Way::Require };
        self.b.import(import);
    }

    /// `include Kit`, `extend Kit` and `prepend Kit` in the body of a class, or any other call there.
    fn add_modules(&mut self, name: &str, arguments: Option<Node>) {
        let each: Vec<_> = arguments.into_iter().flat_map(parts).map(|each| (each, self.node(each))).collect();
        let class = self.around.class;
        let kind = match name {
            "include" | "prepend" if self.around.is_meta => BaseKind::Singleton,
            "include" => BaseKind::Embeds,
            "prepend" => BaseKind::Prepends,
            "extend" if !self.around.is_meta => BaseKind::Singleton,
            // The methods are some of the module itself as well. Nobody calls one there that the word leaves out.
            "module_function" => {
                let own = self.b.term(Term::This { class, instance: true });
                return self.b.base(class, BaseKind::Singleton, own, None);
            }
            _ => return,
        };
        // The first of several comes first, and of several calls the last.
        for (written, term) in each.into_iter().rev() {
            self.base(class, kind, Some(written), term);
        }
    }

    /// Says what stands above a class, and to whoever asks for that one what stands below it.
    fn base(&mut self, class: TypePath, kind: BaseKind, written: Option<Node>, term: TermId) {
        // A group of tests has no name that a relation could start from.
        let at = written.filter(|_| !self.around.is_group).map(|written| self.b.span(written));
        self.b.base(class, kind, term, at);
        let below = match self.b.facts.terms[term] {
            Term::Name(id) => below(self.b.facts.name(self.b.facts.uses[id].name)),
            Term::This { class, .. } => below_unnamed(FileFacts::first_stable(class)),
            _ => return,
        };
        let own = self.b.term(Term::This { class, instance: true });
        let both = self.b.term(Term::Dispatch(term, own));
        self.b.base(below, kind, both, None);
    }

    /// Whether a call opens a group of tests: `describe Box do`.
    fn opens_group(&self, name: &str, receiver: Option<Node>) -> bool {
        let is_here = match receiver {
            Some(receiver) => self.b.text(receiver) == "RSpec",
            None => self.around.is_group || self.around.itself == Itself::Main,
        };
        is_here && GROUPS.contains(&name)
    }

    fn group(&mut self, block: Node) {
        let path = self.b.unnamed_path();
        let above = match self.around.is_group {
            true => self.b.term(Term::This { class: self.around.class, instance: true }),
            // Whoever runs the tests can add modules to every group.
            false => Builder::unknown(),
        };
        self.base(path, BaseKind::Extends, None, above);
        let home = self.body_scope(block, path, None);
        let around = Around { class: path, home, itself: Itself::Class, is_body: true, is_meta: false, is_group: true, ..self.around };
        self.block(block, around, None);
    }

    /// `class_methods do` writes the module `ClassMethods`.
    fn class_methods(&mut self, block: Node) {
        let path = of_values(path_of(self.around.class, Name::new(CLASS_METHODS)));
        let home = self.body_scope(block, path, None);
        self.block(block, Around { class: path, home, ..self.around }, None);
    }

    /// The grammar takes `size -1` and `list *2` for calls. With a variable of the name, they are sums and products.
    fn is_operand(&self, name: Node, arguments: Node) -> bool {
        if name.kind() != "identifier" || self.b.source[arguments.byte_range()].starts_with('(') {
            return false;
        }
        let is_sign = first_part(arguments).is_some_and(|first| match first.kind() {
            "unary" | "splat_argument" | "block_argument" => true,
            "integer" | "float" => self.b.text(first).starts_with(['+', '-']),
            _ => false,
        });
        is_sign && self.b.declaring_scope(self.b.text(name)).is_some()
    }

    /// What `self` is in the block that a method gets. Most methods run it as the code around it, and some do not.
    fn inside_block_of(&self, name: &str, receiver: Option<Node>) -> Around {
        let around = self.around;
        let is_class_body = around.is_body && around.itself == Itself::Class;
        let is_own = receiver.is_none_or(|receiver| receiver.kind() == "self");
        let itself = match name {
            "class_eval" | "class_exec" | "module_eval" if is_own => around.itself,
            "class_eval" | "class_exec" | "module_eval" | "instance_eval" | "instance_exec" | "define_singleton_method" => {
                Itself::Unknown
            }
            "define_method" if is_own && around.itself == Itself::Class => Itself::Instance,
            "included" | "prepended" => around.itself,
            _ if is_class_body => Itself::Either,
            _ => around.itself,
        };
        Around { itself, is_body: around.is_body && itself == around.itself, ..around }
    }

    /// Reads a block. The method of a `call` can run it for another object than the one around it.
    fn block(&mut self, node: Node, around: Around, call: Option<UseId>) {
        let whole = self.b.span(node);
        self.b.enter(ScopeKind::Block, whole);
        let outer = self.around;
        if (around.itself, around.class) != (outer.itself, outer.class) {
            self.stand_for(around);
        } else {
            self.around = Around { asked: self.kept(call), ..around };
        }
        self.parameters(node.child_by_field_name("parameters"));
        self.field(node, "body");
        self.read_texts(node.end_byte());
        self.around = outer;
        self.b.leave();
    }

    /// `self` in a block that most likely runs for the object around it.
    fn kept(&mut self, call: Option<UseId>) -> TermId {
        let value = self.around.asked;
        match (call, self.b.facts.terms[value]) {
            (Some(call), _) => self.b.term(Term::After { call, value }),
            // One of one: what the object does not have can be a method of another one.
            (None, Term::This { .. } | Term::Inline(_)) => {
                let only = self.b.list(&[value]);
                self.b.term(Term::OneOf(only))
            }
            _ => value,
        }
    }

    /// `->(row) { row }`
    fn lambda(&mut self, node: Node) {
        let around = self.inside_block_of("lambda", None);
        self.b.enter(ScopeKind::Block, self.b.span(node));
        let outer = self.around;
        if around.itself == outer.itself {
            self.around = Around { asked: self.kept(None), ..around };
        } else {
            self.stand_for(around);
        }
        self.parameters(node.child_by_field_name("parameters"));
        let body = node.child_by_field_name("body").and_then(|block| block.child_by_field_name("body"));
        body.map(|body| self.node(body));
        self.read_texts(node.end_byte());
        self.around = outer;
        self.b.leave();
    }

    /// `size: 1` in a call or a hash. Without a value it stands for the variable or the method of the name. The key of
    /// `size => 1` is a value.
    fn pair(&mut self, node: Node) {
        let Some(key) = node.child_by_field_name("key") else { return };
        let value = node.child_by_field_name("value");
        if value.is_none() && key.kind() == "hash_key_symbol" {
            if self.b.declaring_scope(self.b.text(key)).is_some() {
                self.name_term(key, Place::Bare, Usage::Read);
            } else {
                self.called(key, self.around.asked, Usage::Call(Some(0)));
            }
            return;
        }
        if key.kind() == "hash_key_symbol" {
            self.unknown(key);
        } else {
            self.node(key);
        }
        value.map(|value| self.node(value));
    }

    /// What a symbol names depends on who gets it.
    fn symbol(&mut self, node: Node) {
        if symbol(node, self.b.source).is_some() {
            self.unknown(node);
        } else {
            self.children(node);
        }
    }
}
