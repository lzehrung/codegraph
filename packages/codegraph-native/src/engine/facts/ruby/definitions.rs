//! Classes, modules, methods and constants of Ruby.
//!
//! The text alone names each module: the modules written around it, then its own path. All that opens one of a name is a part
//! of it, in whichever file.

use super::*;

/// Whether a call makes a class in place: `Struct.new(:size)`, `Class.new(Base) { }`.
pub(super) fn makes_class(source: &str, call: Node) -> bool {
    let text = |field| call.child_by_field_name(field).map(|node| &source[node.byte_range()]);
    let made = text("receiver").map(|receiver| receiver.trim_start_matches("::"));
    matches!((made, text("method")), (Some("Struct" | "Class" | "Module"), Some("new")) | (Some("Data"), Some("define")))
}

/// Whether a definition always runs, and not only in one branch.
pub(super) fn is_plain(definition: Node) -> bool {
    let around = definition.parent().map_or("", |parent| parent.kind());
    matches!(around, "body_statement" | "block_body" | "program" | "argument_list" | "method" | "singleton_method")
}

/// Where the name of a module or a constant is declared.
struct Spot<'t> {
    name: Node<'t>,
    scope: ScopeId,
    container: TypePath,
    flags: Flags,
}

impl Ruby<'_, '_, '_> {
    /// The place of a written constant. What stands before `::` is a use of its own.
    fn spot<'n>(&mut self, node: Node<'n>) -> Option<Spot<'n>> {
        let scope = self.around.nesting;
        let own = self.b.facts.scopes[scope].container;
        let (name, container) = if node.kind() == "scope_resolution" {
            let name = node.child_by_field_name("name").filter(|name| name.kind() == "constant")?;
            let before = node.child_by_field_name("scope");
            let container = before.map_or(Some(ROOT_PATH), |before| self.path_in(own, before));
            let written = before.map(|before| self.node(before));
            if let (Some(container), Some(written)) = (container, written) {
                // The text alone does not say which module that is.
                let here = self.b.term(Term::Space(container));
                let both = self.b.term(Term::Dispatch(written, here));
                self.b.base(headed(Name::new(self.b.text(name))), BaseKind::Reads, both, None);
            }
            (name, container.unwrap_or_else(|| self.b.unnamed_path()))
        } else {
            (node, own)
        };
        let is_top = container == ROOT_PATH;
        let scope = if is_top { Builder::module_scope() } else { scope };
        let flags = if is_top { Flags::EXPORTED } else { Flags::MEMBER };
        Some(Spot { name, scope, container, flags })
    }

    /// The path of a written module. Nothing for one that code works out.
    pub(super) fn path_in(&self, around: TypePath, node: Node) -> Option<TypePath> {
        let (container, name) = match node.kind() {
            "constant" => (around, node),
            "scope_resolution" => {
                let before = node.child_by_field_name("scope");
                let container = before.map_or(Some(ROOT_PATH), |before| self.path_in(around, before))?;
                (container, node.child_by_field_name("name").filter(|name| name.kind() == "constant")?)
            }
            _ => return None,
        };
        Some(of_values(path_of(container, Name::new(self.b.text(name)))))
    }

    pub(super) fn declare_module(&mut self, name: Node) -> Option<DeclId> {
        let Spot { name, scope, container, flags } = self.spot(name)?;
        self.read_texts(name.start_byte());
        let decl = self.b.declare_in(name, DeclKind::Class, flags | Flags::PART, scope, container);
        self.b.facts.decls[decl].meaning = Meaning::TYPE;
        Some(decl)
    }

    /// A constant that holds a value.
    pub(super) fn constant(&mut self, node: Node) -> Option<DeclId> {
        let Spot { name, scope, container, flags } = self.spot(node)?;
        self.read_texts(name.start_byte());
        // With several of a name, nobody asks which one ran last.
        let decl = self.b.declare_in(name, DeclKind::Variable, flags | Flags::VARIANT, scope, container);
        self.b.facts.decls[decl].meaning = Meaning::TYPE;
        Some(decl)
    }

    pub(super) fn module(&mut self, node: Node) {
        let Some(decl) = node.child_by_field_name("name").and_then(|name| self.declare_module(name)) else { return };
        if node.kind() == "module" {
            self.b.facts.decls[decl].flags |= marks::MIXIN;
        }
        // Whoever includes the module gets the methods of its `ClassMethods`.
        let is_nested = |each: Node| {
            let name = each.child_by_field_name("name").map(|name| self.b.text(name));
            matches!(each.kind(), "class" | "module") && name != Some(CLASS_METHODS)
        };
        let body = node.child_by_field_name("body").filter(|_| node.child_by_field_name("superclass").is_none());
        if body.is_some_and(|body| parts(body).next().is_some() && parts(body).all(is_nested)) {
            self.b.facts.decls[decl].flags |= marks::NESTS;
        }
        let path = self.b.facts.decls[decl].path;
        if let Some(base) = node.child_by_field_name("superclass").and_then(first_part) {
            let term = self.node(base);
            // What such a class does not have itself it asks of the object that it stands for.
            let stands_for = matches!(self.b.text(base).trim_start_matches("::"), "Delegator" | "SimpleDelegator");
            self.base(path, BaseKind::Extends, Some(base), if stands_for { Builder::unknown() } else { term });
            if self.b.text(base).trim_start_matches("::") == "BasicObject" {
                let bare = self.b.term(Term::Inline(path));
                self.b.base(path, BaseKind::Reads, bare, None);
            }
        }
        let scope = self.body_scope(node, path, Some(decl));
        self.b.facts.scopes[scope].opening = {
            let whole = self.b.term(Term::This { class: path, instance: false });
            Some(Opening::MembersOf(whole))
        };
        let around = Around {
            class: path,
            home: scope,
            nesting: scope,
            itself: Itself::Class,
            is_body: true,
            is_meta: false,
            is_group: false,
            is_in_branch: self.around.is_in_branch || !is_plain(node),
            ..self.around
        };
        self.body(node, scope, around);
    }

    /// Makes the scope that has what a class defines, beside the variables around the class.
    pub(super) fn body_scope(&mut self, node: Node, path: TypePath, decl: Option<DeclId>) -> ScopeId {
        let code = self.b.stand_in(self.around.nesting);
        let scope = self.b.open(ScopeKind::Type, self.b.span(node));
        self.b.stand_in(code);
        let own = &mut self.b.facts.scopes[scope];
        (own.container, own.decl) = (path, decl);
        scope
    }

    /// Reads the code of a body, which has variables of its own.
    fn body(&mut self, node: Node, scope: ScopeId, around: Around) {
        let code = self.b.stand_in(scope);
        self.b.enter(ScopeKind::Block, self.b.span(node));
        let outer = self.stand_for(Around { is_for_includers: false, ..around });
        self.b.enter_value(around.class);
        let mode = std::mem::take(&mut self.mode);
        self.field(node, "body");
        self.mode = mode;
        self.end_texts(node.end_byte());
        self.b.leave_container();
        self.around = outer;
        self.b.stand_in(code);
    }

    /// `class << self`, which has constants of its own. The one of another object is a class without a name, which has more
    /// than stands here.
    pub(super) fn singleton_class(&mut self, node: Node) {
        let Some(of) = node.child_by_field_name("value") else { return };
        self.node(of);
        let itself = Itself::Class;
        let is_own = of.kind() == "self" && self.around.itself == Itself::Class;
        let named = if is_own { Some(self.around.class) } else { self.named_class(Some(of)) };
        if let Some(class) = named {
            let path = of_values(path_of(class, Name::new("<<self")));
            let decl = self.b.facts.scopes[self.around.home].decl.filter(|_| is_own);
            let home = self.body_scope(node, path, decl);
            let whole = self.b.term(Term::This { class: path, instance: false });
            self.b.facts.scopes[home].opening = Some(Opening::MembersOf(whole));
            return self.body(node, home, Around { class, home, nesting: home, itself, is_body: true, is_meta: true, ..self.around });
        }
        if of.kind() != "self" {
            self.change(of, None);
        }
        let class = self.b.unnamed_path();
        self.base(class, BaseKind::Extends, None, Builder::unknown());
        let home = self.body_scope(node, class, None);
        self.body(node, home, Around { class, home, itself, is_body: true, is_meta: false, is_group: false, ..self.around });
    }

    /// The class for which `def Box.size` defines a method, if the text says which one it is.
    fn named_class(&self, of: Option<Node>) -> Option<TypePath> {
        let name = of.filter(|of| of.kind() == "constant").map(|of| self.b.text(of))?;
        let class = self.around.class;
        if class == ROOT_PATH {
            return Some(of_values(path_of(ROOT_PATH, Name::new(name))));
        }
        let own = self.b.facts.scopes[self.around.home].decl?;
        (self.b.facts.text(self.b.facts.decls[own].name) == name).then_some(class)
    }

    /// Reads a call that makes a class. Its block defines the methods, and still sees the variables around it. Its
    /// constants belong to the modules around it.
    pub(super) fn made_class(&mut self, node: Node, decl: Option<DeclId>) -> TermId {
        let path = self.b.path_or_unnamed(decl);
        let receiver = node.child_by_field_name("receiver");
        if let Some(method) = node.child_by_field_name("method") {
            let of = receiver.map_or(Builder::unknown(), |receiver| self.node(receiver));
            self.called(method, of, Usage::Call(None));
        }
        let made = receiver.map_or("", |receiver| self.b.text(receiver).trim_start_matches("::"));
        let is_plain = made == "Class";
        let fields = matches!(made, "Struct" | "Data").then(|| made::fields(made == "Struct"));
        let holder = fields.map(|_| self.body_scope(node, path, decl));
        for (at, each) in node.child_by_field_name("arguments").into_iter().flat_map(parts).enumerate() {
            // `Struct.new("Box", :size)` starts with the name of the class.
            let is_field = made::is_name(&each) && (at > 0 || made == "Data" || each.kind() != "string");
            if let (Some(fields), Some(home), true) = (fields, holder, is_field) {
                let inside = Around { class: path, home, is_meta: false, ..self.around };
                let around = std::mem::replace(&mut self.around, inside);
                self.made(each, fields, made::More::default());
                self.around = around;
                continue;
            }
            let term = self.node(each);
            if is_plain && at == 0 {
                self.base(path, BaseKind::Extends, Some(each), term);
            }
        }
        if let Some(block) = node.child_by_field_name("block") {
            let home = self.body_scope(block, path, decl);
            let around = Around {
                class: path,
                home,
                itself: Itself::Class,
                is_body: true,
                is_meta: false,
                is_group: false,
                ..self.around
            };
            let is_loose = self.is_loose || decl.is_none() && self.b.text(node).trim_start_matches("::").starts_with("Module");
            let outer = std::mem::replace(&mut self.is_loose, is_loose);
            self.block(block, around, None);
            self.is_loose = outer;
        }
        self.b.term(Term::Inline(path))
    }

    /// `alias length size` makes a method.
    pub(super) fn alias(&mut self, node: Node) {
        let is_known = matches!(self.around.itself, Itself::Class | Itself::Instance) && self.around.class != ROOT_PATH;
        for part in parts(node) {
            let is_new = node.child_by_field_name("name") == Some(part);
            if part.kind() == "global_variable" || !is_known && is_new {
                self.unknown(part);
            } else if !is_known {
                self.called(part, Builder::unknown(), Usage::Call(None));
            } else if is_new {
                let (token, name) = self.method_name(part);
                let second = self.define(token, name, false, is_plain(node));
                self.b.facts.decls[second].flags |= marks::SECOND;
            } else {
                self.names_method(part, self.around.is_meta);
            }
        }
    }

    /// The parameters that a call names, as the signature of the method. No other one is asked for.
    fn keywords(&mut self, list: Option<Node>) -> Option<SignatureId> {
        let named = list.into_iter().flat_map(parts).filter(|each| each.kind() == "keyword_parameter");
        let named = named.filter_map(|each| self.variable(each.child_by_field_name("name")?));
        let tag = |id: DeclId| Tag { label: Some(self.b.facts.decls[id].name), parameter: Some(id), ..Tag::default() };
        let tags: Vec<_> = named.map(|id| (Builder::unknown(), tag(id))).collect();
        if tags.is_empty() {
            return None;
        }
        let params = self.b.tagged(&tags);
        Some(self.b.facts.signatures.push(Signature { params, ..Signature::default() }))
    }

    pub(super) fn method(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let of = node.child_by_field_name("object");
        of.map(|of| self.node(of));
        let (outer, named) = (self.around, self.named_class(of));
        if let Some(class) = named {
            self.around = Around { class, itself: Itself::Class, is_meta: false, ..outer };
        }
        let around = self.around;
        // In a block of a class, the method is one of its objects, whichever of the two `self` is.
        let is_known = around.itself != Itself::Unknown
            && (of.is_none_or(|of| of.kind() == "self") || named.is_some())
            && !(self.is_torn && around.class == ROOT_PATH);
        // What an object defines for itself, no class has.
        let is_of_self = of.is_some() && !matches!(around.itself, Itself::Instance | Itself::Either);
        let is_of_class = (is_of_self || around.is_meta) && around.class != ROOT_PATH;
        if let Some(of) = of.filter(|of| of.kind() != "self" && named.is_none()) {
            self.change(of, Some(self.b.text(name)));
        }
        let (token, name) = self.method_name(name);
        let decl = if is_known && around.class != ROOT_PATH {
            // Each of several blocks can define its own.
            let is_always = is_plain(node) && !around.is_in_branch;
            let is_plain = is_always && around.itself != Itself::Either && (of.is_none() || is_of_self);
            self.define(token, name, is_of_self, is_plain)
        } else {
            let (flags, container) = match () {
                // Nobody knows what has it.
                _ if !is_known => (Flags::MEMBER | Flags::METHOD, self.b.unnamed_path()),
                _ if is_of_self => (Flags::MEMBER | Flags::METHOD, of_main()),
                _ => (Flags::EXPORTED, ROOT_PATH),
            };
            self.b.declare_at(token, name, DeclKind::Function, flags, around.home, container)
        };
        let itself = match around.itself {
            _ if !is_known => Itself::Unknown,
            Itself::Main => Itself::Main,
            _ if is_of_class => Itself::Class,
            _ => Itself::Instance,
        };
        let code = self.b.stand_in(around.home);
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        let own = &mut self.b.facts.scopes[scope];
        // A bare name that is no variable is a constant or a call, and neither can stand in a function.
        (own.opening, own.decl) = (None, Some(decl));
        self.stand_for(Around { itself, is_body: false, is_meta: false, is_made: false, callee: None, ..around });
        // The words by which code calls them.
        let text = self.b.text(token);
        let word = if text == "initialize" { Some("new") } else { Some(text).filter(|_| self.b.facts.name(name) != Name::new(text)) };
        if let Some(word) = word.map(|word| self.b.name(word)) {
            self.b.facts.also.push((decl, word));
        }
        let parameters = node.child_by_field_name("parameters");
        let is_hook = is_of_class && matches!(text, "included" | "prepended" | "append_features" | "prepend_features");
        let includer = parameters.and_then(first_part).filter(|first| is_hook && first.kind() == "identifier");
        let outer_includer = std::mem::replace(&mut self.includer, includer.map(|name| self.b.text(name)));
        let outer_hands_on = std::mem::take(&mut self.hands_on);
        let outer_hands_to = std::mem::take(&mut self.hands_to);
        let outer_passes_all = std::mem::take(&mut self.passes_all);
        self.b.enter_value(self.b.facts.decls[decl].path);
        self.parameters(parameters);
        self.b.facts.decls[decl].signature = self.keywords(parameters);
        let outer_ends = std::mem::take(&mut self.ends);
        let last = match node.child_by_field_name("body") {
            Some(body) => {
                self.b.facts.scopes[scope].body = self.b.span(body).start;
                self.node(body)
            }
            None => self.nothing(),
        };
        self.end_texts(node.end_byte());
        let ends = std::mem::replace(&mut self.ends, outer_ends);
        let value = self.result(last, ends);
        match self.b.facts.decls[decl].signature {
            Some(signature) => self.b.facts.signatures[signature].results = self.b.list(&[value]),
            None => self.b.facts.decls[decl].typing = Typing::Value(value),
        }
        self.includer = outer_includer;
        let hands_to = std::mem::replace(&mut self.hands_to, outer_hands_to);
        if std::mem::replace(&mut self.hands_on, outer_hands_on) {
            self.b.facts.decls[decl].flags |= marks::HANDS_ON;
        } else {
            for call in hands_to {
                let call = self.b.term(Term::Name(call));
                self.b.base(handed_to(self.b.facts.decls[decl].path), BaseKind::Reads, call, None);
            }
        }
        if std::mem::replace(&mut self.passes_all, outer_passes_all) {
            self.b.facts.decls[decl].flags |= marks::PASSES_ALL;
        }
        self.b.leave_container();
        self.around = outer;
        self.b.stand_in(code);
    }

    /// The token of a method's name, and the whole name: `size` and `size=` in `def size=(value)`.
    fn method_name<'n>(&mut self, node: Node<'n>) -> (Node<'n>, NameId) {
        self.read_texts(node.start_byte());
        match first_part(node).filter(|_| node.kind() == "setter") {
            Some(token) => (token, self.b.name_as(self.b.text(node), self.b.text(token))),
            None => (node, self.b.spelled(node).1),
        }
    }
}
