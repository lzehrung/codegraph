//! Declarations, and the statements that hold them.

use super::declarators::{Form, Front};
use super::*;

impl Cpp<'_, '_> {
    /// Reads a node that declares something. False for any other one.
    pub(super) fn declaration(&mut self, node: Node) -> bool {
        match node.kind() {
            "declaration" if self.is_torn(node) => self.torn(node),
            kind @ ("declaration" | "field_declaration") => match body_apart(node, self.b.source) {
                Some(body) => self.function(node, Some(body)),
                None if kind == "declaration" && self.is_inside_code() && self.is_bare_call(node) => {}
                None => self.names(node, Form::Variable),
            },
            "type_definition" => self.names(node, Form::Alias),
            "function_definition" if self.class_apart(node).is_some() => {}
            "function_definition" => self.function(node, None),
            "class_specifier" | "struct_specifier" | "union_specifier" => drop(self.class(node, true)),
            "enum_specifier" => drop(self.enumeration(node)),
            "alias_declaration" | "namespace_alias_definition" => self.alias(node),
            "template_declaration" => self.template(node),
            // It makes the code of a template that stands elsewhere.
            "template_instantiation" => {
                for part in parts(node) {
                    if part.kind().ends_with("_specifier") { self.ty(part) } else { self.node(part) };
                }
            }
            "friend_declaration" => self.friend(node),
            "concept_definition" => {
                if let Some(name) = node.child_by_field_name("name") {
                    let decl = self.b.declare_in(name, DeclKind::Variable, self.marks(), Builder::module_scope(), of_values(self.b.container()));
                    self.b.facts.decls[decl].meaning = Meaning::VALUE | Meaning::TYPE;
                }
                for part in parts(node).skip(1) {
                    self.node(part);
                }
            }
            _ => return false,
        }
        true
    }

    /// Whether an `#endif` stands in front of an `else`, which the grammar then takes for a type.
    fn is_torn(&self, node: Node) -> bool {
        part(node, "type").is_some_and(|ty| ty.kind() == "type_identifier" && self.b.text(ty) == "else")
    }

    /// `else if (*by == 3) return 1;` and `else return *by;`. Only what stands in brackets is read as it is meant.
    fn torn(&mut self, node: Node) {
        for part in parts(node).skip(1) {
            match part.kind() {
                "init_declarator" => parts(part).filter(|part| part.kind() == "argument_list").for_each(|list| self.children(list)),
                _ => self.opaque(part),
            }
        }
    }

    /// What the words in front of a declaration say about it.
    fn front(&mut self, node: Node) -> Properties {
        let mut flags = self.marks();
        let is_member = self.owner.is_some() && !self.is_inside_code();
        if has_word(node, "virtual") {
            flags |= Flags::OVERRIDABLE;
        }
        let has_body = node.kind() == "function_definition" || body_apart(node, self.b.source).is_some();
        for part in parts(node).filter(|part| matches!(part.kind(), "storage_class_specifier" | "type_qualifier")) {
            match self.b.text(part) {
                "const" => flags |= marks::FIXED,
                // In a class it says that the name belongs to the class, and nothing about who sees it.
                "static" if is_member && has_body => flags |= Flags::STATIC,
                "static" if is_member => flags |= Properties::from(marks::BODILESS) | Flags::STATIC,
                "static" => flags |= marks::INTERNAL,
                "extern" => flags |= marks::BODILESS,
                _ => {}
            }
        }
        flags
    }

    /// Whether a type stands in front of what is declared. `KIT_END` alone in the line before `KIT_TEST(first) {}` is none.
    fn is_typed(&self, node: Node) -> bool {
        let field = |name| node.child_by_field_name(name);
        let Some(ty) = field("type") else { return false };
        let name = field("declarator").and_then(function_name).filter(|name| is_loud(self.b.text(*name)));
        let is_above = |name: Node| ty.end_position().row < name.start_position().row;
        !(is_loud(self.b.text(ty)) && name.is_some_and(is_above))
    }

