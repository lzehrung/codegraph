//! Methods that no `def` writes: a word makes them out of a symbol. The symbol is the declaration.

use super::*;

/// What a word makes.
#[derive(Clone, Copy)]
pub(super) struct Makes {
    /// Which arguments name a method.
    names: Names,
    /// Whether the methods belong to the class itself.
    is_of_class: bool,
    /// Whether there is a method that reads, and one that writes.
    reads: bool,
    writes: bool,
    gives: Gives,
}

/// What else the arguments of the word say.
#[derive(Clone, Copy, Default)]
pub(super) struct More<'t> {
    /// The class of what an association gives.
    class: Option<&'t str>,
    /// The object that runs the method of the same name.
    target: Option<TermId>,
    /// Whether the objects of a class have what the class gets.
    is_shared: bool,
    /// What the name of the method begins with.
    before: &'t str,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Names {
    First,
    Each,
    /// Each but the first one, which says who has the methods.
    Others,
    Last,
}

/// What the methods read.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Gives {
    /// Nobody follows it here.
    Unknown,
    /// `@name`
    Variable,
    /// A value of the class with the name.
    One,
    Many,
    /// A list of values of the class around the word.
    Own,
}

/// `Struct.new(:size)` and `Data.define(:size)`
pub(super) const fn fields(writes: bool) -> Makes {
    Makes { names: Names::Each, is_of_class: false, reads: true, writes, gives: Gives::Unknown }
}

pub(super) fn by_word(word: &str) -> Option<Makes> {
    let made = |names, reads, writes, gives| Some(Makes { names, is_of_class: false, reads, writes, gives });
    let of_class = |writes| Some(Makes { is_of_class: true, ..fields(writes) });
    match word {
        "attr" | "attr_reader" => made(Names::Each, true, false, Gives::Variable),
        "attr_writer" => made(Names::Each, false, true, Gives::Variable),
        "attr_accessor" => made(Names::Each, true, true, Gives::Variable),
        "cattr_reader" | "mattr_reader" => of_class(false),
        "cattr_accessor" | "mattr_accessor" | "thread_mattr_accessor" | "class_attribute" => of_class(true),
        "alias_method" | "define_method" | "let" | "let!" | "subject" | "given" | "given!" | "def_node_matcher" | "def_node_search" => {
            made(Names::First, true, false, Gives::Unknown)
        }
        "define_singleton_method" => Some(Makes { is_of_class: true, ..made(Names::First, true, false, Gives::Unknown)? }),
        "delegate" => made(Names::Each, true, false, Gives::Unknown),
        "def_delegators" | "def_instance_delegators" => made(Names::Others, true, false, Gives::Unknown),
        "def_delegator" | "def_instance_delegator" => made(Names::Last, true, false, Gives::Unknown),
        "def_single_delegators" => Some(Makes { is_of_class: true, ..made(Names::Others, true, false, Gives::Unknown)? }),
        "def_single_delegator" => Some(Makes { is_of_class: true, ..made(Names::Last, true, false, Gives::Unknown)? }),
        "alias_attribute" => made(Names::First, true, true, Gives::Unknown),
        "belongs_to" | "has_one" => made(Names::First, true, true, Gives::One),
        "has_many" | "has_and_belongs_to_many" => made(Names::First, true, true, Gives::Many),
        "scope" => Some(Makes { is_of_class: true, ..made(Names::First, true, false, Gives::Own)? }),
        _ => None,
    }
}

