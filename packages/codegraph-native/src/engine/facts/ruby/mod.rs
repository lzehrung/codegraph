//! Ruby syntax to facts: names, and what `self` is around them. The sibling modules read definitions and variables.
//!
//! Ruby knows three kinds of names around a place, and each has scopes of its own here. Variables belong to the method, the
//! block or the body around them, and no `def`, `class` or `module` lets one through. So the code of a body stands in a
//! block of its own, and whatever is defined in the body stands beside that block. Constants belong to the modules that are
//! written around the place. Methods and `@name` belong to `self`.
//!
//! A group of tests, `describe "a box" do`, is a class without a name that extends the group around it.

mod changes;
mod definitions;
mod lists;
mod made;
mod values;
mod variables;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::ops::Range;

use tree_sitter::Node;

use super::builder::{first_part, parts, parts_of, Builder, EXPORTS_PATH, ROOT_PATH};
use super::flags::ruby as marks;
use super::lowering::Lowering;
use super::*;
use crate::engine::name::hash_of;

/// Forms that only stand around statements and expressions, each of which keeps its meaning inside.
const TRANSPARENT: [&str; 28] = [
    "argument_list",
    "bare_string",
    "begin_block",
    "delimited_symbol",
    "end_block",
    "ensure",
    "exceptions",
    "expression_reference_pattern",
    "hash_splat_argument",
    "heredoc_body",
    "if_guard",
    "in",
    "interpolation",
    "pattern",
    "program",
    "range",
    "redo",
    "retry",
    "right_assignment_list",
    "splat_argument",
    "superclass",
    "unary",
    "unless_guard",
    "until",
    "until_modifier",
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

/// Words of a class body that add a module.
const ADDING: [&str; 3] = ["extend", "include", "prepend"];

/// Words of Ruby in a class body whose symbols name methods of its objects.
const OF_METHODS: [&str; 6] = ["module_function", "private", "protected", "public", "ruby2_keywords", "undef_method"];

/// The same for words of Rails. Only a run can show that the library calls the method.
const CALLING_BACK: [&str; 20] = [
    "after_action", "after_commit", "after_create", "after_create_commit", "after_destroy", "after_destroy_commit", "after_find",
    "after_initialize", "after_save", "after_update_commit", "around_action", "before_action", "before_create", "before_destroy",
    "before_save", "before_validation", "helper_method", "memoize", "skip_before_action", "validate",
];

/// Whether a text of a single word is taken for a constant as well.
const WORDS_COUNT: bool = true;

/// Words whose symbols name constants of the module.
const OF_CONSTANTS: [&str; 4] = ["autoload", "deprecate_constant", "private_constant", "public_constant"];

/// Methods whose first symbol names one that the values of a class have.
const OF_INSTANCES: [&str; 3] = ["instance_method", "method_defined?", "public_instance_method"];

/// Methods whose first symbol names one of the receiver.
const SENDING: [&str; 8] =
    ["__send__", "method", "public_method", "public_send", "respond_to?", "send", "try", "try!"];

/// Those of them that only ask about the method.
const ASKING: [&str; 3] = ["method", "public_method", "respond_to?"];

/// Calls by which a method can run its block for another object.
const HANDING_ON: [&str; 7] =
    ["class_eval", "class_exec", "define_method", "instance_eval", "instance_exec", "module_eval", "module_exec"];

/// The module that gives whoever includes the one around it methods for the class.
pub(crate) const CLASS_METHODS: &str = "ClassMethods";

/// Tokens with a kind of their own that spell no name.
pub(crate) const NOT_NAMES: &[&str] = &[
    "character",
    "comment",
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

/// `# frozen_string_literal: true` is for Ruby, and documents nothing.
fn is_magic(comment: &str) -> bool {
    let words = comment.trim_start_matches(['#', ' ', '-', '*']).split_once(':');
    let word = words.map_or("", |(word, _)| word.trim());
    ["coding", "encoding", "frozen_string_literal", "shareable_constant_value", "typed", "warn_indent"].contains(&word)
}

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    builder.docs.leave_out(builder.source, is_magic);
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
        is_in_branch: false,
        is_made: false,
        callee: None,
        is_for_includers: false,
    };
    // Nothing says what a value is, so whoever has one can mean any member of the name.
    builder.facts.is_untyped = true;
    let mut ruby = Ruby {
        b: builder,
        around,
        texts: VecDeque::new(),
        main,
        is_torn: root.is_error(),
        read: HashSet::new(),
        methods: HashMap::new(),
        copies: HashMap::new(),
        is_loose: false,
        hands_on: false,
        hands_to: Vec::new(),
        passes_all: false,
        given: BTreeMap::new(),
        locals: HashMap::new(),
        objects: HashMap::new(),
        written: Vec::new(),
        filled: Vec::new(),
        ends: Vec::new(),
        breaks: false,
        captured: HashSet::new(),
        core: HashMap::new(),
        calling: HashSet::new(),
        taking: HashSet::new(),
        giving: HashSet::new(),
        includer: None,
        mode: Mode::default(),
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
    ruby.settle();
}

/// Where to find all constants that somebody reads from a module of this name, whatever stands around the module.
pub(crate) fn read_from(module: Name) -> TypePath {
    of_values(path_of(EXPORTS_PATH, module))
}

/// Where to find whatever has a module of this name directly above it. The kind of the base says how.
pub(crate) fn below(module: Name) -> TypePath {
    of_values(path_of(path_of(EXPORTS_PATH, module), Name::new("<")))
}

/// Where to find the calls to which a method with this path hands its block.
pub(crate) fn handed_to(method: TypePath) -> TypePath {
    of_values(path_of(method, Name::new("&")))
}

/// Where to find the definitions of a name that stands behind `::` in them: `class Kit::Box`.
pub(crate) fn headed(name: Name) -> TypePath {
    of_values(path_of(path_of(EXPORTS_PATH, name), Name::new("::")))
}

/// Where to find the objects that get a call whose name code works out: `row.public_send(name)`.
pub(crate) fn sent_to() -> TypePath {
    of_values(path_of(EXPORTS_PATH, Name::new("public_send")))
}

/// Where to find what a class gets by including the module with this path: `base.extend(ClassMethods)`.
pub(crate) fn given_by(module: TypePath) -> TypePath {
    of_values(path_of(module, Name::new("<<")))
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

/// Whether a text is the name of a method.
fn is_word(text: &str) -> bool {
    let plain = text.trim_end_matches(['?', '!', '=']);
    plain.starts_with(|first: char| first == '_' || first.is_alphabetic()) && plain.chars().all(|each| each == '_' || each.is_alphanumeric())
}

/// Whether a symbol or a text at a place in the arguments of a call names a method.
fn names_methods(word: &str, at: usize, is_in_class: bool) -> bool {
    at == 0 && (SENDING.contains(&word) || OF_INSTANCES.contains(&word))
        || is_in_class && (OF_METHODS.contains(&word) || CALLING_BACK.contains(&word))
        || is_in_class && matches!(word, "private_class_method" | "public_class_method")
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
    /// Whether the code runs for the class that includes the module around it: `included do`.
    is_for_includers: bool,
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
    /// The class is opened in a branch, which may never run.
    is_in_branch: bool,
    /// The code is the block of a word that makes a method, so `next` gives what the method gives.
    is_made: bool,
    /// The method whose block the code is.
    callee: Option<TermId>,
}

/// What `private`, `public` and `module_function` say of the methods that follow.
#[derive(Clone, Copy, Default)]
struct Mode {
    /// `private`, and `protected`, which only differs between objects of one class.
    hides: bool,
    is_protected: bool,
    is_function: bool,
}

impl Mode {
    fn of(word: &str) -> Option<Self> {
        match word {
            "private" => Some(Self { hides: true, ..Self::default() }),
            "protected" => Some(Self { hides: true, is_protected: true, ..Self::default() }),
            "public" => Some(Self::default()),
            "module_function" => Some(Self { is_function: true, ..Self::default() }),
            _ => None,
        }
    }

    fn hidden(self) -> crate::engine::facts::flags::Mark {
        if self.is_protected { marks::PROTECTED } else { marks::HIDDEN }
    }
}

/// The text behind `<<~TEXT`.
struct Text<'t> {
    /// Where `<<~TEXT` stands.
    begins: usize,
    body: Node<'t>,
    /// The block or the method that began it and has ended before the text comes.
    within: Option<(ScopeId, Around)>,
}

/// The key that stands for any: `go(**row)`.
pub(crate) const ANY_KEY: &str = "**";

struct Ruby<'b, 's, 't> {
    b: &'b mut Builder<'s>,
    around: Around,
    /// The texts behind `<<~TEXT` that nobody has read yet. They stand on the lines below the expression that they are in,
    /// wherever the tree has room for them.
    texts: VecDeque<Text<'t>>,
    /// The path of what `self` has outside of any class.
    main: TypePath,
    /// Whether the parser lost the root of the file, so that nobody knows which class a method belongs to.
    is_torn: bool,
    /// The names with `::` that the file has read, each once for the module around it.
    read: HashSet<(TypePath, &'s str)>,
    /// The last definition of each method so far, by the path of the name.
    methods: HashMap<TypePath, (DeclId, bool)>,
    /// The uses that give a method a second name, by the path of the method.
    copies: HashMap<TypePath, Vec<UseId>>,
    /// Whether the place stands in a module without a name.
    is_loose: bool,
    /// Whether the method around the place hands its block on to what nobody follows.
    hands_on: bool,
    /// The calls of its own object that get its block.
    hands_to: Vec<UseId>,
    /// Whether it has a `super` without arguments.
    passes_all: bool,
    /// What the writes of each variable give it, by the number of its declaration.
    given: BTreeMap<usize, Vec<TermId>>,
    /// The variable of a method or a block that each read means.
    locals: HashMap<usize, usize>,
    /// The first write of each `@name`, by the path of the name.
    objects: HashMap<TypePath, DeclId>,
    /// Those that a word such as `attr_accessor` lets others write.
    written: Vec<TypePath>,
    /// What the code puts into a list under such a name.
    filled: Vec<(TypePath, TermId)>,
    /// What `return` gives in the method around the place.
    ends: Vec<TermId>,
    /// Whether `break` gives the call around the place another value.
    breaks: bool,
    /// The variables that a pattern such as `/(?<year>\d+)/ =~ text` writes.
    captured: HashSet<&'s str>,
    /// A value of each class of Ruby itself that the file writes.
    core: HashMap<&'static str, TermId>,
    /// The names of calls that can run a method of another name: `new`, `size=`.
    calling: HashSet<NameId>,
    /// The names of calls that can get keys without spelling them.
    taking: HashSet<NameId>,
    /// The modules whose `ClassMethods` go to whoever includes them.
    giving: HashSet<TypePath>,
    /// What `def self.included(base)` calls the class that includes the module.
    includer: Option<&'s str>,
    mode: Mode,
}

impl<'s> Lowering<'s> for Ruby<'_, 's, '_> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        self.read_texts(node.start_byte());
        if let Some(value) = self.value_form(node) {
            return value;
        }
        match node.kind() {
            "identifier" => return self.identifier(node),
            "super" => {
                self.passes_all = true;
                self.calls_above(node);
            }
            "constant" => return self.name_term(node, Place::Bare, Usage::Type),
            "scope_resolution" => return self.path(node),
            "self" => return self.around.asked,
            "call" => return self.call(node),
            "class" | "module" => self.module(node),
            "singleton_class" => self.singleton_class(node),
            "method" | "singleton_method" => self.method(node),
            "lambda" => self.lambda(node),
            "pair" => return self.pair(node),
            "block_argument" => self.children(node),
            "simple_symbol" | "bare_symbol" => self.symbol(node),
            // `%w[size].each { |name| row.public_send(name) }`
            "bare_string" if symbol(node, self.b.source).is_some() => {
                let word = (self.b.spelled(node).1, self.b.span(node));
                self.b.facts.quotes.push(word);
            }
            "alias" => self.alias(node),
            "undef" => {
                for name in parts(node) {
                    self.names_method(name, self.around.is_meta);
                    self.change_module(self.around.class, Some(self.b.text(name).trim_start_matches(':')));
                }
            }
            kind if TRANSPARENT.contains(&kind) => self.children(node),
            _ => return self.variable_form(node),
        }
        Builder::unknown()
    }
}