    /// Reads a declaration of variables, functions without a body, or other names for a type.
    /// Whether `count * size;` stands where `count` is a variable of the function.
    fn is_product(&self, node: Node) -> bool {
        let field = |name| node.child_by_field_name(name);
        let (Some(ty), Some("pointer_declarator" | "reference_declarator")) = (field("type"), field("declarator").map(|by| by.kind())) else { return false };
        let scopes = || self.b.facts.scopes_from(self.b.scope());
        let Some((function, _)) = scopes().find(|(_, scope)| scope.kind == ScopeKind::Function).filter(|_| ty.kind() == "type_identifier") else { return false };
        let (start, around): (_, Vec<_>) = (self.b.facts.scopes[function].span.start, scopes().map(|(id, _)| id).collect());
        let mut known = self.b.facts.decls.as_slice().iter().rev().take_while(|decl| decl.span.start >= start);
        let own = known.find(|decl| self.b.facts.text(decl.name) == self.b.text(ty) && around.contains(&decl.scope));
        own.is_some_and(|own| own.kind == DeclKind::Variable && !own.flags.has(Flags::ALIAS))
    }

    fn names(&mut self, node: Node, form: Form) {
        // `friend class kit::Box;` in broken text.
        let mut first = self.b.text(node).split_whitespace();
        if first.next() == Some("friend") && matches!(first.next(), Some("class" | "struct" | "union")) {
            let (mut names, mut of) = (Vec::new(), None);
            each_node(node, |part| {
                if part.kind().ends_with("identifier") && part.child_count() == 0 && !matches!(self.b.text(part), "class" | "friend" | "struct" | "union") {
                    names.push(part);
                }
            });
            for (at, name) in names.iter().enumerate() {
                let usage = if at + 1 == names.len() { Usage::Type } else { Usage::Qualifier };
                of = Some(self.b.name_term(*name, of.map_or(Place::Bare, Place::Member), usage));
            }
            return;
        }
        // `int Box::*size;` as a field, which the grammar reads as the bits of a field `Box`.
        let bits = parts(node).last().filter(|bits| bits.kind() == "bitfield_clause" && node.has_error()).and_then(first_part);
        let bits = bits.map(|bits| bits.child_by_field_name("left").unwrap_or(bits)).filter(|bits| bits.kind() == "pointer_expression");
        if let (Some(bits), Some(class)) = (bits, node.child_by_field_name("declarator")) {
            let ty = node.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
            self.path(class, None, Usage::Qualifier);
            let front = Front { ty, flags: self.front(node), form, from: None, is_typed: true };
            bits.child_by_field_name("argument").and_then(|name| self.declarator(name, front));
            return;
        }
        // `unsigned : kWidth;`, which the grammar takes for a field of that name.
        let is_colon = |part: Node| part.is_error() && self.b.text(part) == ":";
        if let Some(width) = part(node, "declarator").filter(|_| node.kind() == "field_declaration" && parts(node).any(is_colon)) {
            let list = part(width, "parameters");
            let name = function_name(width).filter(|_| list.is_some()).unwrap_or(width);
            self.path(name, None, if list.is_some() { Usage::Call(None) } else { Usage::Read });
            list.into_iter().for_each(|list| self.arguments(list));
            return;
        }
        // `__label__ done;`: each block can have its own, and nobody here keeps them apart.
        if part(node, "type").is_some_and(|ty| self.b.text(ty) == "__label__") {
            self.labels.extend(parts(node).skip(1).map(|name| self.b.text(name)));
            parts(node).skip(1).for_each(|name| self.b.add_name(Some(name), Place::Hint(None), Usage::Read));
            return;
        }
        if self.is_broken_enum(node) {
            return;
        }
        if self.is_behind_macro(node, form) {
            return;
        }
        if self.is_product(node) {
            let mut names = Vec::new();
            each_node(node, |part| names.extend(Some(part).filter(|part| part.kind().ends_with("identifier"))));
            for name in names {
                self.b.add_use(name, Place::Bare, Usage::Read);
            }
            return;
        }
        let mut flags = self.front(node);
        if flags.has(Flags::STATIC) || marks::bodiless(flags) {
            flags |= Flags::VARIANT;
        }
        // It can be a class, and then another declaration of that takes its name along.
        if part(node, "type").zip(part(node, "declarator")).is_some_and(|(ty, inner)| self.announced(ty, inner).is_some()) {
            flags |= marks::PICKY;
        }
        let is_alone = node.child_by_field_name("declarator").is_none();
        let is_typed = self.is_typed(node);
        let (mut ty, mut last) = (Builder::unknown(), None);
        let around = std::mem::take(&mut self.entered);
        for (field, part) in fields(node) {
            match field {
                "type" if part.kind().ends_with("_specifier") && has_members(part) => ty = self.class(part, is_alone),
                "type" => ty = self.ty(part),
                "declarator" => last = self.declarator(part, Front { ty, flags, form, from: None, is_typed }),
                "default_value" | "value" => self.initializer(part, last),
                _ => drop(self.node(part)),
            }
        }
        self.leave_head(around);
    }

