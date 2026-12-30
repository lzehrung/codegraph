//! Modules as values: `require`, `import()`, and what a module exports without a clause that names it.
//!
//! Only what the syntax proves counts. Everything else leaves the names of the module open: a computed export, a value
//! that is set twice, the object of all exports in the hands of other code.

use super::*;

/// What stands on the left of an assignment that exports something.
enum Published<'t> {
    /// `module.exports = value`, with both tokens.
    Whole(Node<'t>, Node<'t>),
    /// `exports.name = value`, with the object before the dot.
    Name(Node<'t>, TermId),
}

impl Ecma<'_, '_> {
    /// The specifier of `require("./other")` or `import("./other")`, and whether it is `require`.
    fn loaded(&self, node: Node) -> Option<(Box<str>, bool)> {
        if node.kind() != "call_expression" {
            return None;
        }
        let function = node.child_by_field_name("function")?;
        let by_require = match self.b.text(function) {
            // One that the code declares loads whatever it was written for.
            "require" if self.b.declaring_scope("require").is_none_or(|scope| self.loaders.contains(&scope)) => true,
            "import" => false,
            _ => return None,
        };
        let first = node.child_by_field_name("arguments").and_then(first_part)?;
        quoted(first).map(|_| (self.string(first), by_require))
    }

    /// `createRequire(import.meta.url)`, which gives the loader of this file.
    pub(super) fn is_own_loader(&self, value: Node) -> bool {
        let function = value.child_by_field_name("function").map_or("", |function| self.b.text(function));
        let start = value.child_by_field_name("arguments").and_then(first_part).map(|first| self.b.text(first));
        function.ends_with("createRequire") && matches!(start, Some("import.meta.url" | "__filename"))
    }

    /// Forgets what `require` loads in a file that declares the name itself, behind a call of it.
    pub(super) fn settle_loads(&mut self) {
        let Some(name) = self.b.known("require") else { return };
        let facts = &mut self.b.facts;
        let own = facts.decls.iter().filter(|(_, decl)| decl.name == name && !self.loaders.contains(&decl.scope));
        let own: Vec<_> = own.map(|(_, decl)| (decl.scope, decl.span.start)).collect();
        let is_behind = |start: u32, scope| own.iter().any(|(own, at)| *own == scope && *at > start);
        let is_late = |each: &Use| {
            let mut around = facts.scopes_from(each.scope);
            each.name == name && around.any(|(scope, _)| is_behind(each.span.start, scope))
        };
        if own.is_empty() || !facts.uses.iter().any(|(_, each)| is_late(each)) {
            return;
        }
        for import in facts.imports.as_mut_slice() {
            import.is_rebound |= import.by_require();
        }
        let (imports, Details { terms, uses, .. }) = (&facts.imports, &mut *facts.details);
        for term in terms.as_mut_slice() {
            if matches!(term, Term::Loaded(import) if imports[*import].by_require()) {
                *term = Term::Unknown;
            }
        }
        let is_lost =
            |each: &&mut Use| matches!(each.place, Place::Address(Some(import)) if imports[import].by_require());
        uses.as_mut_slice().iter_mut().filter(is_lost).for_each(|each| each.place = Place::Unplaced);
    }

