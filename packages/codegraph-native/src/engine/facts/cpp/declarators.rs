//! What a declaration declares: `*first, second[3], (*third)(int)`.

use super::*;

/// What a declaration says in front of all of its names.
#[derive(Clone, Copy)]
pub(super) struct Front {
    /// The written type.
    pub ty: TermId,
    pub flags: Properties,
    pub form: Form,
    /// Where the names are known from on, if not directly behind them.
    pub from: Option<u32>,
    /// Whether a type stands in front. Without one, only a constructor is a function.
    pub is_typed: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Form {
    Variable,
    Parameter,
    /// `typedef`
    Alias,
    /// The head of a function with a body, whose scopes stay open for that.
    Body,
}

/// The kinds of a name that can stand alone in a declarator.
const NAMES: [&str; 10] = [
    "destructor_name", "field_identifier", "identifier", "namespace_identifier", "operator_cast", "operator_name",
    "qualified_identifier", "template_function", "template_method", "type_identifier",
];

/// Whether nothing but the name stands behind a pointer, so that it is the parameter itself.
fn is_last_pointer(node: Node) -> bool {
    node.kind().ends_with("pointer_declarator") && node.child_by_field_name("declarator").is_none_or(|own| own.kind() == "identifier")
}

/// The marks of what a block only says to be there.
fn of_block() -> Properties {
    Properties::from(marks::FRIEND) | Flags::UNLISTED | Flags::OUTLINE_HIDDEN | Flags::VARIANT
}

/// The declarator in one that adds something to the type.
fn inner(node: Node) -> Option<Node> {
    let is_qualifier = |part: &Node| part.kind().ends_with("_qualifier") || part.kind().starts_with("ms_");
    node.child_by_field_name("declarator").or_else(|| parts(node).find(|part| !part.is_error() && !is_qualifier(part)))
}

/// The `*row` in `kit::Box::*row`, a pointer to a member of the class.
fn to_member(node: Node) -> Option<Node> {
    let mut name = node;
    while name.kind() == "qualified_identifier" {
        name = name.child_by_field_name("name")?;
    }
    (name.kind() == "pointer_type_declarator").then_some(name)
}

fn type_kind<'t>(node: Node<'t>) -> &'t str {
    node.child_by_field_name("type").map_or("", |ty| ty.kind())
}

/// The name of a function, if the declarator of its head is no more than that.
pub(super) fn function_name(node: Node) -> Option<Node> {
    let mut name = node.child_by_field_name("declarator")?;
    while name.kind() == "parenthesized_declarator" {
        name = first_part(name)?;
    }
    (NAMES.contains(&name.kind()) && to_member(name).is_none()).then_some(name)
}

impl Cpp<'_, '_> {
    /// Declares what stands in a declarator, and gives the last declaration.
    pub(super) fn declarator(&mut self, node: Node, front: Front) -> Option<DeclId> {
        let ty = front.ty;
        match node.kind() {
            // `auto *next = first;` is a pointer because `first` is one.
            "pointer_declarator" if ty == Builder::unknown() => self.inside(node, front),
            "pointer_declarator" => {
                let ty = self.b.term(Term::Pointer(ty));
                self.inside(node, Front { ty, ..front })
            }
            "array_declarator" => {
                let ty = self.b.term(Term::Sequence(ty));
                self.inside(node, Front { ty, ..front })
            }
            "function_declarator" => self.function_head(node, front),
            "init_declarator" => self.initialized(node, front),
            "structured_binding_declarator" => {
                let first = self.b.facts.decls.len();
                for name in parts(node) {
                    self.variable(name, Front { ty: Builder::unknown(), ..front });
                }
                self.bound = Some(first..self.b.facts.decls.len());
                None
            }
            // `operator bool()` has no other name.
            "operator_cast" => {
                let (name, container) = (self.b.name(TURNS), of_values(self.b.container()));
                let flags = self.membership() | Flags::UNLISTED;
                self.b.declare_at(node.child(0).unwrap_or(node), name, DeclKind::Function, flags, self.outside_of_heads(), container);
                for (field, part) in fields(node) {
                    if field == "type" {
                        self.ty(part);
                    } else {
                        self.nameless(part, ty);
                    }
                }
                None
            }
            "qualified_identifier" if to_member(node).is_some() => {
                let (mut name, mut of) = (node, None);
                while name.kind() == "qualified_identifier" {
                    of = name.child_by_field_name("scope").map(|scope| self.path(scope, of, Usage::Qualifier)).or(of);
                    name = name.child_by_field_name("name")?;
                }
                let ty = self.b.term(Term::Pointer(ty));
                self.inside(name, Front { ty, ..front })
            }
            kind if NAMES.contains(&kind) => self.variable(node, front),
            // A `typedef` of a type that the grammar knows: `typedef unsigned char uint8_t;`
            "primitive_type" => None,
            _ => self.inside(node, front),
        }
    }

