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
            before.map(|before| self.node(before));
            (name, container.unwrap_or_else(|| self.b.unnamed_path()))
        } else {
            (node, own)
        };
        let is_top = container == ROOT_PATH;
        let scope = if is_top { Builder::module_scope() } else { scope };
        // Calls, symbols and strings can name whatever is no variable, and no rule reads them yet.
        let flags = Flags::OPEN_USES | if is_top { Flags::EXPORTED } else { Flags::MEMBER };
        Some(Spot { name, scope, container, flags })
    }

    /// The path of a written module. Nothing for one that code works out.
    fn path_in(&self, around: TypePath, node: Node) -> Option<TypePath> {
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
        let path = self.b.facts.decls[decl].path;
        if let Some(base) = node.child_by_field_name("superclass").and_then(first_part) {
            let term = self.node(base);
            self.b.base(path, BaseKind::Extends, term, Some(self.b.span(base)));
        }
        let scope = self.body_scope(node, path, Some(decl));
        self.b.facts.scopes[scope].opening = {
            let whole = self.b.term(Term::This { class: path, instance: false });
            Some(Opening::MembersOf(whole))
        };
        let around = Around { class: path, home: scope, nesting: scope, itself: Itself::Class, is_body: true, is_meta: false };
        self.body(node, scope, around);
    }

    /// Makes the scope that has what a class defines, beside the variables around the class.
    fn body_scope(&mut self, node: Node, path: TypePath, decl: Option<DeclId>) -> ScopeId {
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
        let outer = std::mem::replace(&mut self.around, around);
        self.b.enter_value(around.class);
        self.field(node, "body");
        self.read_texts(node.end_byte());
        self.b.leave_container();
        self.around = outer;
        self.b.stand_in(code);
    }

    /// `class << self`
    pub(super) fn singleton_class(&mut self, node: Node) {
        let Some(of) = node.child_by_field_name("value") else { return };
        let is_own = of.kind() == "self" && self.around.itself == Itself::Class;
        self.node(of);
        let itself = if is_own { Itself::Class } else { Itself::Unknown };
        self.body(node, self.around.home, Around { itself, is_body: true, is_meta: true, ..self.around });
    }

    /// Reads a call that makes a class. Its block defines the methods, and still sees the variables around it. Its
    /// constants belong to the modules around it.
    pub(super) fn made_class(&mut self, node: Node, decl: Option<DeclId>) -> TermId {
        let path = self.b.path_or_unnamed(decl);
        let receiver = node.child_by_field_name("receiver");
        receiver.map(|receiver| self.node(receiver));
        if let Some(method) = node.child_by_field_name("method") {
            self.called(method, Builder::unknown(), Usage::Call(None));
        }
        let is_plain = receiver.is_some_and(|receiver| self.b.text(receiver).ends_with("Class"));
        for (at, each) in node.child_by_field_name("arguments").into_iter().flat_map(parts).enumerate() {
            let term = self.node(each);
            if is_plain && at == 0 {
                self.b.base(path, BaseKind::Extends, term, Some(self.b.span(each)));
            }
        }
        if let Some(block) = node.child_by_field_name("block") {
            let home = self.body_scope(block, path, decl);
            let around =
                Around { class: path, home, itself: Itself::Class, is_body: true, is_meta: false, ..self.around };
            self.block(block, around);
        }
        self.b.term(Term::Inline(path))
    }

    /// `alias length size` makes a method.
    pub(super) fn alias(&mut self, node: Node) {
        for part in parts(node) {
            let is_new = node.child_by_field_name("name") == Some(part) && part.kind() != "global_variable";
            let is_known = matches!(self.around.itself, Itself::Class | Itself::Instance) && self.around.class != ROOT_PATH;
            if !is_new || !is_known {
                self.unknown(part);
                continue;
            }
            let class = self.around.class;
            let container = if self.around.is_meta { of_name(class) } else { class };
            let (token, name) = self.method_name(part);
            let flags = Flags::MEMBER | Flags::METHOD | Flags::OPEN_USES;
            self.b.declare_at(token, name, DeclKind::Function, flags, self.around.home, container);
        }
    }

    pub(super) fn method(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let of = node.child_by_field_name("object");
        of.map(|of| self.node(of));
        let around = self.around;
        let is_of_self = of.is_some_and(|of| of.kind() == "self");
        let is_known = matches!(around.itself, Itself::Class | Itself::Main | Itself::Instance)
            && (of.is_none() || is_of_self)
            && !(self.is_torn && around.class == ROOT_PATH);
        let is_of_class = (is_of_self || around.is_meta) && around.class != ROOT_PATH;
        let is_top = around.class == ROOT_PATH && !is_of_self && is_known;
        let container = match () {
            // Whatever has it, no name leads there yet.
            _ if !is_known || is_of_self && around.class == ROOT_PATH => self.b.unnamed_path(),
            _ if is_of_class => of_name(around.class),
            _ => around.class,
        };
        let flags = match () {
            _ if is_top => Flags::EXPORTED,
            _ if is_of_class => Flags::MEMBER | Flags::METHOD | Flags::STATIC,
            _ => Flags::MEMBER | Flags::METHOD,
        };
        let (token, name) = self.method_name(name);
        let decl = self.b.declare_at(token, name, DeclKind::Function, flags | Flags::OPEN_USES, around.home, container);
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
        self.around = Around { itself, is_body: false, is_meta: false, ..around };
        self.b.enter_value(self.b.facts.decls[decl].path);
        self.parameters(node.child_by_field_name("parameters"));
        if let Some(body) = node.child_by_field_name("body") {
            self.b.facts.scopes[scope].body = self.b.span(body).start;
            self.node(body);
        }
        self.read_texts(node.end_byte());
        self.b.leave_container();
        self.around = around;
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
