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
    /// The first, after a method that the class has: `alias_method :new, :old`.
    New,
    /// Each but the first one, which says who has the methods.
    Others,
    Last,
}

/// What the methods read.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Gives {
    /// Nobody follows it here.
    Unknown,
    /// What the class has, and its objects as well.
    Shared,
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
    let of_class = |writes| Some(Makes { is_of_class: true, gives: Gives::Shared, ..fields(writes) });
    match word {
        "attr" | "attr_reader" => made(Names::Each, true, false, Gives::Variable),
        "attr_writer" => made(Names::Each, false, true, Gives::Variable),
        "attr_accessor" => made(Names::Each, true, true, Gives::Variable),
        "cattr_reader" | "mattr_reader" => of_class(false),
        "cattr_accessor" | "mattr_accessor" | "thread_mattr_accessor" | "class_attribute" => of_class(true),
        "alias_method" => made(Names::New, true, false, Gives::Unknown),
        "define_method" | "let" | "let!" | "subject" | "given" | "given!" | "def_node_matcher" | "def_node_search" => {
            made(Names::First, true, false, Gives::Unknown)
        }
        "define_singleton_method" => Some(Makes { is_of_class: true, ..made(Names::First, true, false, Gives::Unknown)? }),
        "delegate" | "instance_delegate" => made(Names::Each, true, false, Gives::Unknown),
        "def_delegators" | "def_instance_delegators" => made(Names::Others, true, false, Gives::Unknown),
        "def_delegator" | "def_instance_delegator" => made(Names::Last, true, false, Gives::Unknown),
        "single_delegate" => Some(Makes { is_of_class: true, ..made(Names::Each, true, false, Gives::Unknown)? }),
        "def_single_delegators" => Some(Makes { is_of_class: true, ..made(Names::Others, true, false, Gives::Unknown)? }),
        "def_single_delegator" => Some(Makes { is_of_class: true, ..made(Names::Last, true, false, Gives::Unknown)? }),
        "alias_attribute" => made(Names::New, true, true, Gives::Unknown),
        "belongs_to" | "has_one" => made(Names::First, true, true, Gives::One),
        "has_many" | "has_and_belongs_to_many" => made(Names::First, true, true, Gives::Many),
        "scope" => Some(Makes { is_of_class: true, ..made(Names::First, true, false, Gives::Own)? }),
        _ => None,
    }
}

/// Whether an argument stands for a name: `:size`, `"size"` and `:"size"` are the same to every word.
pub(super) fn is_name(argument: &Node) -> bool {
    matches!(argument.kind(), "simple_symbol" | "string" | "delimited_symbol")
}