    /// Reads a declarator around another one, and whatever else stands in it.
    fn inside(&mut self, node: Node, front: Front) -> Option<DeclId> {
        let (inner, mut found) = (inner(node), None);
        for part in parts(node) {
            if Some(part) == inner {
                found = self.declarator(part, front);
            } else if !self.is_before_macro(part) {
                self.node(part);
            }
        }
        found
    }

    /// `Row *row KIT_UNUSED`: the grammar takes the macro for the name of the parameter, and passes over the name.
    fn is_before_macro(&self, part: Node) -> bool {
        let next = part.next_named_sibling().filter(|next| next.kind() == "identifier" && part.is_error());
        let is_name = part.named_child_count() == 1 && first_part(part).is_some_and(|name| name.kind() == "identifier");
        is_name && next.is_some_and(|next| is_loud(self.b.text(next)))
    }

    fn initialized(&mut self, node: Node, front: Front) -> Option<DeclId> {
        let entered = std::mem::take(&mut self.entered);
        let decl = node.child_by_field_name("declarator").and_then(|inner| self.declarator(inner, front));
        match node.child_by_field_name("value") {
            // With a body behind it, these are parameters that the grammar takes for values.
            Some(value) if front.form == Form::Body => self.opaque(value),
            Some(value) => self.initializer(value, decl),
            None => {}
        }
        self.leave_head(entered);
        decl
    }

    /// Reads the first value of a variable, which says its type if nothing else does.
    pub(super) fn initializer(&mut self, value: Node, decl: Option<DeclId>) {
        let typing = decl.map_or(Typing::Unknown, |decl| self.b.facts.decls[decl].typing);
        let ty = if let Typing::Written(ty) = typing { ty } else { Builder::unknown() };
        let term = match value.kind() {
            // `auto row{find(3)};`
            "initializer_list" if ty == Builder::unknown() && value.named_child_count() == 1 => self.content(value),
            "initializer_list" => self.literal(value, ty),
            "argument_list" => {
                if let Some(decl) = decl {
                    self.b.facts.decls[decl].flags |= marks::CALLED;
                }
                self.children(value);
                Builder::unknown()
            }
            _ => self.node(value),
        };
        if let (Some(decl), true) = (decl, ty == Builder::unknown() && term != Builder::unknown()) {
            self.b.facts.decls[decl].typing = Typing::Value(term);
        }
        self.bind(term);
    }

    /// Gives the names in `auto [first, second] = entry;` what stands at their place in the value.
    pub(super) fn bind(&mut self, of: TermId) {
        for (at, decl) in self.bound.take().into_iter().flatten().enumerate() {
            let part = self.b.term(Term::Element { of, part: Part::Nth(at as u32) });
            self.b.facts.decls[Id::new(decl)].typing = Typing::Value(part);
        }
    }

