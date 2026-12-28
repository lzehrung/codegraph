//! Types, their members and parameters.

use super::types::generic;
use super::*;

/// Declarations that a type, a namespace or a file holds.
const DECLARATIONS: [&str; 18] = [
    "class_declaration",
    "constructor_declaration",
    "conversion_operator_declaration",
    "delegate_declaration",
    "destructor_declaration",
    "enum_declaration",
    "enum_member_declaration",
    "event_declaration",
    "event_field_declaration",
    "field_declaration",
    "file_scoped_namespace_declaration",
    "indexer_declaration",
    "interface_declaration",
    "method_declaration",
    "namespace_declaration",
    "operator_declaration",
    "property_declaration",
    "record_declaration",
];

/// What a declaration says about itself in front of its name.
#[derive(Clone, Copy, Default)]
struct Said {
    flags: Flags,
    is_static: bool,
}

/// The parameters of a function as its callers see them.
#[derive(Default)]
struct Parameters {
    each: Vec<(TermId, Tag)>,
    decls: Vec<DeclId>,
}

impl<'s> CSharp<'_, 's> {
    pub(super) fn is_declaration(&self, node: Node) -> bool {
        DECLARATIONS.contains(&node.kind()) || node.kind() == "struct_declaration"
    }

    /// Reads a declaration together with the documentation in front of it.
    pub(super) fn member(&mut self, node: Node, docs: &[Node]) {
        match node.kind() {
            "class_declaration" | "struct_declaration" | "record_declaration" | "interface_declaration" => {
                self.type_declaration(node, docs);
            }
            "enum_declaration" | "delegate_declaration" => self.type_declaration(node, docs),
            "field_declaration" | "event_field_declaration" => self.fields_of(node, docs),
            "property_declaration" | "event_declaration" | "indexer_declaration" => self.property(node, docs),
            "enum_member_declaration" => self.enum_member(node, docs),
            // Only broken text has one inside of something else.
            "namespace_declaration" | "file_scoped_namespace_declaration" => {
                let body = node.child_by_field_name("body").map(named).unwrap_or_default();
                self.namespace(node, self.b.span(node), body);
            }
            _ if self.is_declaration(node) => self.function_declaration(node, docs),
            _ => {
                self.node(node);
            }
        }
    }

    /// Reads the members of a type in order, each with the comments in front of it.
    fn members(&mut self, list: Node) {
        let mut docs = Vec::new();
        for item in named(list) {
            if item.kind() == "comment" {
                docs.push(item);
                continue;
            }
            self.b.arrive(item);
            if item.kind().starts_with("preproc_if") {
                self.members(item);
            } else {
                self.member(item, &docs);
            }
            docs.clear();
        }
    }

    fn said(&self, node: Node) -> Said {
        let mut said = Said::default();
        for word in parts(node).filter(|part| part.kind() == "modifier").map(|part| self.b.text(part)) {
            said.flags |= match word {
                "partial" => Flags::PART,
                "abstract" | "override" | "virtual" => Flags::OVERRIDABLE,
                "private" | "protected" => Flags::GUARDED,
                // Only the names in its own file mean it.
                "file" => Flags::REPLACED,
                _ => Flags::default(),
            };
            said.is_static |= matches!(word, "static" | "const");
        }
        said
    }

    fn type_declaration(&mut self, node: Node, docs: &[Node]) {
        let kind = match node.kind() {
            "interface_declaration" => DeclKind::Interface,
            "enum_declaration" => DeclKind::Enum,
            "delegate_declaration" => DeclKind::Type,
            _ => DeclKind::Class,
        };
        let head = self.b.open(ScopeKind::Head, self.b.span(node));
        let inside = node.child_by_field_name("body").unwrap_or(node);
        let body = self.within(head, |csharp| csharp.b.open(ScopeKind::Type, csharp.b.span(inside)));
        self.documented(docs, [head, body], node);
        let said = self.said(node);
        let member = if self.owner.is_some() { Flags::MEMBER } else { Flags::default() };
        let (mut path, mut decl) = (self.b.container(), None);
        let (mut signature, mut result) = (Parameters::default(), Builder::unknown());
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                (_, "modifier") => {}
                ("name", _) => {
                    let types = parts(node).find(|part| part.kind() == "type_parameter_list");
                    let count = types.map_or(0, |list| parts(list).count());
                    let known = self.known_as(part, count);
                    let (scope, container) = (self.b.scope(), self.b.container());
                    let own = self.b.declare_at(part, known, kind, said.flags | member, scope, container);
                    let facts = &mut self.b.facts;
                    facts.decls[own].meaning = Meaning::ANY;
                    path = facts.decls[own].path;
                    for scope in [head, body] {
                        (facts.scopes[scope].container, facts.scopes[scope].decl) = (path, Some(own));
                    }
                    if said.flags.has(Flags::REPLACED) {
                        self.b.bind(own);
                    }
                    let text = self.b.facts.text(known).to_string();
                    let short = text.strip_suffix("Attribute").filter(|short| !short.is_empty());
                    for word in short.into_iter().chain((count > 0).then_some(&*text)) {
                        let word = self.b.name(word);
                        self.b.facts.also.push((own, word));
                    }
                    let own_names = self.b.term(Term::This { class: path, instance: false });
                    self.b.facts.scopes[body].opening = Some(Opening::MembersOf(own_names));
                    decl = Some(own);
                }
                (_, "type_parameter_list") => {
                    let first = self.b.facts.decls.len();
                    let is_part = Flags(said.flags.0 & Flags::PART.0);
                    self.of_type(head, path, |csharp| csharp.type_parameters(part, is_part));
                    // They count before what the type holds or gets from others.
                    (first..self.b.facts.decls.len()).for_each(|at| self.b.bind_in(body, DeclId::new(at)));
                }
                (_, "parameter_list") => {
                    self.record = (node.kind() == "record_declaration").then_some((body, path));
                    signature = self.of_type(head, path, |csharp| csharp.parameters(part));
                    self.record = None;
                }
                ("type", _) => result = self.of_type(head, path, |csharp| csharp.ty(part)),
                (_, "base_list") => self.of_type(head, path, |csharp| csharp.bases(part, path, kind)),
                (_, "type_parameter_constraints_clause") => {
                    self.of_type(head, path, |csharp| csharp.constraints(part));
                }
                ("body", _) => {
                    let around =
                        (self.owner.replace(path), std::mem::replace(&mut self.primary, signature.decls.clone()));
                    let is_whole = std::mem::take(&mut self.is_whole);
                    self.of_type(body, path, |csharp| csharp.members(part));
                    ((self.owner, self.primary), self.is_whole) = (around, is_whole);
                }
                _ => {
                    self.node(part);
                }
            }
        }
        if let Some(decl) = decl.filter(|_| !signature.each.is_empty() || kind == DeclKind::Type) {
            let signature = self.signature(&signature, result);
            self.b.facts.decls[decl].signature = Some(signature);
        }
    }

    /// Runs `work` in a scope of the type with this path.
    fn of_type<T>(&mut self, scope: ScopeId, path: TypePath, work: impl FnOnce(&mut Self) -> T) -> T {
        self.b.enter_value(path);
        let result = self.within(scope, work);
        self.b.leave_container();
        result
    }

    /// The first type can be a class. All others are interfaces, whose names nobody finds without a value of the type.
    fn bases(&mut self, list: Node, path: TypePath, kind: DeclKind) {
        let mut is_first = kind == DeclKind::Class;
        for part in parts(list) {
            let base = part.child_by_field_name("type").filter(|_| part.kind() == "primary_constructor_base_type");
            if part.kind() == "argument_list" {
                self.children(part);
                continue;
            }
            let named = base.unwrap_or(part);
            let term = self.ty(named);
            if base.is_some() {
                parts(part).filter(|part| part.kind() == "argument_list").for_each(|list| self.children(list));
            }
            let last = named.child_by_field_name("name").unwrap_or(named);
            let text = self.b.text(generic(last).map_or(last, |(name, _)| name));
            let is_class = std::mem::take(&mut is_first) && !is_interface(text);
            let kind = if is_class || kind == DeclKind::Interface { BaseKind::Extends } else { BaseKind::Implements };
            self.b.base(path, kind, term, Some(self.b.span(named)));
        }
    }

    pub(super) fn type_parameters(&mut self, list: Node, is_part: Flags) {
        for part in parts(list) {
            for (field, inside) in fields(part) {
                if field != "name" {
                    self.node(inside);
                    continue;
                }
                let decl = self.b.declare(inside, DeclKind::Type, Flags::TYPE_PARAMETER | is_part);
                self.b.facts.decls[decl].meaning = Meaning::ANY;
            }
        }
    }

    /// `where T : Shape, new()`. The first type says what a value of the parameter has.
    pub(super) fn constraints(&mut self, clause: Node) {
        let mut each = parts(clause);
        let Some(of) = each.next() else { return };
        self.b.add_use(of, Place::Bare, Usage::Type);
        let name = self.b.text(of);
        let mut first = None;
        for ty in each.filter_map(|constraint| constraint.child_by_field_name("type")) {
            let ty = self.ty(ty);
            first.get_or_insert(ty);
        }
        if let Some((decl, ty)) = self.b.bound_here(name).zip(first) {
            self.typing(decl, Typing::Written(ty));
        }
    }

    fn fields_of(&mut self, node: Node, docs: &[Node]) {
        self.documented(docs, [self.b.scope(); 2], node);
        let said = self.said(node);
        for (_, part) in fields(node) {
            match part.kind() {
                "modifier" => {}
                "variable_declaration" => self.variables(part, Some(said.flags | Flags::MEMBER)),
                _ => {
                    self.node(part);
                }
            }
        }
    }

    /// Reads the first value of a member, where the parameters of the type hide its members. What it declares stays in it.
    pub(super) fn first_value(&mut self, node: Node) -> TermId {
        if self.primary.is_empty() && first_part(node).is_none() {
            return self.node(node);
        }
        let scope = self.b.open(ScopeKind::Block, self.b.span(node));
        for parameter in self.primary.clone() {
            self.b.bind_in(scope, parameter);
        }
        self.within(scope, |csharp| csharp.node(node))
    }

    fn enum_member(&mut self, node: Node, docs: &[Node]) {
        self.documented(docs, [self.b.scope(); 2], node);
        for (field, part) in fields(node) {
            if field != "name" {
                self.node(part);
                continue;
            }
            let decl = self.b.declare(part, DeclKind::Variable, Flags::MEMBER);
            if let Some(class) = self.owner {
                let ty = self.b.term(Term::This { class, instance: true });
                self.typing(decl, Typing::Written(ty));
            }
        }
    }

    /// `IShape.Area` is no member that the name of the type or a value of it leads to.
    fn explicit(&mut self, specifier: Node) -> Flags {
        if let Some(of) = first_part(specifier) {
            self.ty(of);
        }
        Flags::REPLACED
    }

    /// A property, an event with accessors or an indexer.
    fn property(&mut self, node: Node, docs: &[Node]) {
        let scope = self.function(node);
        self.documented(docs, [scope; 2], node);
        let said = self.said(node);
        let (mut flags, mut ty, mut decl) = (said.flags | Flags::MEMBER, Builder::unknown(), None);
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                (_, "modifier") => {}
                ("type", _) => ty = self.ty(part),
                (_, "explicit_interface_specifier") => flags |= self.explicit(part),
                ("name", _) => {
                    let own = self.b.declare(part, DeclKind::Variable, flags);
                    self.typing(own, Typing::Written(ty));
                    self.b.facts.scopes[scope].decl = Some(own);
                    decl = Some(own);
                }
                ("parameters", _) => {
                    self.within(scope, |csharp| csharp.parameters(part));
                }
                ("value", "arrow_expression_clause") => {
                    self.within(scope, |csharp| csharp.body(part, scope));
                }
                ("value", _) => {
                    self.first_value(part);
                }
                ("accessors", _) => {
                    for accessor in parts(part) {
                        self.within(scope, |csharp| csharp.accessor(accessor, ty, decl));
                    }
                }
                _ => {
                    self.node(part);
                }
            }
        }
    }

    fn accessor(&mut self, node: Node, ty: TermId, of: Option<DeclId>) {
        let scope = self.function(node);
        self.b.facts.scopes[scope].decl = of;
        let word = node.child_by_field_name("name");
        let takes_value = word.filter(|word| ["add", "init", "remove", "set"].contains(&word.kind()));
        for part in parts(node).filter(|part| part.kind() == "attribute_list") {
            self.node(part);
        }
        if let Some(word) = takes_value {
            // Nobody writes this parameter. A reader is led to the word that makes it.
            let (value, container) = (self.b.name("value"), self.b.container());
            let flags = Flags::PARAMETER | Flags::UNLISTED;
            let decl = self.b.declare_at(word, value, DeclKind::Variable, flags, scope, container);
            self.typing(decl, Typing::Written(ty));
        }
        if let Some(body) = node.child_by_field_name("body") {
            self.within(scope, |csharp| csharp.body(body, scope));
        }
    }

    /// Reads the body of a function in its own scope, which holds its parameters as well.
    pub(super) fn body(&mut self, node: Node, scope: ScopeId) -> TermId {
        self.b.facts.scopes[scope].body = self.b.span(node).start;
        self.b.arrive(node);
        match node.kind() {
            "block" => {
                self.children(node);
                Builder::unknown()
            }
            "arrow_expression_clause" => self.content(node),
            _ => self.node(node),
        }
    }

    /// A method, a constructor, an operator, or a function inside of another one.
    pub(super) fn function_declaration(&mut self, node: Node, docs: &[Node]) {
        let scope = self.function(node);
        self.documented(docs, [scope; 2], node);
        let is_local = node.kind() == "local_function_statement";
        let mut flags = if is_local { Flags::default() } else { self.said(node).flags | Flags::MEMBER | Flags::METHOD };
        // The other part of a partial method has the body.
        if !is_local && node.child_by_field_name("body").is_none() && !flags.has(Flags::PART) {
            flags |= Flags::SIGNATURE;
        }
        if node.kind() == "constructor_declaration" {
            // Whoever makes a value writes the name of the type.
            flags |= Flags::HANDED_OUT;
        }
        let first = node.child_by_field_name("parameters").and_then(first_part);
        if first.and_then(first_part).is_some_and(|word| word.kind() == "modifier" && self.b.text(word) == "this") {
            flags |= Flags::EXTENSION;
        }
        let (mut parameters, mut result, mut decl) = (Parameters::default(), Builder::unknown(), None);
        let room = self.room.take().unwrap_or(self.b.scope());
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                (_, "modifier") => {}
                ("name", _) => {
                    // A constructor and a destructor have the name of the type, by which nobody means them.
                    let known = match node.kind() {
                        "constructor_declaration" => self.known_only_as(part, CONSTRUCTOR),
                        "destructor_declaration" => self.known_only_as(part, "~"),
                        _ => self.b.spelled(part).1,
                    };
                    let container = self.b.container();
                    let own = self.b.declare_at(part, known, DeclKind::Function, flags, room, container);
                    self.b.facts.scopes[scope].decl = Some(own);
                    decl = Some(own);
                }
                (_, "explicit_interface_specifier") => flags |= self.explicit(part),
                (_, "type_parameter_list") => {
                    self.within(scope, |csharp| csharp.type_parameters(part, Flags::default()));
                }
                ("parameters", _) => parameters = self.within(scope, |csharp| csharp.parameters(part)),
                ("returns" | "type", _) => result = self.within(scope, |csharp| csharp.ty(part)),
                (_, "type_parameter_constraints_clause") => self.within(scope, |csharp| csharp.constraints(part)),
                ("body", _) => {
                    self.within(scope, |csharp| csharp.body(part, scope));
                }
                _ => {
                    self.within(scope, |csharp| csharp.node(part));
                }
            }
        }
        if let Some(decl) = decl {
            let signature = self.signature(&parameters, result);
            self.b.facts.decls[decl].signature = Some(signature);
        }
    }

    fn known_only_as(&mut self, name: Node, known: &str) -> NameId {
        let (_, plain) = self.b.spelled(name);
        let text = self.b.facts.text(plain).to_string();
        self.b.name_as(known, &text)
    }

    fn signature(&mut self, parameters: &Parameters, result: TermId) -> SignatureId {
        let can_lack = Marks::OPTIONAL | Marks::MANY;
        let least = parameters.each.iter().filter(|(_, tag)| !tag.marks.has(can_lack)).count();
        let is_open = parameters.each.iter().any(|(_, tag)| tag.marks.has(Marks::MANY));
        let signature = Signature {
            receiver: None,
            params: self.b.tagged(&parameters.each),
            results: self.b.list(&[result]),
            min_args: count(least).unwrap_or(u16::MAX),
            max_args: count(parameters.each.len()).filter(|_| !is_open),
        };
        self.b.facts.signatures.push(signature)
    }

    /// Declares the parameters in the current scope, which is that of the function.
    fn parameters(&mut self, list: Node) -> Parameters {
        let mut found = Parameters::default();
        let mut ty = Builder::unknown();
        for (field, part) in fields(list) {
            match (field, part.kind()) {
                (_, "parameter") => self.parameter(part, &mut found),
                // The grammar writes the last parameter without a node of its own: `params int[] sizes`.
                ("type", _) => ty = self.ty(part),
                ("name", _) => self.declare_parameter(part, ty, Marks::MANY, &mut found),
                _ => {
                    self.node(part);
                }
            }
        }
        found
    }

    fn parameter(&mut self, node: Node, found: &mut Parameters) {
        let mut marks = Marks::default();
        let mut ty = Builder::unknown();
        for word in parts(node).filter(|part| part.kind() == "modifier").map(|part| self.b.text(part)) {
            marks = match word {
                "this" => marks | Marks::RECEIVER,
                "params" => marks | Marks::MANY,
                _ => marks,
            };
        }
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                (_, "modifier") => {}
                ("type", _) => ty = self.ty(part),
                ("name", _) => {
                    // Whatever follows the name is the value that the parameter has without an argument.
                    let has_value = parts(node).last().is_some_and(|last| last != part);
                    let marks = if has_value { marks | Marks::OPTIONAL } else { marks };
                    self.declare_parameter(part, ty, marks, found);
                }
                _ => {
                    self.node(part);
                }
            }
        }
    }

    fn declare_parameter(&mut self, name: Node, ty: TermId, marks: Marks, found: &mut Parameters) {
        // Those of a type stand in its head, where nothing else would say that nobody finds them by their name.
        let decl = self.b.declare(name, DeclKind::Variable, Flags::PARAMETER | Flags::LOCAL);
        self.typing(decl, if ty == Builder::unknown() { Typing::Unknown } else { Typing::Written(ty) });
        let label = self.b.facts.decls[decl].name;
        found.each.push((ty, Tag { label: Some(label), parameter: Some(decl), marks }));
        found.decls.push(decl);
        if let Some((body, path)) = self.record {
            // The type has a property of the name as well.
            let property = self.b.declare_at(name, label, DeclKind::Variable, Flags::MEMBER, body, path);
            self.typing(property, self.b.facts.decls[decl].typing);
        }
    }

    /// Reads a function without a name.
    pub(super) fn lambda(&mut self, node: Node) -> TermId {
        let scope = self.function(node);
        self.b.facts.scopes[scope].is_arrow = node.kind() == "lambda_expression";
        let (mut parameters, mut result) = (Parameters::default(), Builder::unknown());
        self.within(scope, |csharp| {
            for (field, part) in fields(node) {
                match (field, part.kind()) {
                    (_, "modifier") => {}
                    ("type", _) => result = csharp.ty(part),
                    (_, "implicit_parameter") => {
                        csharp.declare_parameter(part, Builder::unknown(), Marks::default(), &mut parameters);
                    }
                    ("parameters", _) => parameters = csharp.parameters(part),
                    ("body", _) | (_, "block") => {
                        let given = csharp.body(part, scope);
                        result = if result == Builder::unknown() { given } else { result };
                    }
                    _ => {
                        csharp.node(part);
                    }
                }
            }
        });
        // No call can name what a lambda takes.
        parameters.each.iter_mut().for_each(|(_, tag)| *tag = Tag { marks: tag.marks, ..Tag::default() });
        let signature = self.signature(&parameters, result);
        self.b.term(Term::Function(signature))
    }
}

/// Whether the name of a type is one that only interfaces have. `IOException` and `IPAddress` are classes.
fn is_interface(name: &str) -> bool {
    let mut letters = name.trim_start_matches('@').chars();
    let is_marked = letters.next() == Some('I') && letters.next().is_some_and(char::is_uppercase);
    is_marked && letters.next().is_none_or(char::is_lowercase)
}