    /// `require("./other")` and `require("./other").name`: the specifier, the call, and the name.
    fn required<'t>(&self, node: Node<'t>) -> Option<(Box<str>, Node<'t>, Option<Node<'t>>)> {
        let is_read = node.kind() == "member_expression";
        let call = if is_read { node.child_by_field_name("object")? } else { node };
        let name = if is_read { Some(node.child_by_field_name("property")?) } else { None };
        let (from, by_require) = self.loaded(call)?;
        (by_require && name.is_none_or(|name| name.kind() == "property_identifier")).then_some((from, call, name))
    }

    /// The module that a call loads, for its term. Nobody has it if that is all that a statement does.
    pub(super) fn load_of(&mut self, node: Node) -> Option<ImportId> {
        let (from, by_require) = self.loaded(node)?;
        self.note_module(by_require);
        let way = if by_require { Way::Require } else { Way::Plain };
        let form = Form { way, ..Form::clause(false) };
        let import = self.load(from, ImportKind::Dynamic, form);
        self.address(node.child_by_field_name("arguments").and_then(first_part), Some(import));
        let around = std::iter::successors(node.parent(), Node::parent);
        let mut around = around.filter(|each| !matches!(each.kind(), "await_expression" | "unary_expression"));
        around.next().is_none_or(|each| each.kind() != "expression_statement").then_some(import)
    }

    /// Whether a name behind the node is a type: `import("./other").Name` in a written type.
    pub(super) fn is_type_import(&self, node: Node) -> bool {
        let around = self.loaded(node).and_then(|_| Self::type_around(node));
        around.is_some_and(|around| around.kind() != "type_query")
    }

    /// The written type around an `import()`: `import("./other").Name`, `typeof import("./other")`.
    pub(super) fn type_around(node: Node) -> Option<Node> {
        const TYPES: [&str; 9] = [
            "as_expression",
            "constraint",
            "implements_clause",
            "index_type_query",
            "mapped_type_clause",
            "satisfies_expression",
            "type_alias_declaration",
            "type_arguments",
            "type_query",
        ];
        let mut inner = node;
        let mut around = node.parent()?;
        while around.kind() == "member_expression" {
            (inner, around) = (around, around.parent()?);
        }
        let kind = around.kind();
        let is_type = kind.ends_with("_type") || kind.ends_with("type_annotation") || TYPES.contains(&kind);
        // `import("./other") as Type`
        let is_value = kind.ends_with("s_expression") && first_part(around) == Some(inner);
        (is_type && !is_value).then_some(around)
    }

    /// A JavaScript file with a CommonJS statement at its top is a module, whose names are its own. One that only looks
    /// for `module` in a condition can be a script as well.
    fn note_module(&mut self, by_require: bool) {
        let is_top = self.is_statement && self.b.scope() == Builder::module_scope();
        self.b.facts.is_module |= by_require && is_top && self.b.facts.language == Language::JavaScript;
    }

    /// `const kit = require("./kit")`, `const { a: b } = require("./kit")` and `const a = require("./kit").a` bind a name
    /// like an import does. False for a declaration of any other form.
    pub(super) fn bind_required(&mut self, node: Node, scope: ScopeId) -> bool {
        let field = |name| node.child_by_field_name(name);
        let (Some(pattern), Some(value), None) = (field("name"), field("value"), field("type")) else { return false };
        let Some((from, call, name)) = self.required(value) else { return false };
        let form = Form::require(scope);
        let import = match (pattern.kind(), name) {
            ("identifier", None) => self.bind(&from, ImportKind::Whole, None, pattern, form),
            ("identifier", Some(name)) => {
                let kind = ImportKind::Named(self.b.spelled(name).1);
                let import = self.bind(&from, kind, None, pattern, form);
                self.b.facts.imports[import].imported_span = Some(self.b.span(name));
                import
            }
            ("object_pattern", None) => {
                let source = self.b.term(Term::Unknown);
                let (mut known, mut is_whole) = (None, false);
                for part in parts(pattern) {
                    let taken = match part.kind() {
                        "shorthand_property_identifier_pattern" => Some((part, part)),
                        "pair_pattern" => {
                            let local = part.child_by_field_name("value").filter(|value| value.kind() == "identifier");
                            part.child_by_field_name("key").and_then(key_name).zip(local)
                        }
                        _ => None,
                    };
                    if let Some((name, local)) = taken {
                        let kind = ImportKind::Named(self.b.spelled(name).1);
                        known = Some(self.bind(&from, kind, Some(name), local, form));
                    } else {
                        is_whole = true;
                        self.pattern(part, source, Some(Binding { flags: Flags::default(), scope }));
                    }
                }
                let known = known.filter(|_| !is_whole);
                let import = known.unwrap_or_else(|| self.load(from, ImportKind::Dynamic, form));
                self.b.facts.terms[source] = Term::Loaded(import);
                import
            }
            _ => return false,
        };
        self.note_module(true);
        self.b.add_name(call.child_by_field_name("function"), Place::Bare, Usage::Read);
        self.address(call.child_by_field_name("arguments").and_then(first_part), Some(import));
        self.b.add_name(name, Place::Import(import), Usage::Either);
        true
    }

    /// Whether the node is the object that holds the exports of the module: `exports` or `module.exports`.
    pub(super) fn is_exports(&self, node: Node) -> bool {
        // Every name of a file comes here, and the text rules out nearly all of them.
        if !self.b.text(node).ends_with("exports") {
            return false;
        }
        // The function that holds a module for several loaders gets both from the code around it.
        let is_given = |scope| scope != Builder::module_scope() && self.loaders.contains(&scope);
        let is_free = |node: Node, name: &str| {
            let is_named = node.kind() == "identifier" && self.b.text(node) == name;
            is_named && self.b.declaring_scope(name).is_none_or(is_given)
        };
        let object = node.child_by_field_name("object").filter(|_| node.kind() == "member_expression");
        match object.zip(node.child_by_field_name("property")) {
            Some((object, name)) => is_free(object, "module") && self.b.text(name) == "exports",
            None => is_free(node, "exports"),
        }
    }

    /// Reads that object where code goes on to one of its names.
    pub(super) fn exports_object(&mut self, node: Node) -> TermId {
        let object = node.child_by_field_name("object");
        self.b.add_use(object.unwrap_or(node), Place::Bare, Usage::Read);
        if object.is_some() {
            let name = node.child_by_field_name("property");
            self.b.add_name(name, Place::Excluded(Exclusion::LoaderOption), Usage::Read);
        }
        self.b.term(Term::Exports)
    }

    fn published<'t>(&mut self, left: Node<'t>) -> Option<Published<'t>> {
        let object = left.child_by_field_name("object")?;
        if self.is_exports(left) {
            self.b.add_use(object, Place::Bare, Usage::Read);
            return left.child_by_field_name("property").map(|exports| Published::Whole(object, exports));
        }
        if !self.is_exports(object) {
            return None;
        }
        let object = self.exports_object(object);
        let name = match left.kind() {
            "member_expression" => left.child_by_field_name("property"),
            _ => left.child_by_field_name("index").filter(|index| quoted(*index).is_some()),
        };
        name.map(|name| Published::Name(name, object))
    }

    pub(super) fn assignment(&mut self, node: Node) -> TermId {
        let field = |name| node.child_by_field_name(name);
        let (Some(left), Some(right)) = (field("left"), field("right")) else { return Builder::unknown() };
        if self.used_variable(node, left, right) {
            return Builder::unknown();
        }
        let start = self.b.facts.uses.len();
        let Some(published) = self.published(left) else {
            if self.b.facts.uses.len() > start {
                // `exports[key] = value`
                self.publishes = true;
                self.field(left, "index");
            } else {
                // `exports = module.exports = value` keeps the two names for one object.
                self.publishes |= self.is_exports(left) && right.kind() != "assignment_expression";
                // The pattern stands in front of what it takes apart.
                let source = self.b.term(Term::Unknown);
                self.pattern(left, source, None);
                let holder = self.b.known(self.b.text(left)).filter(|_| FUNCTIONS.contains(&right.kind()));
                self.holder = holder.and_then(|name| self.b.meant(self.b.scope(), name).0);
                let value = self.node(right);
                self.b.facts.terms[source] = self.b.facts.terms[self.documented(node).unwrap_or(value)];
                return value;
            }
            return self.node(right);
        };
        self.note_module(true);
        // `exports.a = exports.b = value`
        let mut value = right;
        while let Some(inner) = value.child_by_field_name("right").filter(|_| value.kind() == "assignment_expression") {
            value = inner;
        }
        let (token, name) = match published {
            Published::Whole(module, _) => (module, None),
            // Compilers write `exports.name = void 0` ahead of the value.
            Published::Name(name, object) if value.kind() == "unary_expression" && has_token(value, "void") => {
                self.b.add_use(name, Place::Member(object), Usage::Write);
                return self.node(right);
            }
            Published::Name(name, _) => (name, Some(self.string(name))),
        };
        self.wholes += u32::from(name.is_none());
        let export = self.publish_as(name.as_deref().unwrap_or(WHOLE), ExportTarget::Open, false);
        self.exporting.push((export, self.b.scope()));
        // `exports.other = require("./other")` hands on a module. A copy of one of its names is a property of its own.
        let load = self.required(value).filter(|(.., part)| value == right && part.is_none());
        if load.is_some() || value.kind() == "identifier" {
            self.exported_token(&published, export);
            let Some((from, call, _)) = load else {
                let local = self.b.spelled(value).1;
                let export = &mut self.b.facts.exports[export];
                (export.target, export.is_kept) = (ExportTarget::Local(local), true);
                return self.node(right);
            };
            let imported = self.b.name(WHOLE);
            self.b.facts.exports[export].target = ExportTarget::From { from, imported };
            self.b.add_name(call.child_by_field_name("function"), Place::Bare, Usage::Read);
            self.address(call.child_by_field_name("arguments").and_then(first_part), None);
            return Builder::unknown();
        }
        if name.is_none() && value.kind() == "object" && self.documented(value).is_none() {
            self.exported_token(&published, export);
            let first = self.b.facts.decls.len();
            let nothing = self.b.term(Term::Literal(Literal::Nothing));
            let is_direct = value == right;
            let term = if is_direct { self.object(value, nothing, Some(EXPORTS_PATH)) } else { self.node(right) };
            // The names of the object are what the module exports.
            self.b.facts.exports[export].name = None;
            self.publish_members(first);
            return term;
        }
        let class = class_name(right);
        if class.is_some() {
            self.exported_token(&published, export);
        }
        let decl = self.declare_exported(class.unwrap_or(token), name.as_deref().unwrap_or("exports"), export, right);
        if class.is_none() && name.is_none() {
            self.exported_token(&published, export);
        }
        let first = self.b.facts.uses.len();
        let term = self.exported_value(decl, right);
        let is_passed_on = matches!(value.kind(), "parenthesized_expression" | "ternary_expression");
        let scope = self.b.scope();
        let is_own = |each: &&Use| each.scope == scope && matches!(each.place, Place::Bare);
        let own = self.b.facts.uses.as_slice()[first..].iter().filter(is_own);
        self.exported_names.extend(own.map(|each| (each.name, scope, is_passed_on)));
        term
    }

    /// Reads the token behind the dot of an export that is declared elsewhere.
    fn exported_token(&mut self, published: &Published, export: ExportId) {
        match published {
            Published::Whole(_, exports) => {
                self.b.add_use(*exports, Place::Excluded(Exclusion::LoaderOption), Usage::Read)
            }
            Published::Name(name, _) => self.b.add_use(*name, Place::ExportAlias(export), Usage::Either),
        };
    }

    /// Exports the members of `module.exports = { name, other: value }`. What `name` stands for is itself the export.
    fn publish_members(&mut self, first: usize) {
        for index in first..self.b.facts.decls.len() {
            let own = Id::new(index);
            let Decl { name, span, container, flags, typing, .. } = self.b.facts.decls[own];
            if container != EXPORTS_PATH || !flags.has(Flags::MEMBER) {
                continue;
            }
            let term = if let Typing::Value(term) = typing { Some(self.b.facts.terms[term]) } else { None };
            let stands_for = matches!(term, Some(Term::Name(id)) if self.b.facts.uses[id].span == span);
            let decl = &mut self.b.facts.decls[own];
            decl.flags |= Flags::EXPORTED;
            if !stands_for {
                decl.flags.remove(Flags::UNLISTED);
            }
            if let Some(Term::Function(signature)) = term {
                (decl.kind, decl.signature, decl.typing) = (DeclKind::Function, Some(signature), Typing::Unknown);
            }
            let target = if stands_for { ExportTarget::Local(name) } else { ExportTarget::Own(own) };
            let export = Export { name: Some(name), target, type_only: false, is_kept: stands_for };
            let export = self.b.facts.exports.push(export);
            self.exporting.push((export, self.b.scope()));
        }
    }

    /// Declares a value that nothing but its export gives a name, at the name of a class expression or the token of the
    /// export.
    fn declare_exported(&mut self, at: Node, name: &str, export: ExportId, value: Node) -> DeclId {
        let kind = match value.kind() {
            kind if FUNCTIONS.contains(&kind) => DeclKind::Function,
            "class" => DeclKind::Class,
            _ => DeclKind::Variable,
        };
        let name = if class_name(value).is_some() { self.b.spelled(at).1 } else { self.b.name(name) };
        let (scope, flags) = (Builder::module_scope(), Flags::MEMBER | Flags::EXPORTED);
        let decl = self.b.declare_at(at, name, kind, flags, scope, EXPORTS_PATH);
        self.b.facts.exports[export].target = ExportTarget::Own(decl);
        decl
    }

    fn exported_value(&mut self, decl: DeclId, value: Node) -> TermId {
        if self.b.facts.decls[decl].kind == DeclKind::Class {
            return self.class(value, Some(decl));
        }
        let documented = self.documented(value);
        let term = self.value_of(value, Some(decl), documented);
        let term = documented.filter(|_| self.b.facts.decls[decl].kind == DeclKind::Variable).unwrap_or(term);
        let value = self.b.facts.terms[term];
        let [decl, inside @ ..] = &mut self.b.facts.decls.as_mut_slice()[decl.index()..] else { return term };
        match value {
            Term::Function(signature) if decl.kind == DeclKind::Function => {
                decl.signature = Some(signature);
                // The `run` in `exports.run = function run() {}` is another name of the function, known inside it only.
                if let Some(own_name) = inside.first_mut().filter(|own| own.signature == Some(signature)) {
                    own_name.flags |= Flags::HANDED_OUT;
                }
            }
            _ => decl.typing = Typing::Value(term),
        }
        term
    }

    /// `export default value` and `export = value` for a value without a name. It is declared where the statement starts.
    pub(super) fn export_value(&mut self, statement: Node, name: &str, value: Node) {
        let Some(export) = statement.child(0) else { return };
        let at = if export.kind() == "decorator" { first_token(statement, "export").unwrap_or(export) } else { export };
        let export = self.publish_as(name, ExportTarget::Open, false);
        let decl = self.declare_exported(class_name(value).unwrap_or(at), name, export, value);
        self.exported_value(decl, value);
    }

    fn hand_out(&mut self, first: Option<DeclId>) {
        for decl in first.map(|first| self.b.bound_from(first)).into_iter().flatten() {
            self.b.facts.decls[decl].flags |= Flags::HANDED_OUT;
        }
    }

    /// Settles what only the whole file tells about its exports.
    pub(super) fn settle_exports(&mut self) {
        let whole = self.b.name(WHOLE);
        // Which of two values counts depends on the way through the program.
        self.publishes |= self.wholes > 1;
        let mut firsts = HashMap::new();
        let has_clauses = self.b.facts.exports.len() > self.exporting.len();
        let is_published = !has_clauses && !self.exporting.is_empty();
        for (export, scope) in std::mem::take(&mut self.exporting) {
            // In a module of clauses the compiler reads no other exports.
            self.b.facts.exports[export].is_kept &= !has_clauses;
            let Export { name, target, .. } = &self.b.facts.exports[export];
            let (decl, is_inner) = match *target {
                ExportTarget::Local(local) => self.b.meant(scope, local),
                ExportTarget::Own(decl) => (Some(decl), false),
                _ => (None, false),
            };
            let is_open = is_inner && decl.is_none() || self.wholes > 1 && *name == Some(whole);
            // Whoever asks for a name gets the first value that the file gives it.
            let first = *firsts.entry(*name).or_insert(decl);
            if is_open || decl != first {
                self.hand_out(decl);
            }
            if is_open {
                self.b.facts.exports[export].target = ExportTarget::Open;
            } else if let Some(own) = decl.filter(|_| is_inner) {
                // A function hides its names from other files, so the export leads to the declaration itself.
                self.b.facts.exports[export].target = ExportTarget::Own(own);
                self.b.facts.decls[own].flags |= Flags::EXPORTED;
            }
        }
        // Whoever loads `module.exports = new Widget()` gets what became of a name that nobody else can see.
        for (name, scope, is_passed_on) in std::mem::take(&mut self.exported_names) {
            let decl = self.b.meant(scope, name).0;
            if is_passed_on || decl.is_some_and(|decl| !is_reachable(&self.b.facts.decls[decl])) {
                self.hand_out(decl);
            }
        }
        let exports = self.b.facts.exports.as_slice();
        let named = exports.iter().find(|export| export.name == Some(whole)).map(|export| &export.target);
        // `module.exports = run; module.exports.fast = value` adds a member to the function.
        let is_meant = |id: DeclId, decl: &Decl| match named {
            Some(ExportTarget::Local(name)) => decl.name == *name && decl.scope == Builder::module_scope(),
            Some(ExportTarget::Own(own)) => *own == id,
            _ => false,
        };
        let is_function = |(id, decl): &(DeclId, &Decl)| decl.kind == DeclKind::Function && is_meant(*id, decl);
        let path = self.b.facts.decls.iter().find(is_function).map(|(_, decl)| decl.path);
        if let Some(of) = path.filter(|_| self.b.facts.exports.len() > 1) {
            let term = self.b.term(Term::Exports);
            self.b.base(of, BaseKind::Extends, term, None);
        }
        if is_published {
            self.b.stand_for_itself();
        }
    }
}

/// The name of a class expression.
fn class_name(value: Node) -> Option<Node> {
    value.child_by_field_name("name").filter(|_| value.kind() == "class")
}

fn first_token<'t>(node: Node<'t>, kind: &str) -> Option<Node<'t>> {
    let mut cursor = node.walk();
    let found = node.children(&mut cursor).find(|child| child.kind() == kind);
    found
}
