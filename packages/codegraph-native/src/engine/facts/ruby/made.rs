//! Methods that no `def` writes: a word makes them out of a symbol. The symbol is the declaration.

use super::*;

/// What a word makes.
#[derive(Clone, Copy)]
pub(super) struct Makes {
    /// Whether each argument names a method, or only the first one.
    each: bool,
    /// Whether the methods belong to the class itself.
    is_of_class: bool,
    /// Whether there is a method that reads, and one that writes.
    reads: bool,
    writes: bool,
    /// Whether they read and write `@name`.
    is_variable: bool,
}

/// `Struct.new(:size)` and `Data.define(:size)`
pub(super) const fn fields(writes: bool) -> Makes {
    Makes { each: true, is_of_class: false, reads: true, writes, is_variable: false }
}

pub(super) fn by_word(word: &str) -> Option<Makes> {
    let is_variable = word.starts_with("attr");
    let made = |each, is_of_class, reads, writes| Some(Makes { each, is_of_class, reads, writes, is_variable });
    match word {
        "attr" | "attr_reader" => made(true, false, true, false),
        "attr_writer" => made(true, false, false, true),
        "attr_accessor" => made(true, false, true, true),
        "cattr_reader" | "mattr_reader" => made(true, true, true, false),
        "cattr_accessor" | "mattr_accessor" | "thread_mattr_accessor" | "class_attribute" => made(true, true, true, true),
        "alias_method" | "define_method" | "let" | "let!" | "subject" => made(false, false, true, false),
        _ => None,
    }
}

impl Ruby<'_, '_, '_> {
    /// Declares what a word makes out of its arguments, and gives the last of it.
    pub(super) fn make(&mut self, arguments: Node, makes: Makes) -> Option<DeclId> {
        let mut last = None;
        for (at, argument) in parts(arguments).enumerate() {
            match argument.kind() {
                "splat_argument" | "symbol_array" | "string_array" if makes.each => {
                    let list = first_part(argument).filter(|_| argument.kind() == "splat_argument").unwrap_or(argument);
                    match list.kind() {
                        "symbol_array" | "string_array" => {
                            parts(list).for_each(|each| last = self.made(each, makes));
                        }
                        _ => {
                            self.node(argument);
                        }
                    }
                }
                "simple_symbol" | "string" if makes.each || at == 0 => last = self.made(argument, makes),
                // `alias_method :new, :old`
                "simple_symbol" if at == 1 && !makes.each => self.names_method(argument, self.around.is_meta),
                _ => {
                    self.node(argument);
                }
            }
        }
        last
    }

    pub(super) fn made(&mut self, node: Node, makes: Makes) -> Option<DeclId> {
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
        let name = self.b.spelled(token).1;
        let reader = self.b.facts.name(name);
        let method = if makes.reads { reader } else { Name::new(&format!("{}=", self.b.facts.text(name))) };
        let decl = self.define_as(token, name, method, makes.is_of_class, true);
        if makes.is_variable {
            let variable = format!("@{}", self.b.facts.text(name));
            let of = self.b.term(Term::This { class: self.around.class, instance: !self.around.is_meta });
            let value = self.held(&variable, of);
            self.b.facts.decls[decl].typing = Typing::Value(value);
            if makes.writes {
                self.written.push(path_of(self.b.facts.decls[decl].container, Name::new(&variable)));
            }
        }
        let flags = &mut self.b.facts.decls[decl].flags;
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
        let is_of_class = is_of_class || self.around.is_meta;
        let class = self.around.class;
        let (container, level) = if is_of_class { (of_name(class), Flags::STATIC) } else { (class, Flags::default()) };
        let flags = Flags::MEMBER | Flags::METHOD | Flags::OPEN_USES | level;
        let decl = self.b.declare_at(token, name, DeclKind::Function, flags, self.around.home, container);
        let path = path_of(container, method) | container & 1;
        if let Some(before) = self.methods.insert(path, decl).filter(|_| is_plain) {
            self.b.facts.decls[before].flags |= marks::REPLACED;
        }
        decl
    }
}