    /// `enum more { ALL(ENTRY) LAST, NEXT };`, which the grammar of C++ ends at the bracket.
    fn is_broken_enum(&mut self, node: Node) -> bool {
        let Some(ty) = part(node, "type").filter(|ty| ty.kind() == "enum_specifier") else { return false };
        let last = part(ty, "body").and_then(|body| body.child(body.child_count().checked_sub(1)? as u32));
        if !last.is_some_and(|last| last.is_missing()) {
            return false;
        }
        self.ty(ty);
        for each in parts(node).filter(|each| *each != ty) {
            let name = part(each, "declarator").or(Some(each).filter(|_| each.kind() == "identifier")).or_else(|| parts(each).last());
            match name.filter(|name| name.kind() == "identifier" && each.kind() != "parenthesized_declarator" && !has_word(ty, "class")) {
                Some(name) => {
                    let flags = self.marks() | self.membership() | Flags::STATIC;
                    self.b.declare_in(name, DeclKind::Variable, flags, self.outside_of_heads(), of_values(self.b.container()));
                    self.field(each, "value");
                }
                None => self.opaque(each),
            }
        }
        true
    }

    /// Whether `class KIT_API Row;` announces the class `Row`. Nothing in the text says it of `struct KIT_API Row;` if the
    /// macro is defined elsewhere, because a tag can be written like one.
    fn announced(&self, ty: Node, inner: Node) -> Option<bool> {
        let name = part(ty, "name").filter(|name| !self.is_c && has_members(ty) && is_loud(self.b.text(*name)))?;
        if part(ty, "body").is_some() || !inner.kind().ends_with("identifier") || self.is_inside_code() {
            return None;
        }
        let own = Name::new(self.b.text(name));
        let is_tag = [ROOT_PATH, of_values(self.b.container())].iter().any(|around| self.b.has_declared(path_of(*around, own)));
        let is_macro = self.defined.contains_key(&own) || ty.kind() == "class_specifier";
        (!is_tag || is_macro).then_some(is_macro)
    }

