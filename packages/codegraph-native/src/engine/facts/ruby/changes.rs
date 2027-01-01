//! What others change in a class or an object that already is one. What it has is only likely then, because the order in which
//! that happens is no part of the text.

use super::*;

/// Methods that change what the class or the object before the dot has.
const CHANGING: [&str; 18] = [
    "alias_method",
    "class_eval",
    "class_exec",
    "const_set",
    "define_method",
    "define_singleton_method",
    "extend",
    "include",
    "instance_eval",
    "instance_exec",
    "instance_variable_set",
    "local_variable_set",
    "module_eval",
    "module_exec",
    "prepend",
    "remove_const",
    "remove_method",
    "undef_method",
];

/// How many of the modules around a constant are asked for it when others change what it stands for.
const MAX_AROUND: usize = 8;

impl<'s> Ruby<'_, 's, '_> {
    /// Takes note of a call that changes what a class or an object has, unless the body of the class around it says so.
    pub(super) fn changed_by(&mut self, word: &str, receiver: Option<Node>, arguments: Option<Node>, is_in_class: bool) {
        let mut given = arguments.into_iter().flat_map(parts);
        let mut first = given.next();
        let mut word = word;
        let is_sent = SENDING.contains(&word);
        if is_sent {
            word = first.map_or("", |first| self.b.text(first).trim_matches([':', '"', '\'']));
            first = given.next();
        }
        if !CHANGING.contains(&word) {
            return;
        }
        // The only name that changes, if the text says which one.
        let name = first.filter(|first| matches!(first.kind(), "simple_symbol" | "string"));
        let name = name.map(|name| self.b.text(name).trim_matches([':', '"', '\''])).filter(|name| !name.contains("#{"));
        let is_by_name = matches!(word, "alias_method" | "define_method" | "define_singleton_method" | "remove_method" | "undef_method");
        let is_own = receiver.is_none_or(|receiver| receiver.kind() == "self");
        let is_class = self.around.itself == Itself::Class;
        let is_known = match word {
            // Other rules read these in the body of a class.
            "alias_method" | "define_method" | "define_singleton_method" if is_in_class && !is_sent => name.is_some(),
            "class_eval" | "class_exec" | "module_eval" | "module_exec" | "extend" if is_in_class && !is_sent => true,
            "remove_const" => {
                if let Some(name) = name {
                    self.b.base(headed(Name::new(name)), BaseKind::Reads, Builder::unknown(), None);
                }
                true
            }
            // Of an object, `include(row)` is no word of Ruby, and `instance_eval(&block)` most often only reads. A block in the
            // body of a class can add a module to it.
            "include" | "prepend" if self.around.itself == Itself::Either && !self.around.is_group => false,
            "include" | "prepend" => is_own && (!is_class || is_in_class && !is_sent),
            "instance_eval" | "instance_exec" => is_own,
            _ => false,
        };
        if is_known {
            return;
        }
        match (word, name) {
            ("local_variable_set", Some(name)) => {
                let variable = self.b.known(name).and_then(|name| self.b.meant(self.b.scope(), name).0);
                self.give(variable, Builder::unknown());
            }
            // Whoever has such a variable or constant can be the one.
            ("const_set" | "instance_variable_set", Some(name)) => self.b.base(read_from(Name::new(name)), BaseKind::Reads, Builder::unknown(), None),
            _ => match receiver {
                Some(of) => self.change(of, name.filter(|_| is_by_name)),
                None => self.change_module(self.around.class, name.filter(|_| is_by_name)),
            },
        }
    }

    /// Says that what this has is only likely from now on: `Row.prepend(Kit)`, `def row.size`. If only one method changes, it
    /// is the one of the name.
    pub(super) fn change(&mut self, of: Node, name: Option<&'s str>) {
        match of.kind() {
            "constant" | "scope_resolution" => {
                let around = self.b.facts.scopes_from(self.around.nesting).filter(|(_, scope)| scope.opening.is_some());
                let around: Vec<_> = around.map(|(_, scope)| scope.container).take(MAX_AROUND).chain([ROOT_PATH]).collect();
                for path in around.into_iter().filter_map(|around| self.path_in(around, of)).collect::<Vec<_>>() {
                    self.change_module(path, name);
                }
            }
            "instance_variable" => {
                let variable = self.object(false).map(|(class, _)| path_of(class, Name::new(self.b.text(of))));
                self.give(variable.and_then(|path| self.objects.get(&path).copied()), Builder::unknown());
            }
            "identifier" if self.b.declaring_scope(self.b.text(of)).is_some() => {
                let variable = self.variable(of);
                self.give(variable, Builder::unknown());
            }
            "self" => self.change_module(self.around.class, name),
            "identifier" if self.b.text(of) == "singleton_class" => self.change_module(self.around.class, name),
            // `self.class.prepend(Kit)`, `Row.singleton_class.define_method(:size)`
            "call" if of.child_by_field_name("method").is_some_and(|name| matches!(self.b.text(name), "class" | "singleton_class")) => {
                of.child_by_field_name("receiver").into_iter().for_each(|of| self.change(of, name));
            }
            _ => {}
        }
    }