impl Ruby<'_, '_, '_> {
    /// Declares what a word makes out of its arguments, and gives the last of it.
    pub(super) fn make(&mut self, arguments: Node, makes: Makes) -> Option<DeclId> {
        let mut last = None;
        let is_handed = matches!(makes.names, Names::Others | Names::Last);
        let to = if is_handed { first_part(arguments) } else { self.option(arguments, "to") };
        let target = to.map(|to| self.delegated_to(to, makes.is_of_class));
        // `delegate :name, to: :owner, prefix: true` makes `owner_name`.
        let before = match self.option(arguments, "prefix").map(|prefix| self.b.text(prefix)) {
            Some("true") => to.map_or("", |to| self.b.text(to)),
            Some("false") | None => "",
            Some(prefix) => prefix,
        };
        let class = self.option(arguments, "class_name").filter(|_| matches!(makes.gives, Gives::One | Gives::Many));
        let class = class.map(|class| self.b.text(class).trim_matches(['"', '\'']));
        // `class_attribute :size, instance_accessor: false`
        let is_shared = !parts(arguments).any(|each| self.b.text(each).starts_with("instance_"));
        let more = More { class, target, is_shared, before: before.trim_matches([':', '"', '\'', '@']) };
        let count = parts(arguments).filter(|argument| argument.kind() == "simple_symbol").count();
        let is_named = |at: usize| match makes.names {
            Names::First => at == 0,
            Names::Each => true,
            Names::Others => at > 0,
            Names::Last => at + 1 == count.max(2),
        };
        for (at, argument) in parts(arguments).enumerate() {
            match argument.kind() {
                "splat_argument" | "symbol_array" | "string_array" if is_named(at) && makes.names != Names::First => {
                    let list = first_part(argument).filter(|_| argument.kind() == "splat_argument").unwrap_or(argument);
                    match list.kind() {
                        "symbol_array" | "string_array" => {
                            parts(list).for_each(|each| last = self.made(each, makes, more));
                        }
                        _ => {
                            self.node(argument);
                        }
                    }
                }
                "simple_symbol" | "string" if is_named(at) => last = self.made(argument, makes, more),
                // `def_delegator :box, :size, :width`
                "simple_symbol" | "string" if is_handed && at < 2 && !self.b.text(argument).contains('@') => {
                    let token = if argument.kind() == "string" { first_part(argument) } else { Some(argument) };
                    match (token, target) {
                        (Some(token), Some(target)) if at == 1 => _ = self.called(token, target, Usage::Call(None)),
                        (Some(token), _) => self.names_method(token, makes.is_of_class),
                        _ => {}
                    }
                }
                // `alias_method :new, :old`
                "simple_symbol" if at == 1 && makes.names == Names::First => self.names_method(argument, self.around.is_meta),
                // `delegate :size, to: :box`
                "pair" if self.option(arguments, "to").is_some_and(|to| {
                    to.kind() == "simple_symbol" && argument.child_by_field_name("value") == Some(to)
                }) => {
                    let (key, to) = (argument.child_by_field_name("key"), argument.child_by_field_name("value"));
                    key.into_iter().for_each(|key| self.unknown_key(key));
                    // With `prefix: true` the new methods have its name as well, and none of their calls spells it alone.
                    let is_in_names = more.before.trim_start_matches(':') == to.map_or("", |to| self.b.text(to)).trim_start_matches(':');
                    match to {
                        Some(to) if is_in_names => self.unknown(to),
                        Some(to) => self.names_method(to, self.around.is_meta),
                        None => {}
                    }
                }
                _ => {
                    self.node(argument);
                }
            }
        }
        last
    }

    /// The value of a key in the arguments of a call.
    fn option<'n>(&self, arguments: Node<'n>, key: &str) -> Option<Node<'n>> {
        let mut pairs = parts(arguments).filter(|argument| argument.kind() == "pair");
        let pair = pairs.find(|pair| pair.child_by_field_name("key").is_some_and(|name| self.b.text(name) == key))?;
        pair.child_by_field_name("value")
    }

    /// The object to which `delegate :size, to: :box` hands the calls, as a value. Its name is read in its turn.
    fn delegated_to(&mut self, to: Node, is_of_class: bool) -> TermId {
        let text = self.b.text(to).trim_matches([':', '"', '\'']);
        let of = self.b.term(Term::This { class: self.around.class, instance: !is_of_class });
        let is_word = |text: &str| text.starts_with(|first: char| first.is_alphabetic() || first == '_') && !text.contains(['.', ':']);
        match text.trim_start_matches("self.") {
            "class" => self.b.term(Term::This { class: self.around.class, instance: false }),
            variable if variable.starts_with('@') => self.held(variable, of),
            method if is_word(method) => {
                let name = self.b.name_as(method, method);
                let named = self.b.term(Term::BuiltIn(name));
                let (callee, args) = (self.b.term(Term::Element { of: named, part: Part::Key }), self.b.list(&[of]));
                self.b.term(Term::Call { callee, args })
            }
            _ => Builder::unknown(),
        }
    }

    pub(super) fn made(&mut self, node: Node, makes: Makes, more: More) -> Option<DeclId> {
        // The text of a string is a token of its own.
        let token = if node.kind().ends_with("string") { first_part(node) } else { Some(node) };
        let Some(token) = token.filter(|token| matches!(token.kind(), "simple_symbol" | "bare_symbol" | "string_content")) else {
            self.children(node);
            return None;
        };
        if token.kind() != "string_content" && symbol(token, self.b.source).is_none() {
            self.children(node);
            return None;
        }
        self.read_texts(token.start_byte());
        let mut name = self.b.spelled(token).1;
        let plain = self.b.facts.text(name).to_owned();
        if !more.before.is_empty() {
            name = self.b.name_as(&format!("{}_{plain}", more.before), &plain);
        }
        let is_of_both = makes.is_of_class && makes.gives == Gives::Unknown && more.target.is_none();
        if is_of_both {
            self.may_make(token);
        }
        let reader = self.b.facts.name(name);
        let method = if makes.reads { reader } else { Name::new(&format!("{}=", self.b.facts.text(name))) };
        let decl = self.define_as(token, name, method, makes.is_of_class, true);
        if let Some(target) = more.target {
            self.called(token, target, Usage::Call(None));
        }
        let text = self.b.facts.text(name).to_owned();
        let value = match makes.gives {
            Gives::Unknown => Builder::unknown(),
            Gives::Variable => {
                let variable = format!("@{text}");
                let of = self.b.term(Term::This { class: self.around.class, instance: !self.around.is_meta });
                if makes.writes {
                    self.written.push(path_of(self.b.facts.decls[decl].container, Name::new(&variable)));
                }
                self.held(&variable, of)
            }
            Gives::One | Gives::Many => {
                let value = self.associated(&text, more.class, makes.gives == Gives::Many);
                self.one_of(&[value, Builder::unknown()])
            }
            Gives::Own => self.own_list(),
        };
        self.b.facts.decls[decl].typing = Typing::Value(value);
        let flags = &mut self.b.facts.decls[decl].flags;
        *flags |= marks::MADE;
        if is_of_both && more.is_shared {
            *flags |= marks::BOTH;
        }
        if makes.writes {
            *flags |= marks::WRITES;
        }
        if !makes.reads {
            *flags |= marks::ONLY_WRITES;
        }
        Some(decl)
    }

    /// A symbol that stands for a method of the class around it.
    pub(super) fn names_method(&mut self, node: Node, is_of_class: bool) {
        let of = self.b.term(Term::This { class: self.around.class, instance: !is_of_class });
        self.called(node, of, Usage::Call(None));
    }

    /// Declares a method of the class around the place.
    pub(super) fn define(&mut self, token: Node, name: NameId, is_of_class: bool, is_plain: bool) -> DeclId {
        self.define_as(token, name, self.b.facts.name(name), is_of_class, is_plain)
    }

    /// The same for a symbol that makes a method of another name. A plain definition takes the place of one before it.
    fn define_as(&mut self, token: Node, name: NameId, method: Name, is_of_class: bool, is_plain: bool) -> DeclId {
        // `private` says nothing of `def self.size`.
        let mode = if is_of_class { Mode::default() } else { self.mode };
        let is_of_class = is_of_class || self.around.is_meta;
        let class = self.around.class;
        let (container, level) = match is_of_class {
            // The class that includes the module gets it, as it gets those of `ClassMethods`.
            true if self.around.is_for_includers => (self.gives_class_methods(), Flags::default()),
            true => (of_name(class), Flags::STATIC),
            false => (class, Flags::default()),
        };
        let flags = Flags::MEMBER | Flags::METHOD | level;
        let decl = self.b.declare_at(token, name, DeclKind::Function, flags, self.around.home, container);
        if self.b.facts.name(name) == Name::new(&format!("{}=", self.b.facts.text(name))) {
            self.b.facts.decls[decl].flags |= marks::SETS;
        }
        if mode.hides {
            self.b.facts.decls[decl].flags |= mode.hidden();
        }
        if mode.is_function {
            self.b.facts.decls[decl].flags |= marks::FUNCTION;
        }
        let path = path_of(container, method) | container & 1;
        if let Some(before) = self.methods.insert(path, decl).filter(|_| is_plain) {
            self.b.facts.decls[before].flags |= marks::REPLACED;
        }
        decl
    }
}