    /// Reads the forms in which the grammar takes a macro for the type: `class KIT_API Row;`, `class KIT_API Row {};`, and
    /// `typedef KIT_PLAIN(Row) Plain;` with the name in what it could not read. False for any other one.
    fn is_behind_macro(&mut self, node: Node, form: Form) -> bool {
        let [ty, inner] = ["type", "declarator"].map(|field| node.child_by_field_name(field));
        let (Some(ty), Some(inner)) = (ty, inner) else { return false };
        if let (Some(true), Some(name)) = (self.announced(ty, inner), part(ty, "name")) {
            self.path(name, None, Usage::Read);
            let flags = self.marks() | Flags::VARIANT | self.membership() | marks::BODILESS;
            self.declare_type(inner, DeclKind::Class, flags, (self.outside_of_heads(), of_values(self.b.container())));
            return true;
        }
        let is_empty = |value: Node| value.kind() == "initializer_list" && value.named_child_count() == 0;
        if ty.kind() == "class_specifier" && ty.child_by_field_name("body").is_none() && inner.child_by_field_name("value").is_some_and(is_empty) {
            let [Some(name), Some(own)] = [ty.child_by_field_name("name"), inner.child_by_field_name("declarator")] else { return false };
            let is_it = is_loud(self.b.text(name)) && !has_word(inner, "=") && own.kind().ends_with("identifier");
            if is_it {
                self.path(name, None, Usage::Read);
                let around = (self.outside_of_heads(), of_values(self.b.container()));
                let flags = self.marks() | Flags::VARIANT | self.membership();
                self.declare_type(own, DeclKind::Class, flags, around);
            }
            return is_it;
        }
        let is_macro = is_loud(self.b.text(ty).trim_start_matches("typename").trim_start());
        if form != Form::Alias || inner.kind() != "parenthesized_declarator" || !is_macro {
            return false;
        }
        // The name is broken, or stands in the next node as if it were the type of something.
        let broken = parts(node).last().filter(|last| last.is_error());
        let next = node.next_named_sibling().filter(|next| broken.is_none() && next.named_child_count() == 1);
        let Some(name) = broken.or(next).and_then(first_part).filter(|name| name.kind().ends_with("identifier")) else { return false };
        self.done = self.done.max(next.map_or(0, |next| next.end_byte()));
        self.path(ty, None, Usage::Call(None));
        self.opaque(inner);
        self.declarator(name, Front { ty: Builder::unknown(), flags: self.marks(), form, from: None, is_typed: true });
        true
    }

    /// `iterate(rows) { }` for a macro that is written like a function. The grammar takes it for a variable of a type.
    fn is_bare_call(&mut self, node: Node) -> bool {
        let ty = node.child_by_field_name("type").filter(|ty| ty.kind() == "type_identifier");
        let value = node.child_by_field_name("declarator").filter(|value| value.kind() == "init_declarator");
        let (Some(ty), Some(value)) = (ty, value) else { return false };
        let list = value.child_by_field_name("declarator").filter(|list| list.kind() == "parenthesized_declarator");
        let Some(name) = list.and_then(first_part).filter(|name| name.kind() == "identifier") else { return false };
        self.path(ty, None, Usage::Call(None));
        self.path(name, None, Usage::Read);
        for part in parts(value).filter(|part| Some(*part) != list) {
            self.node(part);
        }
        true
    }

    /// Reads a part of the head of a function that stands before its name, and belongs to the function all the same.
    pub(super) fn in_head<T>(&mut self, part: Node, read: impl FnOnce(&mut Self) -> T) -> T {
        let head = self.b.enter(ScopeKind::Head, self.b.span(part));
        let read = read(self);
        self.b.leave();
        self.heads.push(head);
        read
    }