    /// Enters the scopes of what stands in front of the name of something that is declared elsewhere, and gives the path of
    /// what holds it, the term for that and the name itself: `int kit::Box::fill() {}`.
    fn stand_at<'t>(&mut self, mut name: Node<'t>, from: TypePath) -> (Option<(TypePath, TermId)>, Option<Node<'t>>) {
        let (mut path, mut of) = (from, None);
        while name.kind() == "qualified_identifier" {
            let term = match name.child_by_field_name("scope") {
                Some(scope) => {
                    path = path_of(path, self.name_of(scope));
                    self.in_head(scope, |cpp| cpp.path(scope, of, Usage::Qualifier))
                }
                None => {
                    path = ROOT_PATH;
                    self.b.term(Term::Space(ROOT_PATH))
                }
            };
            of = Some(term);
            let span = Span { start: self.b.span(name).start, end: self.b.facts.lines.len() };
            let scope = self.b.enter(ScopeKind::Function, span);
            self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(term));
            self.entered += 1;
            let Some(next) = name.child_by_field_name("name") else { return (of.map(|of| (path, of)), None) };
            name = next;
        }
        (of.map(|of| (path, of)), Some(name))
    }

    /// Leaves the scopes that a declarator has entered, and goes on with those that were counted before.
    pub(super) fn leave_head(&mut self, before: usize) {
        for _ in 0..std::mem::replace(&mut self.entered, before) {
            self.b.leave();
        }
    }

    /// Where something belongs that a block only says to be there: `int size(int);`, `extern int limit;`. The name counts in
    /// the block, and what it means stands outside. None outside of code, and where a local of the name makes it unclear.
    fn linked(&self, name: Node) -> Option<(ScopeId, TypePath)> {
        if !self.is_inside_code() || !name.kind().ends_with("identifier") || name.kind() == "qualified_identifier" {
            return None;
        }
        let mut scopes = self.b.facts.scopes_from(self.b.scope()).map(|(_, scope)| scope);
        let start = scopes.find(|scope| scope.kind == ScopeKind::Function).map_or(0, |scope| scope.span.start);
        let mut before = self.b.facts.decls.as_slice().iter().rev().take_while(|decl| decl.span.start >= start);
        let is_rival = before.any(|decl| decl.flags.has(Flags::LOCAL) && self.b.facts.text(decl.name) == self.b.text(name));
        (!is_rival).then(|| self.space_around())
    }

    fn variable(&mut self, name: Node, front: Front) -> Option<DeclId> {
        let around = if front.form == Form::Parameter { self.b.scope() } else { self.outside_of_heads() };
        let before = name.prev_named_sibling().filter(|before| front.form == Form::Parameter && self.is_before_macro(*before));
        let own = before.and_then(first_part);
        let behind = own.map(|_| name);
        let whole = own.unwrap_or(name);
        let (at, name) = self.stand_at(whole, of_values(self.b.container()));
        let name = name.filter(|name| name.kind().ends_with("identifier"))?;
        let is_alias = front.form == Form::Alias;
        let mut flags = front.flags;
        flags |= if front.form == Form::Parameter { Flags::PARAMETER } else { self.membership() };
        if is_alias {
            flags |= Flags::ALIAS;
        }
        let (mut scope, mut container) = (around, of_values(self.b.container()));
        let outside = Some(name).filter(|_| front.form == Form::Variable && marks::bodiless(flags)).and_then(|name| self.linked(name));
        if let Some(outside) = outside {
            (scope, container) = outside;
            flags |= of_block();
        }
        if let Some((path, _)) = at {
            flags |= Flags::MEMBER | Flags::VARIANT | marks::OUTSIDE;
            container = path;
        }
        let kind = if is_alias { DeclKind::Type } else { DeclKind::Variable };
        let decl = self.b.declare_in(name, kind, flags, scope, container);
        if let Some((path, scope, flags)) = at.and_then(|_| self.opened_place(whole, decl)) {
            self.b.declare_in(name, kind, flags, scope, path);
        }
        if let Some(behind) = behind {
            self.path(behind, None, Usage::Read);
        }
        self.until(decl);
        let from = front.from.unwrap_or(self.b.span(name).end);
        let is_split = self.b.facts.scopes[scope].span.start < self.state.since;
        let own = &mut self.b.facts.decls[decl];
        if own.flags.has(Flags::LOCAL) {
            own.visible_from = from;
            // Another arm of an `#if` in the scope can declare it as well.
            if is_split {
                own.flags |= Flags::VARIANT;
            }
        }
        own.typing = if front.ty == Builder::unknown() { Typing::Unknown } else { Typing::Written(front.ty) };
        // In some places nothing but the declaration says whether a name is one of a type.
        if own.flags.has(Flags::LOCAL) {
            own.meaning = Meaning::ANY;
        } else if is_alias {
            own.meaning = Meaning::VALUE | Meaning::TYPE | Meaning::NAMESPACE;
        }
        Some(decl)
    }

    /// Says up to where a declaration certainly counts that stands in an arm of an `#if`. A name inside a function has another
    /// use for the place.
    pub(super) fn until(&mut self, decl: DeclId) {
        let own = &mut self.b.facts.decls[decl];
        if let (Some(until), false) = (self.state.until, own.flags.has(Flags::LOCAL)) {
            own.visible_from = until;
        }
    }

    /// The scope around the parameters of the templates that the current place stands in.
    pub(super) fn outside_of_heads(&self) -> ScopeId {
        let mut scopes = self.b.facts.scopes_from(self.b.scope());
        scopes.find(|(_, scope)| scope.kind != ScopeKind::Head).map_or(Builder::module_scope(), |(scope, _)| scope)
    }

    /// A function, or a pointer to one: `int run(int by)`, `int (*run)(int by)`.
    fn function_head(&mut self, node: Node, front: Front) -> Option<DeclId> {
        let parameters = node.child_by_field_name("parameters");
        let is_inside = self.is_inside_code();
        let name = function_name(node).filter(|_| matches!(front.form, Form::Variable | Form::Body));
        // `Box box(first, second);` in a function makes a value and declares no function.
        let is_value = |list: Node| {
            // `count`, `rows[3]` and `int_cast<int>(size)` look like types without a name.
            let is_odd = |part: Node| match part.child_by_field_name("declarator").map(|part| part.kind()) {
                None => part.named_child_count() == 1 && type_kind(part).ends_with("identifier"),
                Some(kind) => matches!(kind, "abstract_array_declarator" | "abstract_function_declarator"),
            };
            list.has_error() || parts(list).any(is_odd) && !parts(list).any(|part| type_kind(part) == "primitive_type")
        };
        if let (Some(name), true, Some(list)) = (name, is_inside && front.form == Form::Variable, parameters) {
            if is_value(list) {
                let decl = self.variable(name, front);
                decl.into_iter().for_each(|decl| self.b.facts.decls[decl].flags |= marks::CALLED);
                self.arguments(list);
                return decl;
            }
        }
        if let Some(name) = name.filter(|name| !front.is_typed && self.is_call(*name)) {
            self.of_call(name, parameters, front.form);
            return None;
        }
        let results = self.b.list(&[front.ty]);
        let signature = self.b.facts.signatures.push(Signature { results, ..Signature::default() });
        let Some(name) = name else {
            let ty = self.b.term(Term::Function(signature));
            let entered = std::mem::take(&mut self.entered);
            let form = if front.form == Form::Body { Form::Variable } else { front.form };
            let decl = node.child_by_field_name("declarator").and_then(|inner| self.declarator(inner, Front { ty, form, ..front }));
            self.leave_head(entered);
            self.signature(node, signature);
            return decl;
        };
        let entered = std::mem::take(&mut self.entered);
        let is_template = self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Head;
        let friend_of = self.friend_of.take();
        // `friend int show<T>(Box<T>);` names a template that stands outside. Nobody works out which of several it is.
        if friend_of.is_some() && name.kind() == "template_function" {
            self.path(name, None, Usage::Perhaps);
            self.signature(node, signature);
            self.entered = entered;
            return None;
        }
        let outside = Some(front.form).filter(|form| *form == Form::Variable && friend_of.is_none()).and_then(|_| self.linked(name));
        let membership = match outside {
            Some(_) => of_block(),
            None if friend_of.is_some() => marks::FRIEND.into(),
            None => Properties::from(self.membership()),
        };
        let friend_of = friend_of.or(outside);
        let (mut around, mut container) = friend_of.unwrap_or((self.outside_of_heads(), of_values(self.b.container())));
        if front.form == Form::Body {
            // No function stands in another one, also where the text in front is broken.
            let mut scopes = self.b.facts.scopes_from(around);
            around = scopes.find(|(_, scope)| !matches!(scope.kind, ScopeKind::Block | ScopeKind::Function | ScopeKind::Head)).map_or(around, |(scope, _)| scope);
        }
        let whole = name;
        let (at, name) = self.stand_at(name, container);
        let mut flags = front.flags | membership | Flags::VARIANT;
        if let Some((path, of)) = at {
            flags |= Flags::MEMBER | marks::OUTSIDE;
            container = path;
            self.b.facts.signatures[signature].receiver = Some(of);
        }
        if front.form != Form::Body {
            flags |= marks::BODILESS;
        }
        if self.state.is_plain {
            flags |= marks::PLAIN;
        }
        if is_template {
            flags |= marks::TEMPLATE;
        }
        if parts(node).any(|part| part.kind() == "type_qualifier" && self.b.text(part) == "const") {
            flags |= marks::READS;
        }
        // A class below can have another body for it.
        if parts(node).any(|part| part.kind() == "virtual_specifier" && self.b.text(part) == "override") {
            flags |= Flags::OVERRIDABLE;
        }
        let is_asked = |part: Node| part.kind() == "trailing_return_type" && self.b.text(part).contains("decltype(");
        // `typename T::key *` takes only what has such a type.
        let has_asked = is_template && parameters.is_some_and(|list| self.b.text(list).contains("typename "));
        let is_concept = self.is_concept || parts(node).any(|part| part.kind() == "requires_clause");
        if has_asked || is_concept || !self.asked.is_empty() || parts(node).any(is_asked) {
            flags |= marks::PICKY;
        }
        if is_concept {
            flags |= marks::CALLED;
        }
        let decl = name.and_then(|name| self.declare_function(name, flags, (around, container)));
        let other = name.zip(decl).filter(|_| at.is_some()).and_then(|(name, decl)| self.in_opened_space(whole, name, decl));
        for head in std::mem::take(&mut self.heads) {
            self.b.facts.scopes[head].decl = decl.filter(|_| front.form == Form::Body);
        }
        let scope = self.b.enter(ScopeKind::Function, Span { end: self.b.facts.lines.len(), ..self.b.span(node) });
        self.entered += 1;
        (self.b.facts.scopes[scope].opening, self.b.facts.scopes[scope].decl) = (None, decl);
        self.signature_in(node, signature);
        if let Some(decl) = decl {
            let own = parameters.map(|list| self.overload(list, node)).filter(|_| !self.state.is_plain);
            let own = own.map(|own| Name::new(&(own + &self.own_head(whole))));
            for decl in std::iter::once(decl).chain(other) {
                let decl = &mut self.b.facts.decls[decl];
                decl.signature = Some(signature);
                if let Some(own) = own {
                    decl.path = of_name(path_of(decl.path, own));
                }
            }
        }
        if front.form != Form::Body {
            self.end_head(node);
            self.leave_head(entered);
        }
        decl
    }

    /// Declares `int Box::fill() {}` behind `using namespace kit;` once more as what it is if the class stands in there.
    fn in_opened_space(&mut self, whole: Node, name: Node, decl: DeclId) -> Option<DeclId> {
        let (path, scope, flags) = self.opened_place(whole, decl)?;
        self.declare_function(name, flags, (scope, path))
    }

    fn opened_place(&mut self, mut whole: Node, decl: DeclId) -> Option<(TypePath, ScopeId, Properties)> {
        let facts = &self.b.facts;
        let Decl { container, flags, scope, .. } = facts.decls[decl];
        let is_known = self.b.has_declared(container);
        let ([space], false) = (&self.spaces[..], is_known) else { return None };
        let mut path = *space;
        while let (Some(around), "qualified_identifier") = (whole.child_by_field_name("scope"), whole.kind()) {
            path = path_of(path, self.name_of(around));
            whole = whole.child_by_field_name("name")?;
        }
        Some((path, scope, flags | Flags::UNLISTED | Flags::OUTLINE_HIDDEN))
    }

    /// Whether what looks like a function without a type is the call of a macro: `KIT_TEST(first, second) {}`.
    fn is_call(&self, name: Node) -> bool {
        let class = self.b.facts.scopes[self.outside_of_heads()].decl.map(|class| self.b.facts.decls[class].name);
        let is_constructor = class.is_some_and(|class| self.b.facts.text(class) == self.b.text(name));
        let is_old = self.is_c && self.b.text(name).contains(char::is_lowercase);
        matches!(name.kind(), "field_identifier" | "identifier") && !is_constructor && !is_old
    }

    /// Reads such a call. What the macro makes of its arguments nobody knows, and its body is one of a function.
    pub(super) fn of_call(&mut self, name: Node, parameters: Option<Node>, form: Form) {
        self.b.add_use(name, Place::Bare, Usage::Call(None));
        let mut fixture = None;
        match parameters {
            // Such a macro can make a name of these: `KIT_TEST(Shelf, size) {}`. One in a function is a loop.
            Some(list) if form == Form::Body && !self.is_inside_code() => {
                // The first one can be a class beside it that the macro extends: `KIT_TEST_F(Fixture, size) {}`.
                let class = first_part(list).and_then(|part| part.child_by_field_name("type")).filter(|class| class.kind() == "type_identifier");
                fixture = class.map(|class| path_of(of_values(self.b.container()), Name::new(self.b.text(class))));
                self.opaque(list);
            }
            // In a class it can declare what it is given.
            Some(list) if self.membership() == Flags::MEMBER && !self.is_inside_code() => {
                let names: Vec<_> = parts(list).map(|part| self.b.text(part).to_string()).collect();
                self.given.extend(names.iter().map(|name| self.b.name(name)));
                // `KIT_VALUE(size);` most likely declares a value of this name.
                let mut inner = parts(list).last().filter(|part| names.len() == 1 && part.kind() == "parameter_declaration");
                while let Some(part) = inner.filter(|part| part.child_count() > 0) {
                    inner = first_part(part).filter(|_| part.named_child_count() == 1);
                }
                let class = self.b.facts.scopes[self.outside_of_heads()].decl.map(|class| self.b.facts.decls[class].name);
                let is_class = |own: Node| class.is_some_and(|class| self.b.facts.text(class) == self.b.text(own));
                let is_made = |own: &Node| own.kind().ends_with("identifier") && !is_class(*own);
                match inner.filter(is_made) {
                    Some(own) => {
                        let flags = self.marks() | Flags::MEMBER | marks::PICKY;
                        self.b.declare_in(own, DeclKind::Variable, flags, self.outside_of_heads(), of_values(self.b.container()));
                    }
                    None => self.opaque(list),
                }
            }
            Some(list) => self.arguments(list),
            None => {}
        }
        if form == Form::Body {
            let scope = self.b.enter(ScopeKind::Function, self.b.span(name));
            let fixture = fixture.map(|path| Term::Pointer(self.b.term(Term::Space(path)))).map(|of| self.b.term(of));
            self.b.facts.scopes[scope].opening = fixture.map(Opening::MembersOf);
            self.entered = 1;
        }
    }

    /// Reads the values that the grammar has taken for parameters.
    pub(super) fn arguments(&mut self, list: Node) {
        if list.has_error() {
            self.opaque(list);
            return;
        }
        for part in parts(list) {
            match part.kind() {
                "identifier" | "qualified_identifier" | "template_type" | "type_identifier" => {
                    self.path(part, None, Usage::Read);
                }
                _ => self.arguments(part),
            }
        }
    }

    /// Says where the scopes of a head end, which nobody knew at its start.
    pub(super) fn end_head(&mut self, node: Node) {
        let (end, mut scope) = (self.b.span(node).end, self.b.scope());
        for _ in 0..self.entered {
            let facts = &mut self.b.facts.scopes[scope];
            facts.span.end = end;
            scope = facts.parent.unwrap_or(scope);
        }
    }

    pub(super) fn is_inside_code(&self) -> bool {
        let is_code = |kind| matches!(kind, ScopeKind::Function | ScopeKind::Block);
        let mut around = self.b.facts.scopes_from(self.b.scope()).map(|(_, scope)| scope.kind);
        around.find(|kind| *kind != ScopeKind::Head).is_some_and(is_code)
    }

    fn declare_function(&mut self, name: Node, mut flags: Properties, (scope, container): (ScopeId, TypePath)) -> Option<DeclId> {
        let own = if name.kind().starts_with("template_") { name.child_by_field_name("name")? } else { name };
        // The class around the function, or the one in front of its name.
        let class = self.b.facts.scopes_from(self.b.scope()).find_map(|(_, scope)| match scope.opening {
            Some(Opening::MembersOf(of)) => Some(of),
            _ => None,
        });
        let class = class.and_then(|of| match self.b.facts.terms[of] {
            Term::This { .. } => self.b.facts.scopes[scope].decl.map(|class| self.b.facts.decls[class].name),
            _ => name_in(&self.b.facts, of).map(|id| self.b.facts.uses[id].name),
        });
        if class.is_some_and(|class| self.b.facts.text(class) == self.b.text(own)) {
            flags |= marks::CONSTRUCTOR;
        }
        // `template <> int of<int>(int)`
        if name.kind().starts_with("template_") {
            flags |= marks::SPECIAL;
        }
        let plain = self.b.name(self.b.text(own));
        let known: String = self.b.text(name).split_whitespace().collect();
        let known = self.b.name_as(&known, self.b.text(own));
        let decl = self.b.declare_at(own, known, DeclKind::Function, flags, scope, container);
        self.b.facts.decls[decl].name = plain;
        self.until(decl);
        // `~Box` has a name of its own, and the one of the class in it.
        if own.kind() == "destructor_name" {
            self.path(own, None, Usage::Type);
        }
        if let Some(arguments) = name.child_by_field_name("arguments") {
            self.children(arguments);
        }
        Some(decl)
    }

    /// Reads the parameters of something that has no body here.
    fn signature(&mut self, node: Node, signature: SignatureId) {
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        self.signature_in(node, signature);
        self.b.leave();
    }

    /// Reads the parameters and what stands behind them.
    fn signature_in(&mut self, node: Node, signature: SignatureId) {
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("declarator", _) => {}
                ("parameters", _) => {
                    let (params, min_args, max_args) = self.parameters(part);
                    let own = &mut self.b.facts.signatures[signature];
                    (own.params, own.min_args, own.max_args) = (params, min_args, max_args);
                }
                (_, "trailing_return_type") => {
                    let ty = self.content(part);
                    self.b.facts.signatures[signature].results = self.b.list(&[ty]);
                }
                _ => drop(self.node(part)),
            }
        }
    }

    /// Declares parameters, and gives their types and how many arguments a call can pass.
    pub(super) fn parameters(&mut self, list: Node) -> (List, u16, Option<u16>) {
        let (mut types, mut least, mut has_more) = (Vec::new(), 0, false);
        for part in parts(list) {
            // `int add(first, second) int first; int second; {}` takes whatever it is given.
            has_more |= part.kind().starts_with("variadic_") || part.kind() == "identifier";
            if !part.kind().ends_with("parameter_declaration") {
                self.node(part);
                continue;
            }
            if self.b.text(part) == "void" {
                continue;
            }
            let ty = self.parameter(part);
            least += usize::from(part.kind() == "parameter_declaration");
            types.push(ty);
        }
        // `f(int, ...)`: the grammar of C has no node for the dots.
        has_more |= has_word(list, "...");
        if list.has_error() {
            (least, has_more) = (0, true);
        }
        let most = count(types.len()).filter(|_| !has_more);
        (self.b.list(&types), least as u16, most)
    }

    fn parameter(&mut self, node: Node) -> TermId {
        let (mut ty, mut decl) = (Builder::unknown(), None);
        for (field, part) in fields(node) {
            match field {
                "type" => ty = self.ty(part),
                "declarator" if part.kind().starts_with("abstract_") => ty = self.nameless(part, ty),
                "declarator" => {
                    let is_fixed = parts(node).any(|part| part.kind() == "type_qualifier" && self.b.text(part) == "const");
                    let flags = Properties::from(Flags::LOCAL) | if is_fixed { marks::FIXED.into() } else { Properties::default() };
                    let front = Front { ty, flags, form: Form::Parameter, from: None, is_typed: true };
                    decl = self.declarator(part, front);
                }
                _ if self.is_before_macro(part) => {}
                _ => drop(self.node(part)),
            }
        }
        match decl.map(|decl| self.b.facts.decls[decl].typing) {
            Some(Typing::Written(ty)) => ty,
            _ => ty,
        }
    }

    /// What tells a function from others of its name: the words in the types of its parameters, without the names around
    /// them, in an order that does not depend on how they are written.
    fn overload(&self, list: Node, head: Node) -> String {
        let mut text = String::new();
        for part in parts(list).filter(|part| self.b.text(*part) != "void") {
            let mut words = Vec::new();
            self.type_words(part, &mut words);
            // `int run(int)` as a parameter is a pointer to such a function.
            let inner = part.child_by_field_name("declarator").filter(|inner| inner.kind().ends_with("function_declarator"));
            if inner.is_some_and(|inner| inner.child_by_field_name("declarator").is_none_or(|own| own.kind() == "identifier")) {
                words.push("*");
            }
            // `const int by` and `int by` are one type to a caller.
            if !words.iter().any(|word| matches!(*word, "*" | "&" | "&&")) {
                words.retain(|word| *word != "const");
            }
            words.sort_unstable();
            text.push_str(&words.join(" "));
            text.push(',');
        }
        // Templates that only take some types differ in what they ask of them.
        text.push_str(&self.asked);
        let behind = parts(head).filter(|part| matches!(part.kind(), "ref_qualifier" | "type_qualifier"));
        behind.for_each(|word| text.push_str(self.b.text(word)));
        text
    }

    /// How many parameters a template has itself, and not the class in front of its name: `template <class T> void
    /// Box<T>::fill() {}`.
    fn own_head(&self, mut name: Node) -> String {
        let scopes = self.b.facts.scopes_from(self.b.scope()).map(|(id, _)| id);
        let is_name = |id: &ScopeId| self.b.facts.scopes[*id].kind == ScopeKind::Function;
        let mut heads = scopes.skip_while(is_name).take_while(|id| self.b.facts.scopes[*id].kind == ScopeKind::Head);
        let Some(own) = heads.next() else { return String::new() };
        let mut others = heads.count();
        while let (Some(around), Some(next)) = (name.child_by_field_name("scope"), name.child_by_field_name("name")) {
            let is_given = around.kind() == "template_type";
            name = next;
            match others.checked_sub(usize::from(is_given)) {
                Some(rest) => others = rest,
                None => return String::new(),
            }
        }
        let start = self.b.facts.scopes[own].span.start;
        let inside = self.b.facts.decls.as_slice().iter().rev().take_while(|each| each.span.start >= start);
        format!("<{}>", inside.filter(|each| each.scope == own).count())
    }

    fn type_words<'t>(&'t self, node: Node, words: &mut Vec<&'t str>) {
        // Each node with whether the name of the parameter can stand there, which is no part of its type.
        let mut open = vec![(node, false)];
        while let Some((node, is_name)) = open.pop() {
            match node.kind() {
                "[" => words.push("*"),
                "]" | "(" | ")" | "::" | "=" | "class" | "comment" | "enum" | "struct" | "typename" | "union" => {}
                "identifier" if is_name => {}
                "qualified_identifier" => {
                    // `::kit::Box` beside another `kit` in the namespace around.
                    let first = node.child_by_field_name("name").filter(|_| node.child_by_field_name("scope").is_none());
                    let first = first.map(|first| first.child_by_field_name("scope").unwrap_or(first));
                    let is_other = |first: Node| self.b.has_declared(path_of(self.space_around().1, Name::new(self.b.text(first))));
                    if first.is_some_and(|first| self.space_around().1 != ROOT_PATH && is_other(first)) {
                        words.push("::");
                    }
                    open.extend(node.child_by_field_name("name").map(|name| (name, false)));
                }
                "parameter_list" if self.b.text(node) == "(void)" => {}
                _ if node.child_count() == 0 => words.push(self.b.text(node)),
                // `int *const by` and `int *by` are one type to a caller.
                "type_qualifier" if node.parent().is_some_and(is_last_pointer) => {}
                kind => {
                    let is_around = is_name && kind.ends_with("declarator");
                    for at in 0..node.child_count() as u32 {
                        let field = node.field_name_for_child(at).unwrap_or_default();
                        if let Some(part) = node.child(at).filter(|_| field != "default_value") {
                            open.push((part, is_around || field == "declarator"));
                        }
                    }
                }
            }
        }
    }
}