    pub(super) fn change_module(&mut self, path: TypePath, name: Option<&'s str>) {
        if path == ROOT_PATH || !self.read.insert((path, name.unwrap_or_default())) {
            return;
        }
        let what = match name {
            Some(name) => {
                let name = self.b.name_as(name, name);
                self.b.term(Term::BuiltIn(name))
            }
            None => Builder::unknown(),
        };
        self.b.base(path, BaseKind::Reads, what, None);
    }

    /// `refine Row do`: where a file uses the module, other methods come first.
    pub(super) fn refine(&mut self, of: Node, block: Node) {
        for part in block.child_by_field_name("body").into_iter().flat_map(parts) {
            let name = part.child_by_field_name("name").filter(|_| part.kind() == "method").map(|name| self.b.text(name));
            self.change(of, name);
        }
        self.block(block, Around { itself: Itself::Unknown, ..self.around }, None);
    }

    /// Says that a word which nobody here follows can make a method with the name of a symbol, as `class_attribute :size` does.
    pub(super) fn may_make(&mut self, symbol: Node) {
        let (class, text) = (self.around.class, self.b.text(symbol));
        if class == ROOT_PATH || !self.read.insert((class, text)) {
            return;
        }
        let text = text.trim_start_matches(':');
        let name = self.b.name_as(text, text);
        let named = self.b.term(Term::BuiltIn(name));
        let made = self.b.term(Term::Cast(named));
        self.b.base(class, BaseKind::Reads, made, None);
    }

    /// Says that whoever includes the module around the place gets the methods of its `ClassMethods`. Gives the path of that one.
    pub(super) fn gives_class_methods(&mut self) -> TypePath {
        let module = self.around.class;
        let path = of_values(path_of(module, Name::new(CLASS_METHODS)));
        if self.giving.insert(module) {
            let methods = self.b.term(Term::This { class: path, instance: true });
            self.b.base(given_by(module), BaseKind::Embeds, methods, None);
        }
        path
    }

    /// Whether this is the class that includes the module, in `def self.included(base)`.
    pub(super) fn is_includer(&self, receiver: Option<Node>) -> bool {
        let name = receiver.filter(|receiver| receiver.kind() == "identifier").map(|receiver| self.b.text(receiver));
        name.is_some() && name == self.includer
    }

    /// `base.extend(ClassMethods)` there. What else it does to the class, nobody follows.
    pub(super) fn changes_includer(&mut self, word: &str, arguments: Node, is_sure: bool) {
        let mut each: Vec<_> = parts(arguments).map(|each| (self.b.text(each).trim_start_matches(':'), self.node(each))).collect();
        let is_sent = SENDING.contains(&word) && !each.is_empty();
        let word = if is_sent { each.remove(0).0 } else { word };
        let module = self.around.class;
        match word {
            "extend" => each.into_iter().rev().for_each(|(_, term)| self.adds(given_by(module), BaseKind::Embeds, term, is_sure)),
            // It comes before the module, which hides nothing but what the module has as well.
            "include" => each.into_iter().rev().for_each(|(_, term)| self.adds(module, BaseKind::Embeds, term, false)),
            _ if CHANGING.contains(&word) => self.b.base(given_by(module), BaseKind::Reads, Builder::unknown(), None),
            _ => {}
        }
    }

    /// A module that something takes in, without the way back from the module.
    pub(super) fn adds(&mut self, to: TypePath, kind: BaseKind, term: TermId, is_sure: bool) {
        self.b.base(to, kind, term, None);
        self.doubts(to, term, is_sure);
    }

    /// Says of a module that something takes in that this can also never happen.
    pub(super) fn doubts(&mut self, to: TypePath, term: TermId, is_sure: bool) {
        if !is_sure && matches!(self.b.facts.terms[term], Term::Name(_)) {
            self.b.base(to, BaseKind::Reads, term, None);
        }
    }
}