    /// Reads a function with a body, which can stand apart from its head.
    fn function(&mut self, node: Node, body: Option<Node>) {
        // `Box() : size_(0) {}` outside of any class: the parser has lost the one around it, and what follows is in there too.
        let is_bare = part(node, "declarator").and_then(function_name).is_some_and(|name| name.kind() == "identifier");
        let is_made = is_bare && parts(node).any(|part| part.kind() == "field_initializer_list");
        self.state.is_chosen |= is_made && self.owner.is_none() && !self.is_inside_code();
        let flags = self.front(node);
        let is_typed = self.is_typed(node);
        let ty = part(node, "type").filter(|ty| ty.kind() == "type_identifier" && is_loud(self.b.text(*ty)));
        let given = part(node, "declarator").filter(|list| list.kind() == "parenthesized_declarator");
        // `Box::~Box() KIT_LOCKS(&mutex) {}`: the parser passes over the head, and takes the macro for a type.
        if let (Some(ty), Some(list)) = (ty, given) {
            self.of_call(ty, None, Form::Body);
            self.arguments(list);
            part(node, "body").into_iter().for_each(|body| self.children(body));
            self.leave_head(0);
            return;
        }
        // `void lock() KIT_LOCKS(mutex) {}` in a class: the parser passes over the head, and takes the macro for it.
        let passed = parts(node).find(|part| part.is_error() && part.named_child_count() == 1).and_then(first_part);
        let is_loud = |head: Node| function_name(head).is_some_and(|name| is_loud(self.b.text(name)));
        let passed = passed.filter(|head| head.kind() == "function_declarator" && part(node, "declarator").is_some_and(is_loud));
        let around = (self.this, std::mem::take(&mut self.entered));
        self.heads.clear();
        let mut ty = Builder::unknown();
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("type", _) if has_members(part) => ty = self.ty(part),
                ("type", _) => ty = self.in_head(part, |cpp| cpp.ty(part)),
                ("declarator", _) if passed.is_some() => self.macro_behind(part),
                ("declarator", _) => {
                    self.declarator(part, Front { ty, flags, form: Form::Body, from: None, is_typed });
                    self.end_head(body.unwrap_or(node));
                    self.this = self.object().or(around.0);
                }
                _ if let Some(head) = passed.filter(|_| part.is_error()) => {
                    self.declarator(head, Front { ty, flags, form: Form::Body, from: None, is_typed: true });
                    self.end_head(node);
                }
                (_, "field_initializer_list") => self.children(part),
                // Its names stand beside the parameters.
                ("body", "compound_statement") => self.children(part),
                // `int add(first, second) int first; int second; {}` writes each name in the brackets first.
                (_, "declaration") => {
                    let (first, start) = (self.b.facts.decls.len(), self.b.span(node).start);
                    self.node(part);
                    self.b.facts.decls.as_mut_slice()[first..].iter_mut().for_each(|own| own.visible_from = start);
                }
                _ => drop(self.node(part)),
            }
        }
        if let Some(body) = body {
            let mut between = node.next_named_sibling();
            while let Some(part) = between.filter(|part| part.end_byte() <= body.start_byte()) {
                self.node(part);
                between = part.next_named_sibling();
            }
            if let Some(behind) = between.filter(|part| *part != body).and_then(|around| part(around, "declarator")) {
                self.macro_behind(behind);
            }
            self.children(body);
            self.done = body.end_byte();
        }
        self.this = around.0;
        self.leave_head(around.1);
    }

    /// Reads a macro with arguments behind the head of a function, which the grammar takes for a head.
    fn macro_behind(&mut self, node: Node) {
        if let Some(name) = function_name(node) {
            self.path(name, None, Usage::Call(None));
            part(node, "parameters").into_iter().for_each(|list| self.arguments(list));
        }
    }

    /// `class KIT_API Row { .. };` with a macro in it that ends no line: then the grammar takes it for a function.
    fn class_apart(&mut self, node: Node) -> Option<()> {
        let ty = part(node, "type").filter(|ty| has_members(*ty) && part(*ty, "body").is_none())?;
        let (word, name) = (part(ty, "name")?, part(node, "declarator").filter(|name| name.kind() == "identifier")?);
        let body = part(node, "body").filter(|_| is_loud(self.b.text(word)))?;
        self.path(word, None, Usage::Read);
        let around = (self.outside_of_heads(), of_values(self.b.container()));
        let flags = self.marks() | Flags::VARIANT | self.membership();
        let own = self.declare_type(name, DeclKind::Class, flags, around)?;
        let path = self.b.facts.decls[own].path;
        self.class_body(body, path, Some(own), around);
        Some(())
    }

    /// The type of `this` in a function that stands outside of its class. It is known by the name in front of the function.
    pub(super) fn object(&self) -> Option<TermId> {
        let mut scopes = self.b.facts.scopes_from(self.b.scope()).take(self.entered);
        scopes.find_map(|(_, scope)| match scope.opening {
            Some(Opening::MembersOf(of)) => Some(of),
            _ => None,
        })
    }

    /// `using Near = kit::Box;` and `namespace near = kit::inner;`
    fn alias(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let is_space = node.kind() == "namespace_alias_definition";
        let front = Front { ty: Builder::unknown(), flags: self.marks(), form: Form::Alias, from: None, is_typed: true };
        let mut decl = None;
        for part in parts(node) {
            let ty = match part.kind() {
                _ if part == name => {
                    decl = self.declarator(name, front);
                    continue;
                }
                "nested_namespace_specifier" | "namespace_identifier" if is_space => self.space(part),
                _ => self.ty(part),
            };
            if let (Some(decl), true) = (decl, ty != Builder::unknown()) {
                self.b.facts.decls[decl].typing = Typing::Written(ty);
            }
        }
    }

    /// The namespace that a path names.
    fn space(&mut self, node: Node) -> TermId {
        let mut of = None;
        for name in names_in(node) {
            of = Some(self.path(name, of, Usage::Qualifier));
        }
        of.unwrap_or(Builder::unknown())
    }

    fn template(&mut self, node: Node) {
        self.b.enter(ScopeKind::Head, self.b.span(node));
        let function = parts(node).last().filter(|part| matches!(part.kind(), "declaration" | "function_definition"));
        for (field, each) in fields(node) {
            if field == "parameters" {
                parts(each).for_each(|parameter| self.template_parameter(parameter));
                let asked: String = self.b.text(each).split_whitespace().collect();
                let is_asked = ["enable_if", "void_t<", "requires"].iter().any(|word| asked.to_lowercase().contains(word));
                // `template <Row T> void fill(T by);` with a concept in place of `class`.
                let named = parts(each).filter(|own| own.kind() == "parameter_declaration").filter_map(|own| part(own, "declarator"));
                let named: Vec<_> = named.map(|name| self.b.text(name)).collect();
                // Between `<` and `>` it can be a number as well.
                let mut open: Vec<_> = function.and_then(|function| part(function, "declarator")).filter(|_| !named.is_empty()).into_iter().collect();
                let mut is_concept = false;
                while let Some(next) = open.pop() {
                    is_concept |= next.kind() == "type_identifier" && named.contains(&self.b.text(next));
                    open.extend(parts(next).filter(|inner| inner.kind() != "template_argument_list"));
                }
                self.is_concept = is_concept;
                self.asked = if function.is_some() && (is_asked || is_concept) { asked } else { String::new() };
            } else if each.kind() == "requires_clause" && function.is_some() {
                self.asked.push_str(self.b.text(each));
                self.is_concept = true;
                self.node(each);
            } else {
                self.node(each);
            }
        }
        self.asked.clear();
        self.is_concept = false;
        self.b.leave();
    }

    pub(super) fn template_parameter(&mut self, node: Node) {
        if !node.kind().contains("type_parameter") && node.kind() != "template_template_parameter_declaration" {
            let (mut ty, kind) = (Builder::unknown(), node.kind());
            for (field, part) in fields(node) {
                match field {
                    "type" => ty = self.ty(part),
                    "declarator" if kind.ends_with("parameter_declaration") && !part.kind().starts_with("abstract_") => {
                        self.declarator(part, Front { ty, flags: Flags::LOCAL.into(), form: Form::Parameter, from: None, is_typed: true });
                    }
                    _ => drop(self.node(part)),
                }
            }
            return;
        }
        for (field, part) in fields(node) {
            match part.kind() {
                "type_identifier" if field != "default_type" => {
                    let decl = self.b.declare(part, DeclKind::Type, Flags::TYPE_PARAMETER | Flags::UNLISTED);
                    self.b.facts.decls[decl].meaning = Meaning::ANY;
                }
                "template_parameter_list" => {
                    self.b.enter(ScopeKind::Head, self.b.span(part));
                    parts(part).for_each(|parameter| self.template_parameter(parameter));
                    self.b.leave();
                }
                _ if field == "default_type" => drop(self.ty(part)),
                kind if kind.contains("type_parameter") => self.template_parameter(part),
                _ => drop(self.node(part)),
            }
        }
    }

    /// A friend belongs to the namespace around the class, and a class only mentions it.
    fn friend(&mut self, node: Node) {
        let around = self.owner.take();
        for part in parts(node) {
            match part.kind() {
                "declaration" | "function_definition" => {
                    // It sees the names of the class, and other code finds it beside the class.
                    self.friend_of = Some(self.space_around());
                    self.node(part);
                    self.friend_of = None;
                }
                _ => drop(self.ty(part)),
            }
        }
        self.owner = around;
    }

    /// The namespace around the current place, and what it is known by.
    pub(super) fn space_around(&self) -> (ScopeId, TypePath) {
        let mut scopes = self.b.facts.scopes_from(self.b.scope());
        let outside = scopes.find(|(_, scope)| matches!(scope.kind, ScopeKind::Module | ScopeKind::Namespace));
        outside.map_or((Builder::module_scope(), ROOT_PATH), |(id, scope)| (id, of_values(scope.container)))
    }

    /// Reads a statement with names of its own. False for any other node.
    pub(super) fn statement(&mut self, node: Node) -> bool {
        match node.kind() {
            "catch_clause" | "compound_statement" | "do_statement" | "for_statement" | "if_statement"
            | "switch_statement" | "while_statement" => {
                self.b.enter(ScopeKind::Block, self.b.span(node));
                for part in parts(node) {
                    if part.kind() == "parameter_list" {
                        self.parameters(part);
                    } else {
                        self.node(part);
                    }
                }
                self.b.leave();
            }
            "for_range_loop" => self.range_loop(node),
            "expression_statement" if self.function_pointer(node).is_some() => {}
            "labeled_statement" => {
                for (field, part) in fields(node) {
                    if field == "label" {
                        self.b.declare(part, DeclKind::Label, Flags::default());
                    } else {
                        self.node(part);
                    }
                }
            }
            "goto_statement" => {
                let label = node.child_by_field_name("label");
                let is_own = label.is_some_and(|label| self.labels.contains(self.b.text(label)));
                self.b.add_name(label, if is_own { Place::Hint(None) } else { Place::Label }, Usage::Read);
            }
            _ => return false,
        }
        true
    }

    /// `Row (*make)() = other;`, which the grammar takes for calls.
    fn function_pointer(&mut self, node: Node) -> Option<()> {
        let whole = first_part(node)?;
        let is_set = whole.kind() == "assignment_expression";
        let outer = if is_set { whole.child_by_field_name("left")? } else { whole };
        let inner = Some(outer).filter(|outer| outer.kind() == "call_expression").and_then(|outer| part(outer, "function"))?;
        let ty = Some(inner).filter(|inner| inner.kind() == "call_expression").and_then(|inner| part(inner, "function"))?;
        let star = part(inner, "arguments").filter(|list| list.named_child_count() == 1).and_then(first_part)?;
        let name = Some(star).filter(|star| star.kind() == "pointer_expression" && has_word(*star, "*"))?;
        let name = part(name, "argument").filter(|name| name.kind() == "identifier")?;
        let ty = self.ty(ty);
        let results = self.b.list(&[ty]);
        let signature = self.b.facts.signatures.push(Signature { results, ..Signature::default() });
        let ty = self.b.term(Term::Function(signature));
        let front = Front { ty, flags: Properties::default(), form: Form::Variable, from: None, is_typed: true };
        let decl = self.declarator(name, front);
        for given in part(outer, "arguments").into_iter().flat_map(parts) {
            self.ty(given);
        }
        if let Some(value) = part(whole, "right").filter(|_| is_set) {
            self.initializer(value, decl);
        }
        Some(())
    }

    fn range_loop(&mut self, node: Node) {
        self.b.enter(ScopeKind::Block, self.b.span(node));
        let from = node.child_by_field_name("right").map(|right| self.b.span(right).end);
        let (mut ty, mut decl) = (Builder::unknown(), None);
        for (field, part) in fields(node) {
            match field {
                "type" => ty = self.ty(part),
                "declarator" => {
                    let flags = self.front(node);
                    decl = self.declarator(part, Front { ty, flags, form: Form::Variable, from, is_typed: true });
                }
                "right" => {
                    let of = self.node(part);
                    let each = self.b.term(Term::Element { of, part: Part::Each });
                    if let Some(decl) = decl.filter(|_| ty == Builder::unknown()) {
                        self.b.facts.decls[decl].typing = Typing::Value(each);
                    }
                    self.bind(each);
                }
                _ => drop(self.node(part)),
            }
        }
        self.b.leave();
    }
}

fn has_members(node: Node) -> bool {
    matches!(node.kind(), "class_specifier" | "struct_specifier" | "union_specifier")
}

fn part<'t>(of: Node<'t>, field: &str) -> Option<Node<'t>> {
    of.child_by_field_name(field)
}
