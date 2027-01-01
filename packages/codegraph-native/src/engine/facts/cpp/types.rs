//! Written types, and the classes and enums that stand where one does.

use super::*;

impl Cpp<'_, '_> {
    /// Reads a written type.
    pub(super) fn ty(&mut self, node: Node) -> TermId {
        match node.kind() {
            "primitive_type" => {
                let name = self.b.text(node).to_string();
                self.built_in(&name)
            }
            // `unsigned size_type` has a word that can be a name.
            "sized_type_specifier" => {
                self.children(node);
                let mut words: Vec<_> = self.b.text(node).split_whitespace().filter(|word| !matches!(*word, "int" | "signed")).collect();
                words.sort_unstable();
                let name = if words.is_empty() { "int".into() } else { words.concat() };
                self.built_in(&name)
            }
            "class_specifier" | "struct_specifier" | "union_specifier" => self.class(node, false),
            "enum_specifier" => self.enumeration(node),
            "decltype" => {
                let value = self.content(node);
                self.b.term(Term::TypeOf(value))
            }
            "placeholder_type_specifier" => {
                self.children(node);
                Builder::unknown()
            }
            // `KIT_API(int)` stands for the type in it.
            "macro_type_specifier" => {
                let name = node.child_by_field_name("name");
                name.map(|name| self.b.add_use(name, Place::Bare, Usage::Call(None)));
                node.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty))
            }
            "type_descriptor" => {
                let (mut ty, mut around) = (Builder::unknown(), None);
                for (field, part) in fields(node) {
                    match field {
                        "type" => ty = self.ty(part),
                        "declarator" => around = Some(part),
                        _ => drop(self.node(part)),
                    }
                }
                around.map_or(ty, |around| self.nameless(around, ty))
            }
            "trailing_return_type" => self.content(node),
            "identifier" | "type_identifier" | "qualified_identifier" | "template_type" | "dependent_type"
            | "dependent_name" => self.path(node, None, Usage::Type),
            _ => self.node(node),
        }
    }

    /// A type of the language itself.
    pub(super) fn built_in(&mut self, name: &str) -> TermId {
        if let Some(term) = self.built_in.get(name) {
            return *term;
        }
        let known = self.b.name(name);
        let term = self.b.term(Term::BuiltIn(known));
        self.built_in.insert(name.into(), term);
        term
    }

    /// A value of such a type.
    pub(super) fn value_of(&mut self, name: &'static str) -> TermId {
        let ty = self.built_in(name);
        *self.values.entry(name).or_insert_with(|| self.b.term(Term::Cast(ty)))
    }

    /// `*`, `[3]` and `(*)(int)` behind a type in a place without a name.
    pub(super) fn nameless(&mut self, node: Node, of: TermId) -> TermId {
        let (mut inner, mut ty) = (None, of);
        match node.kind() {
            "abstract_pointer_declarator" => ty = self.b.term(Term::Pointer(of)),
            "abstract_array_declarator" => ty = self.b.term(Term::Sequence(of)),
            "abstract_function_declarator" => {
                let results = self.b.list(&[of]);
                let signature = self.b.facts.signatures.push(Signature { results, max_args: None, ..Signature::default() });
                ty = self.b.term(Term::Function(signature));
            }
            _ => {}
        }
        for (field, part) in fields(node) {
            let is_inner = field == "declarator" || part.kind().starts_with("abstract_");
            match part.kind() {
                _ if is_inner => inner = Some(self.nameless(part, ty)),
                "parameter_list" => {
                    self.b.enter(ScopeKind::Function, self.b.span(part));
                    let scope = self.b.scope();
                    self.b.facts.scopes[scope].opening = None;
                    self.parameters(part);
                    self.b.leave();
                }
                _ => drop(self.node(part)),
            }
        }
        inner.unwrap_or(ty)
    }

    /// A name with everything that stands before it: `kit::Box<int>::size`. `of` is what the first name is looked for in.
    pub(super) fn path(&mut self, node: Node, of: Option<TermId>, usage: Usage) -> TermId {
        match node.kind() {
            "qualified_identifier" => {
                let of = match node.child_by_field_name("scope") {
                    Some(scope) => self.path(scope, of, Usage::Qualifier),
                    None => of.unwrap_or_else(|| self.b.term(Term::Space(ROOT_PATH))),
                };
                node.child_by_field_name("name").map_or(of, |name| self.path(name, Some(of), usage))
            }
            "template_type" | "template_function" | "template_method" => {
                let arguments = node.child_by_field_name("arguments");
                let base = node.child_by_field_name("name").map_or(Builder::unknown(), |name| self.path(name, of, usage));
                self.applied(arguments, base)
            }
            "dependent_type" | "dependent_name" => {
                first_part(node).map_or(Builder::unknown(), |inner| self.path(inner, of, usage))
            }
            // The name behind `~` is the one of the type.
            "destructor_name" => {
                let term = first_part(node).map(|name| self.path(name, None, Usage::Type));
                term.map_or(Builder::unknown(), |_| Builder::unknown())
            }
            "identifier" | "field_identifier" | "namespace_identifier" | "operator_name" | "type_identifier" => {
                self.b.name_term(node, of.map_or(Place::Bare, Place::Member), usage)
            }
            _ => self.node(node),
        }
    }

    /// Where a type without anything around it is declared, and the path of what holds it. A class of C holds no types.
    fn holder(&self) -> (ScopeId, TypePath) {
        if let Some(outside) = self.owner.filter(|_| self.is_c) {
            return outside;
        }
        (self.outside_of_heads(), of_values(self.b.container()))
    }

    /// The flag of what stands directly in a class, behind the head of a template or not.
    pub(super) fn membership(&self) -> Flags {
        let scope = self.outside_of_heads();
        if self.b.facts.scopes[scope].kind == ScopeKind::Type {
            Flags::MEMBER
        } else {
            Flags::default()
        }
    }

    fn type_membership(&self) -> Flags {
        if self.is_c { Flags::default() } else { self.membership() }
    }

    /// Reads a class, or a mention of one. `struct row;` alone says that there is one.
    pub(super) fn class(&mut self, node: Node, is_alone: bool) -> TermId {
        let (name, body) = (node.child_by_field_name("name"), node.child_by_field_name("body"));
        if body.is_none() && !is_alone {
            let mut term = Builder::unknown();
            for (field, part) in fields(node) {
                if field == "name" {
                    term = self.tag(part);
                } else {
                    self.node(part);
                }
            }
            return term;
        }
        let (scope, container) = self.holder();
        let (mut path, mut decl) = (None, None);
        let head = self.b.open(ScopeKind::Head, self.b.span(node));
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("name", _) => {
                    let mut flags = self.marks() | self.type_membership() | Flags::VARIANT;
                    if body.is_none() {
                        flags |= marks::BODILESS;
                    }
                    let own = self.declare_type(part, DeclKind::Class, flags, (scope, container));
                    path = own.map(|own| self.b.facts.decls[own].path);
                    self.b.facts.scopes[head].decl = own;
                    decl = own;
                }
                (_, "base_class_clause") => {
                    let own = *path.get_or_insert_with(|| self.b.unnamed_path());
                    self.bases(part, own);
                }
                ("body", _) => {
                    let own = match (path, name) {
                        (Some(path), _) => path,
                        // The members of `union { int first; };` belong to what is around it.
                        (None, None) if is_alone && self.owner.is_some() => of_values(self.b.container()),
                        _ => self.b.unnamed_path(),
                    };
                    path = Some(own);
                    self.class_body(part, own, decl, (scope, container));
                }
                _ => drop(self.node(part)),
            }
        }
        path.map_or(Builder::unknown(), |class| self.own(class, decl.is_some()))
    }

    /// The term for a class by its path. Without a name nobody finds a declaration for it.
    fn own(&mut self, class: TypePath, has_name: bool) -> TermId {
        self.b.term(if has_name { Term::This { class, instance: false } } else { Term::Inline(class) })
    }

    fn bases(&mut self, clause: Node, path: TypePath) {
        for part in parts(clause) {
            if matches!(part.kind(), "access_specifier" | "attribute_declaration") {
                self.node(part);
                continue;
            }
            let term = self.ty(part);
            self.b.base(path, BaseKind::Extends, term, Some(self.b.span(part)));
        }
    }

    pub(super) fn class_body(&mut self, body: Node, path: TypePath, decl: Option<DeclId>, outside: (ScopeId, TypePath)) {
        let scope = self.b.enter(ScopeKind::Type, self.b.span(body));
        self.b.enter_container(path);
        let own = self.own(path, decl.is_some());
        let facts = &mut self.b.facts.scopes[scope];
        (facts.decl, facts.opening) = (decl, Some(Opening::MembersOf(own)));
        let outside = self.owner.filter(|_| self.is_c).unwrap_or(outside);
        let around = (self.this.replace(own), self.owner.replace(outside), std::mem::take(&mut self.given));
        let first = self.b.facts.decls.len();
        self.children(body);
        // `KIT_MOCK(int, size, ())` beside `int size(int);` makes another function of the name.
        let given = std::mem::replace(&mut self.given, around.2);
        for own in self.b.facts.decls.as_mut_slice()[first..].iter_mut().filter(|own| !given.is_empty() && own.container == path) {
            if own.kind == DeclKind::Function && given.contains(&own.name) {
                own.flags |= marks::PICKY;
            }
        }
        (self.this, self.owner) = (around.0, around.1);
        self.b.leave_container();
        self.b.leave();
    }

    /// The name behind `struct`, `union` or `enum`. In C a variable or a `typedef` of the name is something else.
    fn tag(&mut self, name: Node) -> TermId {
        // In C++ only a local that is no type takes the place of the class.
        let is_other = |decl: &Decl| !matches!(decl.kind, DeclKind::Class | DeclKind::Enum) && !decl.flags.has(Flags::ALIAS) && !decl.flags.has(Flags::TYPE_PARAMETER);
        let own = self.b.name(self.b.text(name));
        let known = self.b.declaring_scope(self.b.text(name)).map(|scope| self.b.meant(scope, own));
        let scope = self.b.enter(ScopeKind::Block, self.b.span(name));
        if !self.is_c && !known.and_then(|(own, _)| own).is_some_and(|own| is_other(&self.b.facts.decls[own])) {
            let term = self.path(name, None, Usage::Type);
            self.b.leave();
            return term;
        }
        let tags = self.b.term(Term::Space(TAGS));
        self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(tags));
        let term = self.path(name, None, Usage::Type);
        self.b.leave();
        term
    }

    /// Declares a class or an enum by its name: `Box`, `kit::Box`, or `Box<int>`, which is another one than `Box`.
    pub(super) fn declare_type(
        &mut self,
        name: Node,
        kind: DeclKind,
        mut flags: Properties,
        (scope, mut container): (ScopeId, TypePath),
    ) -> Option<DeclId> {
        let (mut name, mut of) = (name, None);
        while name.kind() == "qualified_identifier" {
            if let Some(around) = name.child_by_field_name("scope") {
                container = path_of(container, self.name_of(around));
                of = Some(self.path(around, of, Usage::Qualifier));
                flags |= Flags::MEMBER | marks::OUTSIDE;
            }
            name = name.child_by_field_name("name")?;
        }
        let own = if name.kind() == "template_type" { name.child_by_field_name("name")? } else { name };
        if !matches!(own.kind(), "type_identifier" | "identifier") {
            self.node(name);
            return None;
        }
        // `struct Row #ifndef KIT_SMALL : Base`: the parser takes the word of the directive for the name.
        let line = self.b.source[..own.start_byte()].rsplit('\n').next().unwrap_or_default();
        if line.trim_start().starts_with('#') {
            return None;
        }
        // The code says by the arguments which one it means, so its members know it by them as well.
        let known: String = self.b.text(name).split_whitespace().collect();
        let known = self.b.name_as(&known, self.b.text(own));
        let decl = self.b.declare_at(own, known, kind, flags, scope, container);
        self.until(decl);
        let plain = self.b.name(self.b.text(own));
        let facts = &mut self.b.facts.decls[decl];
        let is_local = facts.flags.has(Flags::LOCAL);
        (facts.name, facts.meaning) = (plain, if is_local { Meaning::ANY } else { Meaning::VALUE | Meaning::TYPE | Meaning::NAMESPACE });
        if own != name {
            facts.flags |= marks::SPECIAL;
        }
        // In a function another one of the name counts up to here.
        if is_local {
            facts.visible_from = facts.span.end;
        }
        if let Some(arguments) = name.child_by_field_name("arguments") {
            self.children(arguments);
        }
        Some(decl)
    }

    /// The name that a part of a path in front of a declaration is known by. Its arguments belong to it if no template
    /// around names them: `int Box<int>::size() {}`.
    pub(super) fn name_of(&mut self, node: Node) -> Name {
        let name = node.child_by_field_name("name").filter(|_| node.kind().starts_with("template_"));
        let has_head = self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Head || self.entered > 0;
        match name {
            Some(name) if has_head => Name::new(self.b.text(name)),
            _ => Name::new(&self.b.text(node).split_whitespace().collect::<String>()),
        }
    }

    /// Reads an enum. Its names belong to what is around it, unless it says `enum class`.
    pub(super) fn enumeration(&mut self, node: Node) -> TermId {
        let (body, is_closed) = (node.child_by_field_name("body"), has_word(node, "class") || has_word(node, "struct"));
        let around = self.holder();
        let mut term = Builder::unknown();
        let mut own = None;
        for (field, part) in fields(node) {
            match field {
                "name" if body.is_none() && !is_closed => term = self.tag(part),
                "name" => {
                    let bodiless = if body.is_none() { marks::BODILESS.into() } else { Properties::default() };
                    let flags = self.marks() | self.type_membership() | Flags::VARIANT | bodiless;
                    own = self.declare_type(part, DeclKind::Enum, flags, around);
                }
                "base" => drop(self.ty(part)),
                "body" => {
                    let path = own.map(|own| of_values(self.b.facts.decls[own].path));
                    if let Some(own) = own {
                        let class = self.b.facts.decls[own].path;
                        term = self.b.term(Term::This { class, instance: false });
                    }
                    self.enumerators(part, path.filter(|_| is_closed), around, term);
                }
                _ => drop(self.node(part)),
            }
        }
        term
    }

    fn enumerators(&mut self, body: Node, path: Option<TypePath>, around: (ScopeId, TypePath), ty: TermId) {
        let (mut holder, mut flags) = (around, Properties::from(self.type_membership()));
        if let Some(path) = path {
            let scope = self.b.enter(ScopeKind::Type, self.b.span(body));
            self.b.enter_value(path);
            let own = self.b.term(Term::This { class: path, instance: false });
            self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(own));
            (holder, flags) = ((scope, path), Flags::MEMBER.into());
        }
        let around = self.listed.replace((holder, flags, ty));
        parts(body).for_each(|part| self.enumerator(part));
        self.listed = around;
        if path.is_some() {
            self.b.leave_container();
            self.b.leave();
        }
    }
    /// Declares a name of an enum, which can also stand in an arm of an `#if` in there.
    pub(super) fn enumerator(&mut self, part: Node) {
        let text = self.b.source;
        // `KIT_COLORS(ENTRY)` with a macro that makes the names, and `LAST` behind it without a comma.
        let last = parts(part).last().filter(|last| part.is_error() && text[..last.start_byte()].trim_end().ends_with(')'));
        let name = last.or(part.child_by_field_name("name").filter(|_| part.kind() == "enumerator"));
        let (Some(name), Some((holder, flags, ty))) = (name, self.listed) else {
            self.node(part);
            return;
        };
        parts(part).filter(|word| part.is_error() && *word != name).for_each(|word| self.loose(word));
        if text[name.end_byte()..].trim_start().starts_with('(') {
            self.b.add_use(name, Place::Bare, Usage::Call(None));
            return;
        }
        let decl = self.b.declare_in(name, DeclKind::Variable, self.marks() | flags | Flags::STATIC, holder.0, holder.1);
        self.b.facts.decls[decl].typing = Typing::Written(ty);
        if self.b.facts.decls[decl].flags.has(Flags::LOCAL) {
            self.b.facts.decls[decl].visible_from = self.b.span(name).end;
        }
        self.until(decl);
        self.field(part, "value");
    }
}