impl<'s, 't> Ruby<'_, 's, 't> {
    fn collect_texts(&mut self, root: Node<'t>) {
        let (mut cursor, mut begun) = (root.walk(), VecDeque::new());
        loop {
            let node = cursor.node();
            if node.kind() == "heredoc_beginning" {
                begun.push_back(node.start_byte());
            }
            if node.kind() == "heredoc_body" {
                let begins = begun.pop_front().unwrap_or(node.start_byte());
                self.texts.push_back(Text { begins, body: node, within: None });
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
        while self.texts.front().is_some_and(|text| text.body.start_byte() < until) {
            let Some(Text { body, within, .. }) = self.texts.pop_front() else { return };
            let now = (self.b.scope(), self.around);
            let (scope, around) = within.unwrap_or(now);
            self.b.stand_in(scope);
            self.around = around;
            self.children(body);
            self.b.stand_in(now.0);
            self.around = now.1;
        }
    }

    /// Ends a block or a method. A text that it began can stand below its end, and still sees its variables.
    fn end_texts(&mut self, end: usize) {
        self.read_texts(end);
        let within = (self.b.scope(), self.around);
        for text in self.texts.iter_mut().take_while(|text| text.begins < end) {
            text.within.get_or_insert(within);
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
            // `class << self; run; end` asks the object that holds the methods of the class, and not the class.
            Itself::Class if around.is_meta && around.is_body => Builder::unknown(),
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
            let variable = self.variable(node);
            let term = self.name_term(node, Place::Bare, Usage::Read);
            if let (Some(variable), Term::Name(id)) = (variable, self.b.facts.terms[term]) {
                self.locals.insert(id.index(), variable.index());
                // Of several writes the last one before this place is the most likely one.
                if let Some(&[_, .., last]) = self.given.get(&variable.index()).map(Vec::as_slice) {
                    return self.one_of(&[last, term]);
                }
            }
            return term;
        }
        if self.is_given(node) {
            self.name_term(node, Place::Excluded(Exclusion::Description), Usage::Read);
            return self.handed(if text == "_2" { 1 } else { 0 });
        } else if self.captured.contains(text) {
            self.unknown(node);
        } else {
            let name = self.called(node, self.around.asked, Usage::Call(Some(0)));
            self.b.facts.uses[name].manner = Manner::Alone;
            if let Some(mode) = Mode::of(text).filter(|_| self.around.is_body && self.around.itself == Itself::Class) {
                self.mode = mode;
                if mode.is_function {
                    self.add_functions();
                }
            }
            return self.asked_of(name);
        }
        Builder::unknown()
    }

    /// The variable of a method or a block that a word means here.
    fn variable(&self, node: Node) -> Option<DeclId> {
        self.b.meant(self.b.scope(), self.b.known(self.b.text(node))?).0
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
        let call = self.b.add_use(name, Place::Member(of), usage);
        if self.b.text(name).trim_start_matches(':') == "new" {
            self.can_run(self.b.facts.uses[call].name, "initialize");
        }
        // Whoever calls it under another name or by a symbol gives it keys as well.
        if matches!(usage, Usage::Call(None) | Usage::Named) {
            self.takes_any(call);
        }
        call
    }

    /// Notes that a method can get keys from here that nobody spells in a call of its name.
    fn takes_any(&mut self, call: UseId) {
        let name = self.b.facts.uses[call].name;
        if self.taking.insert(name) {
            let any = self.b.name(ANY_KEY);
            self.b.facts.use_names.push((any, name));
        }
    }

    /// `super` runs the method with the name of the one around it that comes next.
    fn calls_above(&mut self, node: Node) {
        self.read_texts(node.start_byte());
        let of = self.b.term(Term::InstanceSuper(self.around.asked));
        self.b.add_use(node, Place::Member(of), Usage::Call(None));
    }

    /// Lets the uses of a name count for the method that they can run.
    fn can_run(&mut self, name: NameId, method: &str) {
        if self.calling.insert(name) {
            let method = self.b.name(method);
            self.b.facts.use_names.push((name, method));
        }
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
        let name = self.called(name, of, Usage::Call(Some(0)));
        self.asked_of(name)
    }

    fn call(&mut self, node: Node) -> TermId {
        let field = |name| node.child_by_field_name(name);
        let (receiver, method, arguments, block) = (field("receiver"), field("method"), field("arguments"), field("block"));
        let name = method.map_or("call", |method| self.b.text(method));
        let mut is_alone = false;
        if let (None, Some(method), Some(arguments), None) = (receiver, method, arguments, block) {
            is_alone = self.is_operand(method, arguments);
            if is_alone && self.b.declaring_scope(self.b.text(method)).is_some() {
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
        let count = count(arguments.map_or(0, |arguments| parts(arguments).count()));
        if name == "new" && receiver.is_some_and(|receiver| matches!(receiver.kind(), "constant" | "scope_resolution")) {
            self.b.set_usage(of, Usage::Construct(count));
        }
        method.filter(|method| method.kind() == "super").into_iter().for_each(|method| self.calls_above(method));
        let called = method.filter(|method| method.kind() != "super").map(|method| self.called(method, of, Usage::Call(count)));
        if let Some(called) = called.filter(|_| is_alone) {
            self.b.facts.uses[called].manner = Manner::Alone;
        }
        let hands_keys = |list: Node| parts(list).any(|each| matches!(each.kind(), "forward_argument" | "hash_splat_argument"));
        if arguments.is_some_and(hands_keys) {
            match called {
                Some(called) => self.takes_any(called),
                None => self.passes_all |= method.is_some_and(|method| method.kind() == "super"),
            }
        }
        let is_block = |each: Node| {
            each.kind() == "block_argument" && first_part(each).is_none_or(|block| block.kind() == "identifier")
        };
        if is_own && arguments.is_some_and(|list| parts(list).any(is_block)) {
            match called {
                Some(called) => self.hands_to.push(called),
                // `super(&block)`
                None => self.hands_on = true,
            }
        }
        self.hands_on |= HANDING_ON.contains(&name);
        self.passes_all |= arguments.is_none() && method.is_some_and(|method| method.kind() == "super");
        self.changed_by(name, receiver, arguments, is_in_class);
        if name == "delegate_missing_to" && is_in_class {
            let hands_on = self.b.term(Term::This { class: self.around.class, instance: true });
            self.b.base(self.around.class, BaseKind::Reads, hands_on, None);
        }
        if let ("require" | "require_relative" | "load" | "autoload", None, Some(arguments)) = (name, receiver, arguments) {
            self.load(name, arguments);
        }
        let callee = called.map(|called| self.b.term(Term::Name(called)));
        let (mut made, mut last) = (None, None);
        let outer_breaks = std::mem::take(&mut self.breaks);
        match (made::by_word(name).filter(|_| is_own && self.around.itself == Itself::Class), arguments) {
            (_, None) => {}
            (Some(makes), Some(arguments)) => made = self.make(arguments, makes),
            (None, Some(arguments)) if is_in_class && ADDING.contains(&name) => {
                self.add_modules(name, arguments, definitions::is_plain(node) && !self.around.is_in_branch);
            }
            (None, Some(arguments)) if self.is_includer(receiver) => self.changes_includer(name, arguments, definitions::is_plain(node)),
            (None, Some(arguments)) => {
                let given = self.arguments(name, arguments, callee.filter(|_| called.is_some()), of, is_in_class);
                if name == "include" && receiver.is_none() && self.around.itself == Itself::Main {
                    parts(arguments).for_each(|module| self.adds_to_all(module));
                }
                self.filled_by(name, receiver, given);
            }
        }
        if let Some(block) = block {
            if self.opens_group(name, receiver) {
                self.group(block);
            } else if name == "class_methods" && is_in_class {
                self.class_methods(block);
            } else if let ("refine", true, Some(of)) = (name, is_in_class, arguments.and_then(first_part)) {
                self.refine(of, block);
            } else if let Some(made) = made {
                let outer_ends = std::mem::take(&mut self.ends);
                let last = self.block(block, Around { is_made: true, ..self.inside_block_of(name, receiver) }, None);
                let ends = std::mem::replace(&mut self.ends, outer_ends);
                let value = self.result(last, ends);
                self.b.facts.decls[made].typing = Typing::Value(value);
            } else {
                let around = self.inside_block_of(name, receiver);
                let is_same = around.itself == self.around.itself;
                let is_as_before = receiver.is_none() && is_same && !KEEPING.contains(&name);
                last = Some(self.block(block, Around { callee, ..around }, called.filter(|_| is_as_before)));
            }
        }
        if std::mem::replace(&mut self.breaks, outer_breaks) {
            return Builder::unknown();
        }
        // The class of whatever runs the method. That can be one below the class around it, as with `self`.
        if name == "class" && receiver.is_some_and(|receiver| receiver.kind() == "self") && self.around.itself == Itself::Instance {
            return self.b.term(Term::This { class: self.around.class, instance: false });
        }
        match callee {
            // Nothing comes back.
            _ if receiver.is_none() && matches!(name, "raise" | "fail" | "exit" | "abort" | "throw") => self.nothing(),
            Some(callee) => {
                let args = last.filter(|last| *last != Builder::unknown()).map(|last| self.b.list(&[last]));
                let call = self.b.term(Term::Call { callee, args: args.unwrap_or_default() });
                match receiver.is_none().then(|| self.test_data(name, arguments)).flatten() {
                    Some(made) => self.one_of(&[call, made, Builder::unknown()]),
                    None => call,
                }
            }
            None => Builder::unknown(),
        }
    }

    /// What a call gets. A key names a parameter, and after some words a symbol names a method or a constant. Gives the last
    /// value.
    fn arguments(&mut self, word: &str, list: Node, callee: Option<TermId>, of: TermId, is_in_class: bool) -> Option<TermId> {
        let mut last = None;
        // `private def size`
        let set = Mode::of(word).filter(|_| is_in_class);
        let mode = self.mode;
        self.mode = set.unwrap_or(mode);
        for (at, each) in parts(list).enumerate() {
            let is_symbol = each.kind() == "simple_symbol" && symbol(each, self.b.source).is_some();
            // `send("size")` names a method as `send(:size)` does.
            let text = || self.whole_text(each).filter(|text| is_word(self.b.text(*text)));
            let named = if is_symbol { Some(each) } else { text().filter(|_| names_methods(word, at, is_in_class)) };
            let (each, is_symbol) = (named.unwrap_or(each), named.is_some());
            match each.kind() {
                _ if at == 0 && SENDING.contains(&word) && !is_symbol => {
                    last = Some(self.node(each));
                    if word != "respond_to?" && of != Builder::unknown() {
                        self.b.base(sent_to(), BaseKind::Reads, of, None);
                    }
                }
                "pair" => {
                    let (key, value) = (each.child_by_field_name("key"), each.child_by_field_name("value"));
                    match (key.and_then(|key| self.keyword(key)), value, callee) {
                        (Some(key), value, Some(callee)) => {
                            self.read_texts(key.start_byte());
                            // `size:` alone is the variable or the method as well.
                            if value.is_none() {
                                self.shorthand(key);
                            }
                            self.b.add_use(key, Place::Key(callee), Usage::Read);
                            value.into_iter().for_each(|value| {
                                self.node(value);
                            });
                        }
                        _ => {
                            self.pair(each);
                        }
                    }
                }
                _ if !is_symbol => last = Some(self.node(each)),
                // That one cannot reach a private method, like a call that is written out.
                _ if at == 0 && word == "public_send" => {
                    let call = self.called(each, of, Usage::Call(Some(0)));
                    self.takes_any(call);
                }
                _ if at == 0 && SENDING.contains(&word) => {
                    self.called(each, of, if ASKING.contains(&word) { Usage::Named } else { Usage::Call(None) });
                }
                _ if at == 0 && OF_INSTANCES.contains(&word) => {
                    let object = match self.b.facts.terms[of] {
                        Term::This { class, .. } => self.b.term(Term::This { class, instance: true }),
                        _ => self.kind_of(of),
                    };
                    self.called(each, object, Usage::Named);
                }
                // Which module has it, and whether those above count, the call says in ways that nobody follows.
                _ if at == 0 && matches!(word, "const_defined?" | "const_get" | "const_source_location" | "remove_const") => {
                    self.name_term(each, Place::Member(Builder::unknown()), Usage::Type);
                }
                _ if !is_in_class => self.symbol(each),
                _ if OF_CONSTANTS.contains(&word) => {
                    self.name_term(each, Place::Bare, Usage::Type);
                }
                _ if OF_METHODS.contains(&word) => {
                    self.names_method(each, self.around.is_meta);
                    set.into_iter().for_each(|mode| self.sets_mode(each, mode, self.around.is_meta));
                }
                _ if CALLING_BACK.contains(&word) => {
                    let own = self.b.term(Term::This { class: self.around.class, instance: true });
                    let likely = self.one_of(&[own, Builder::unknown()]);
                    self.called(each, likely, Usage::Named);
                }
                _ if matches!(word, "private_class_method" | "public_class_method") => {
                    self.names_method(each, true);
                    self.sets_mode(each, Mode { hides: word.starts_with("private"), ..Mode::default() }, true);
                }
                _ => {
                    self.may_make(each);
                    self.symbol(each);
                }
            }
        }
        self.mode = mode;
        if word == "module_function" && is_in_class {
            self.add_functions();
        }
        last
    }

    /// `require "kit"` and `autoload :Kit, "kit"`, of which only a plain text says what is loaded.
    fn load(&mut self, word: &str, arguments: Node) {
        let Some(path) = parts(arguments).last().filter(|path| path.kind() == "string") else { return };
        let mut texts = parts(path);
        let (Some(text), None) = (texts.next().filter(|text| text.kind() == "string_content"), texts.next()) else { return };
        let mut import = Import::new(self.b.text(text).into(), ImportKind::Star, self.b.scope());
        import.way = if word == "require_relative" { Way::Plain } else { Way::Require };
        self.b.import(import);
        self.b.lacks(text, Roles::ANY);
    }

    /// `private :size` and `module_function :size`
    fn sets_mode(&mut self, symbol: Node, mode: Mode, is_of_class: bool) {
        let name = Name::new(self.b.text(symbol).trim_start_matches(':'));
        let container = if is_of_class { of_name(self.around.class) } else { self.around.class };
        let Some((decl, _)) = self.methods.get(&(path_of(container, name) | container & 1)).copied() else {
            return if mode.is_function { self.may_make(symbol) };
        };
        let flags = &mut self.b.facts.decls[decl].flags;
        if mode.is_function {
            *flags |= marks::FUNCTION;
        } else if mode.hides {
            *flags |= mode.hidden();
        } else {
            *flags |= marks::SHOWN;
        }
    }

    /// `module_function`: the module itself has some of its methods as well, which have a mark.
    fn add_functions(&mut self) {
        let class = self.around.class;
        let own = self.b.term(Term::This { class, instance: true });
        self.b.base(class, BaseKind::Singleton, own, None);
    }

    /// `include Kit`, `extend Kit` and `prepend Kit` in the body of a class.
    /// One that stands in a branch may never run.
    fn add_modules(&mut self, name: &str, arguments: Node, is_sure: bool) {
        let each: Vec<_> = parts(arguments).map(|each| (each, self.node(each))).collect();
        let class = self.around.class;
        if name == "extend" && each.iter().any(|(each, _)| self.b.text(*each).trim_start_matches("::") == "ActiveSupport::Concern") {
            self.gives_class_methods();
        }
        let kind = match name {
            // The class itself asks that one first.
            "prepend" if self.around.is_meta => {
                each.into_iter().rev().for_each(|(_, term)| self.adds(of_name(class), BaseKind::Prepends, term, is_sure));
                return;
            }
            "include" if self.around.is_meta => BaseKind::Singleton,
            "include" => BaseKind::Embeds,
            "prepend" => BaseKind::Prepends,
            _ if self.around.is_meta => return,
            _ => BaseKind::Singleton,
        };
        // The first of several comes first, and of several calls the last.
        for (written, term) in each.into_iter().rev() {
            self.base(class, kind, Some(written), term);
            self.doubts(class, term, is_sure);
        }
    }

    /// Says that every object has the methods of a module: `include Kit` outside of every class.
    fn adds_to_all(&mut self, module: Node) {
        let name = if module.kind() == "scope_resolution" { module.child_by_field_name("name") } else { Some(module) };
        let Some(name) = name.filter(|name| name.kind() == "constant") else { return };
        let text = Name::new(self.b.text(name));
        let anybody = self.b.term(Term::Dispatch(Builder::unknown(), Builder::unknown()));
        self.b.base(below(text), BaseKind::Embeds, anybody, None);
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
        self.gives_class_methods();
        let path = of_values(path_of(self.around.class, Name::new(CLASS_METHODS)));
        let home = self.body_scope(block, path, None);
        self.block(block, Around { class: path, home, ..self.around }, None);
    }

    /// The grammar takes `size -1`, `list *2` and `list [0]` for calls. With a variable of the name, they are none.
    fn is_operand(&self, name: Node, arguments: Node) -> bool {
        if name.kind() != "identifier" || self.b.source[arguments.byte_range()].starts_with('(') {
            return false;
        }
        first_part(arguments).is_some_and(|first| match first.kind() {
            "unary" => !self.b.text(first).starts_with(['!', '~']),
            "splat_argument" | "hash_splat_argument" | "block_argument" | "array" => true,
            "integer" | "float" => self.b.text(first).starts_with(['+', '-']),
            _ => false,
        })
    }

    /// What `self` is in the block that a method gets. Most methods run it as the code around it, and some do not.
    fn inside_block_of(&self, name: &str, receiver: Option<Node>) -> Around {
        let around = self.around;
        let is_class_body = around.is_body && around.itself == Itself::Class;
        let is_own = receiver.is_none_or(|receiver| receiver.kind() == "self");
        let itself = match name {
            "class_eval" | "class_exec" | "module_eval" | "define_singleton_method" if is_own => around.itself,
            "class_eval" | "class_exec" | "module_eval" | "instance_eval" | "instance_exec" | "define_singleton_method" => {
                Itself::Unknown
            }
            "define_method" if is_own && around.itself == Itself::Class => Itself::Instance,
            "included" | "prepended" => around.itself,
            _ if is_class_body => Itself::Either,
            _ => around.itself,
        };
        let is_for_includers = around.is_for_includers || is_class_body && matches!(name, "included" | "prepended");
        let is_body = around.is_body && itself == around.itself;
        Around { itself, is_body, is_made: false, callee: None, is_for_includers, ..around }
    }

    /// Reads a block. The method of a `call` can run it for another object than the one around it.
    fn block(&mut self, node: Node, around: Around, call: Option<UseId>) -> TermId {
        let whole = self.b.span(node);
        let scope = self.b.enter(ScopeKind::Block, whole);
        self.b.facts.scopes[scope].unnamed = Unnamed::Block;
        let outer = self.around;
        let mode = std::mem::take(&mut self.mode);
        if (around.itself, around.class) != (outer.itself, outer.class) {
            self.stand_for(around);
        } else {
            self.around = Around { asked: self.kept(call), ..around };
        }
        self.parameters(node.child_by_field_name("parameters"));
        let last = self.field(node, "body");
        self.end_texts(node.end_byte());
        (self.around, self.mode) = (outer, mode);
        self.b.leave();
        last.unwrap_or(Builder::unknown())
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
        let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
        self.b.facts.scopes[scope].unnamed = Unnamed::Lambda;
        let outer = self.around;
        if around.itself == outer.itself {
            self.around = Around { asked: self.kept(None), ..around };
        } else {
            self.stand_for(around);
        }
        self.parameters(node.child_by_field_name("parameters"));
        let body = node.child_by_field_name("body").and_then(|block| block.child_by_field_name("body"));
        body.map(|body| self.node(body));
        self.end_texts(node.end_byte());
        self.around = outer;
        self.b.leave();
    }

    /// `size: 1` in a call or a hash. Without a value it stands for the variable or the method of the name. The key of
    /// `size => 1` is a value. Gives what stands behind the key.
    fn pair(&mut self, node: Node) -> TermId {
        let Some(key) = node.child_by_field_name("key") else { return Builder::unknown() };
        let value = node.child_by_field_name("value");
        if value.is_none() && key.kind() == "hash_key_symbol" {
            let value = self.shorthand(key);
            self.unknown_key(key);
            return value;
        }
        if let Some(key) = self.keyword(key).filter(|_| key.kind() != "simple_symbol") {
            self.unknown_key(key);
        } else {
            self.node(key);
        }
        value.map_or(Builder::unknown(), |value| self.node(value))
    }

    /// The word of a key that can name a parameter: `size: 1`, `"size": 1`, `:size => 1`.
    fn keyword<'n>(&self, key: Node<'n>) -> Option<Node<'n>> {
        match key.kind() {
            "hash_key_symbol" | "simple_symbol" => Some(key),
            "string" if self.b.source[key.end_byte()..].starts_with(':') => self.whole_text(key),
            _ => None,
        }
    }

    /// The token that spells the name in a symbol or a text. Nothing if code works a part of it out.
    fn named<'n>(&self, node: Node<'n>) -> Option<Node<'n>> {
        match node.kind() {
            "simple_symbol" | "bare_symbol" => symbol(node, self.b.source).map(|_| node),
            _ => self.whole_text(node),
        }
    }

    /// What stands between the quotes of a string or a symbol, if code works nothing of it out.
    fn whole_text<'n>(&self, node: Node<'n>) -> Option<Node<'n>> {
        let text = first_part(node).filter(|_| matches!(node.kind(), "string" | "bare_string" | "delimited_symbol"))?;
        (text.kind() == "string_content" && text.next_named_sibling().is_none()).then_some(text)
    }

    /// A text that is the path of a constant, as in `class_name: "Kit::Box"`. Each part can be any constant of the name.
    fn constant_text(&mut self, node: Node) {
        let Some(content) = self.whole_text(node) else { return };
        let text = self.b.text(content);
        let is_name = |part: &str| part.starts_with(char::is_uppercase) && part.chars().all(|each| each.is_alphanumeric() || each == '_');
        let path = text.trim_start_matches("::");
        if !path.split("::").all(is_name) || !WORDS_COUNT && path == text && !text.contains("::") {
            return;
        }
        self.read_texts(content.start_byte());
        let mut start = content.start_byte() + text.len() - path.len();
        for part in path.split("::") {
            let (name, span) = (self.b.name(part), self.b.byte_span(&(start..start + part.len())));
            self.b.push_use(name, span, Place::Member(Builder::unknown()), Usage::Type);
            start += part.len() + 2;
        }
    }

    /// What `size:` alone stands for besides the key.
    fn shorthand(&mut self, key: Node) -> TermId {
        if self.b.declaring_scope(self.b.text(key)).is_some() {
            return self.identifier(key);
        }
        let name = self.called(key, self.around.asked, Usage::Call(Some(0)));
        self.asked_of(name)
    }

    /// The key of a hash, which `**` can pass on to any call.
    fn unknown_key(&mut self, key: Node) {
        self.read_texts(key.start_byte());
        self.b.add_use(key, Place::Key(Builder::unknown()), Usage::Read);
    }

    /// What a symbol names depends on who gets it. `:Box` can be a constant.
    fn symbol(&mut self, node: Node) {
        if let Some(range) = symbol(node, self.b.source) {
            if self.b.source[range].starts_with(char::is_uppercase) {
                self.name_term(node, Place::Member(Builder::unknown()), Usage::Type);
            }
            self.unknown(node);
        } else {
            self.children(node);
        }
    }
}