impl Ruby<'_, '_, '_> {
    /// Declares what a word makes out of its arguments, and gives the last of it.
    pub(super) fn make(&mut self, arguments: Node, makes: Makes) -> Option<DeclId> {
        let (mut last, mut call) = (None, None);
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
        let is_option = |argument: &Node| matches!(argument.kind(), "pair" | "hash_splat_argument" | "block_argument");
        let count = parts(arguments).filter(|argument| !is_option(argument)).count();
        let is_first = matches!(makes.names, Names::First | Names::New);
        let is_named = |at: usize| match makes.names {
            Names::First | Names::New => at == 0,
            Names::Each => true,
            Names::Others => at > 0,
            Names::Last => at + 1 == count.max(2),
        };
        for (at, argument) in parts(arguments).enumerate() {
            match argument.kind() {
                "splat_argument" | "symbol_array" | "string_array" if is_named(at) && !is_first => {
                    let list = first_part(argument).filter(|_| argument.kind() == "splat_argument").unwrap_or(argument);
                    if list.kind().ends_with("array") {
                        parts(list).for_each(|each| last = self.made(each, makes, more));
                    } else {
                        self.works_out(argument);
                    }
                }
                _ if is_name(&argument) && is_named(at) => last = self.made(argument, makes, more),
                // `def_delegator :box, :size, :width`
                _ if is_handed && at < 2 && !self.b.text(argument).contains('@') && self.named(argument).is_some() => {
                    match (self.named(argument), target) {
                        (Some(token), Some(target)) if at == 1 => call = Some(self.forwards(token, target)),
                        (Some(token), _) => self.names_method(token, makes.is_of_class),
                        _ => {}
                    }
                }
                _ if at == 1 && makes.names == Names::New && self.named(argument).is_some() => {
                    let old = self.named(argument);
                    old.into_iter().for_each(|old| self.copies_method(old));
                }
                "pair" if makes.names == Names::Each => last = self.delegates(argument, makes, more).or(last),
                _ if is_named(at) && !is_option(&argument) => self.works_out(argument),
                _ => {
                    self.node(argument);
                }
            }
        }
        if let Some(call) = call {
            self.b.facts.scopes[call].decl = last;
        }
        last
    }

    /// The call in a method that hands it on to `target`. It stands in a scope of its own, which belongs to that method.
    fn forwards(&mut self, token: Node, target: TermId) -> ScopeId {
        self.read_texts(token.start_byte());
        let scope = self.b.enter(ScopeKind::Function, self.b.span(token));
        self.called(token, target, Usage::Call(None));
        self.b.leave();
        scope
    }

    /// `attr_reader(*NAMES)`: the class can have a method of any name.
    fn works_out(&mut self, name: Node) {
        self.node(name);
        self.change_module(self.around.class, None);
    }

    /// `to: :box` behind the names, or the names with the object in one: `[:size, :width] => :box`.
    fn delegates(&mut self, pair: Node, makes: Makes, more: More) -> Option<DeclId> {
        let (Some(key), Some(value)) = (pair.child_by_field_name("key"), pair.child_by_field_name("value")) else {
            self.node(pair);
            return None;
        };
        let word = self.b.text(key).trim_matches([':', '"', '\'']);
        let (is_to, mut last) = (word == "to", None);
        if !is_to && (key.kind() == "hash_key_symbol" || matches!(word, "allow_nil" | "prefix" | "private")) {
            self.node(pair);
            return None;
        }
        if is_to {
            self.unknown_key(key);
        } else {
            let more = More { target: Some(self.delegated_to(value, makes.is_of_class)), ..More::default() };
            let names = if key.kind().ends_with("array") { parts(key).collect() } else { vec![key] };
            names.into_iter().for_each(|name| last = self.made(name, makes, more));
        }
        let Some(to) = self.named(value).filter(|to| !self.b.text(*to).contains('@')) else {
            self.node(value);
            return last;
        };
        // With `prefix: true` the new methods have its name as well, and none of their calls spells it alone.
        if is_to && more.before == self.b.text(to).trim_start_matches(':') {
            self.unknown(to);
        } else {
            self.names_method(to, if is_to { self.around.is_meta } else { makes.is_of_class });
        }
        last
    }

    /// The value of a key in the arguments of a call.
    fn option<'n>(&self, arguments: Node<'n>, key: &str) -> Option<Node<'n>> {
        let mut pairs = parts(arguments).filter(|argument| argument.kind() == "pair");
        let pair = pairs.find(|pair| pair.child_by_field_name("key").is_some_and(|name| self.b.text(name).trim_matches([':', '"', '\'']) == key))?;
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
        let Some(token) = self.named(node) else {
            match node.kind() {
                // `:<<`
                "simple_symbol" | "bare_symbol" => self.children(node),
                _ => self.works_out(node),
            }
            return None;
        };
        self.read_texts(token.start_byte());
        let mut name = self.b.spelled(token).1;
        let plain = self.b.facts.text(name).to_owned();
        if !more.before.is_empty() {
            name = self.b.name(&format!("{}_{plain}", more.before));
        }
        let is_of_both = makes.gives == Gives::Shared;
        if is_of_both {
            self.may_make(token);
        }
        let reader = self.b.facts.name(name);
        let method = if makes.reads { reader } else { Name::new(&format!("{}=", self.b.facts.text(name))) };
        let decl = self.define_as(token, name, method, makes.is_of_class, true);
        if let Some(target) = more.target {
            let call = self.forwards(token, target);
            self.b.facts.scopes[call].decl = Some(decl);
        }
        let text = self.b.facts.text(name).to_owned();
        let value = match makes.gives {
            Gives::Unknown | Gives::Shared => Builder::unknown(),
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
        self.called(node, of, Usage::Named);
    }

    /// The same for the method that gets a second name. That is the one from before, whatever replaces it later.
    pub(super) fn copies_method(&mut self, node: Node) {
        self.names_method(node, self.around.is_meta);
        let class = self.around.class;
        let container = if self.around.is_meta { of_name(class) } else { class };
        let (method, copy) = (Name::new(self.b.text(node).trim_start_matches(':')), UseId::new(self.b.facts.uses.len() - 1));
        self.copies.entry(path_of(container, method) | container & 1).or_default().push(copy);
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
        // Whoever includes `Module.new { def size = 1 }` has it, and no name leads there.
        if self.is_loose {
            self.b.facts.decls[decl].flags |= Flags::LOOSE;
        }
        let before = self.methods.insert(path, (decl, is_plain));
        if let Some((before, _)) = before.filter(|_| is_plain) {
            self.b.facts.decls[before].flags |= marks::REPLACED;
        }
        for copy in self.copies.remove(&path).into_iter().flatten() {
            let Place::Member(of) = self.b.facts.uses[copy].place else { continue };
            let of = match before {
                Some((before, true)) => self.b.term(Term::Item { of, index: before.index() as u32, count: 0 }),
                // It comes from above, from another file or from a branch.
                _ => Builder::unknown(),
            };
            self.b.facts.uses[copy].place = Place::Member(of);
        }
        decl
    }
}
