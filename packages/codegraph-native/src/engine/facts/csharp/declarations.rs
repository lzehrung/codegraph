//! Types, their members and parameters.

use crate::engine::facts::flags::csharp as marks;
use std::collections::HashSet;

use super::types::generic;
use super::*;

/// Declarations that a type, a namespace or a file holds.
const DECLARATIONS: [&str; 16] = [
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
    "indexer_declaration",
    "interface_declaration",
    "method_declaration",
    "operator_declaration",
    "property_declaration",
    "record_declaration",
];

/// Attributes for the compiler, the debugger and tools that never look for the name of the member.
const QUIET: &str = "AllowNull Browsable Category CompilerGenerated Conditional DebuggerBrowsable DebuggerDisplay DebuggerHidden \
    DebuggerNonUserCode DebuggerStepThrough DefaultValue Description DisallowNull DoesNotReturn DynamicDependency DynamicallyAccessedMembers \
    EditorBrowsable ExcludeFromCodeCoverage FieldOffset MarshalAs MaybeNull MemberNotNull MemberNotNullWhen MethodImpl \
    NonSerialized NotNull NotNullIfNotNull Obsolete Pure RequiresDynamicCode RequiresUnreferencedCode SkipLocalsInit \
    StringSyntax SuppressMessage SupportedOSPlatform ThreadStatic UnconditionalSuppressMessage UnsupportedOSPlatform";

const TYPES: [&str; 3] = ["class_declaration", "record_declaration", "struct_declaration"];

/// The parameters of a function as its callers see them.
#[derive(Default)]
struct Parameters {
    each: Vec<(TermId, Tag)>,
    decls: Vec<DeclId>,
    /// Whether several of them are called `_`, which then names none of them.
    has_blanks: bool,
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
            self.member(item, &docs);
            docs.clear();
        }
    }

    /// What a declaration says about itself in front of its name.
    fn modifiers(&self, node: Node) -> Properties {
        let mut flags = Properties::default();
        let mut is_private = self.owner.is_some() && !self.is_interface;
        let words: Vec<_> =
            parts(node).filter(|part| part.kind() == "modifier").map(|part| self.b.text(part)).collect();
        for word in &words {
            is_private &= !["public", "internal", "protected"].contains(word);
            let modifier = match *word {
                "partial" => Flags::PART,
                "abstract" | "virtual" => Flags::OVERRIDABLE,
                "override" => {
                    flags |= marks::OVERRIDES;
                    Flags::OVERRIDABLE
                }
                "private" => Flags::PRIVATE,
                "internal" => Flags::INTERNAL,
                "protected" => Flags::GUARDED,
                "static" | "const" => Flags::STATIC,
                // Only the names in its own file mean it.
                "file" => Flags::REPLACED,
                _ => Flags::default(),
            };
            flags |= modifier;
        }
        if is_private {
            flags |= Flags::PRIVATE;
        }
        if self.is_mapped(node, &words) {
            flags |= marks::MAPPED;
        }
        flags
    }

    /// Whether something outside finds the member by its name, as an attribute in front of it says. A tool that writes parts
    /// of a type reads those of its functions as well: `[RelayCommand] void Save()` makes a `SaveCommand`.
    fn is_mapped(&self, node: Node, words: &[&str]) -> bool {
        let lists: Vec<_> = parts(node).filter(|part| part.kind() == "attribute_list").collect();
        if lists.is_empty() {
            return false;
        }
        let named = |attribute: Node| {
            let written = attribute.child_by_field_name("name")?;
            let name = self.b.text(written.child_by_field_name("name").unwrap_or(written));
            Some(name.strip_suffix("Attribute").unwrap_or(name))
        };
        let names: Vec<_> = lists.iter().flat_map(|list| parts(*list)).filter_map(named).collect();
        if names.iter().any(|name| matches!(*name, "DllImport" | "LibraryImport")) {
            return !lists.iter().any(|list| self.b.text(*list).contains("EntryPoint"));
        }
        let is_loud = names.iter().any(|name| !QUIET.split(' ').any(|quiet| quiet == *name));
        match node.kind() {
            "field_declaration" | "property_declaration" => is_loud,
            "method_declaration" if is_loud && !words.contains(&"partial") => {
                let mut around = std::iter::successors(node.parent(), |up| up.parent());
                let ty = around.find(|up| TYPES.contains(&up.kind()));
                let is_part =
                    |ty: Node| parts(ty).any(|part| part.kind() == "modifier" && self.b.text(part) == "partial");
                ty.is_some_and(is_part)
            }
            _ => false,
        }
    }

    fn is_async(&self, node: Node) -> bool {
        parts(node).any(|part| part.kind() == "modifier" && self.b.text(part) == "async")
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
        let mut modifiers = self.modifiers(node);
        if node.kind() == "struct_declaration" || has_word(node, "struct") {
            modifiers |= marks::VALUE_TYPE;
        }
        let member = if self.owner.is_some() { Flags::MEMBER } else { Flags::default() };
        // The base can stand in another part.
        let object = if modifiers.has(Flags::PART) { Builder::unknown() } else { self.value_of("object") };
        let base = std::mem::replace(&mut self.base, object);
        let (mut path, mut decl) = (self.b.container(), None);
        let (mut signature, mut result) = (Parameters::default(), Builder::unknown());
        let first_decl = self.b.facts.decls.len();
        let mut attributes = self.b.facts.uses.len()..self.b.facts.uses.len();
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("name", _) => {
                    let types = parts(node).find(|part| part.kind() == "type_parameter_list");
                    let count = types.map_or(0, |list| parts(list).count());
                    let known = self.known_as(part, count);
                    let (scope, container) = (self.b.scope(), self.b.container());
                    let own = self.b.declare_at(part, known, kind, modifiers | member, scope, container);
                    let facts = &mut self.b.facts;
                    facts.decls[own].meaning = Meaning::ANY;
                    path = facts.decls[own].path;
                    for scope in [head, body] {
                        (facts.scopes[scope].container, facts.scopes[scope].decl) = (path, Some(own));
                    }
                    if modifiers.has(Flags::REPLACED) {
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
                (_, "attribute_list") => {
                    self.node(part);
                    attributes.end = self.b.facts.uses.len();
                }
                (_, "type_parameter_list") => {
                    let first = self.b.facts.decls.len();
                    let is_part = if modifiers.has(Flags::PART) { Flags::PART } else { Flags::default() };
                    self.of_type(head, path, |csharp| csharp.type_parameters(part, is_part));
                    // They count before what the type holds or gets from others.
                    (first..self.b.facts.decls.len()).for_each(|at| self.b.bind_in(body, DeclId::new(at)));
                }
                (_, "parameter_list") => {
                    let is_record = node.kind() == "record_declaration";
                    self.record = is_record.then(|| (body, path, written_members(node, self.b.source).collect()));
                    signature = self.of_type(head, path, |csharp| csharp.parameters(part));
                    self.record = None;
                    // The other parts of the type see them like private members.
                    for decl in signature.decls.iter().filter(|_| modifiers.has(Flags::PART)) {
                        let flags = &mut self.b.facts.decls[*decl].flags;
                        flags.remove(Flags::LOCAL);
                        *flags |= Flags::MEMBER | Flags::PRIVATE | Flags::UNLISTED;
                    }
                }
                ("type", _) => result = self.of_type(head, path, |csharp| csharp.ty(part)),
                (_, "base_list") => {
                    let can_extend = kind == DeclKind::Class && !modifiers.has(Flags::VALUE_TYPE);
                    self.of_type(head, path, |csharp| csharp.bases(part, path, kind, can_extend));
                }
                (_, "type_parameter_constraints_clause") => {
                    self.of_type(head, path, |csharp| csharp.constraints(part, decl));
                }
                ("body", _) => {
                    let around =
                        (self.owner.replace(path), std::mem::replace(&mut self.primary, signature.decls.clone()));
                    let was_from_top = std::mem::take(&mut self.is_from_top);
                    let is_interface = std::mem::replace(&mut self.is_interface, kind == DeclKind::Interface);
                    self.of_type(body, path, |csharp| csharp.members(part));
                    ((self.owner, self.primary), self.is_from_top, self.is_interface) =
                        (around, was_from_top, is_interface);
                }
                _ => {
                    self.node(part);
                }
            }
        }
        self.base = base;
        // `[Mark(typeof(Inner))] class Box { class Inner { } }`: an attribute sees what the type itself declares.
        let facts = &mut self.b.facts;
        let own =
            facts.decls.as_slice()[first_decl..].iter().filter(|own| !attributes.is_empty() && own.container == path);
        let own: HashSet<_> = own.map(|own| facts.name(own.name)).collect();
        for id in attributes.map(UseId::new) {
            if facts.uses[id].place == Place::Bare && own.contains(&facts.name(facts.uses[id].name)) {
                facts.uses[id].scope = body;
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
    fn bases(&mut self, list: Node, path: TypePath, kind: DeclKind, can_extend: bool) {
        let mut is_first = can_extend;
        for part in parts(list) {
            let base = part.child_by_field_name("type").filter(|_| part.kind() == "primary_constructor_base_type");
            if part.kind() == "argument_list" {
                self.constructs(part, self.base);
                continue;
            }
            let named = base.unwrap_or(part);
            let term = self.ty(named);
            if base.is_some() {
                let of = self.b.term(Term::Cast(term));
                parts(part).filter(|part| part.kind() == "argument_list").for_each(|list| self.constructs(list, of));
            }
            let last = named.child_by_field_name("name").unwrap_or(named);
            let text = self.b.text(generic(last).map_or(last, |(name, _)| name));
            let is_first = std::mem::take(&mut is_first);
            if is_first {
                self.base = self.b.term(Term::Cast(term));
            }
            let kind = match () {
                // Only a class takes arguments here.
                _ if is_first && is_interface(text) && base.is_none() => BaseKind::Either,
                _ if is_first || kind == DeclKind::Interface => BaseKind::Extends,
                _ => BaseKind::Implements,
            };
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
                let flags = Flags::TYPE_PARAMETER | Flags::UNLISTED | is_part;
                let decl = self.b.declare(inside, DeclKind::Type, flags);
                self.b.facts.decls[decl].meaning = Meaning::ANY;
                if is_part == Flags::default() {
                    let any = self.built_in("object");
                    self.typing(decl, Typing::Written(any));
                }
            }
        }
    }

    /// `where T : Shape, new()`. A value of the parameter has what each of the types has.
    pub(super) fn constraints(&mut self, clause: Node, owner: Option<DeclId>) {
        let mut each = parts(clause);
        let Some(of) = each.next() else { return };
        self.b.add_use(of, Place::Bare, Usage::Type);
        let (name, all) = (self.b.spelled(of).1, self.b.unnamed_path());
        let name = self.b.facts.text(name).to_string();
        for constraint in each {
            let ty = match constraint.child_by_field_name("type") {
                Some(ty) => self.ty(ty),
                None if ["struct", "unmanaged"].contains(&self.b.text(constraint)) => self.built_in("struct"),
                None => continue,
            };
            self.b.base(all, BaseKind::Extends, ty, None);
        }
        if let Some((decl, owner)) = self.b.bound_here(&name).zip(owner) {
            // A type that nobody declares and that extends each of them. `T.Parse(text)` asks it as well.
            let term = self.b.term(Term::This { class: all, instance: true });
            self.typing(decl, Typing::Written(term));
            let first = (decl.index() - owner.index() - 1) as u32;
            self.b.facts.constraints.push(Constraint { decl: owner, first, end: first + 1, term });
        }
    }

    fn fields_of(&mut self, node: Node, docs: &[Node]) {
        self.documented(docs, [self.b.scope(); 2], node);
        let modifiers = self.modifiers(node);
        for (_, part) in fields(node) {
            match part.kind() {
                "variable_declaration" => self.variables(part, Some(modifiers | Flags::MEMBER)),
                _ => {
                    self.node(part);
                }
            }
        }
    }

    /// Reads the first value of a member, where the parameters of the type hide its members. What it declares stays in it.
    pub(super) fn first_value(&mut self, node: Node, wanted: TermId) -> TermId {
        if self.primary.is_empty() && first_part(node).is_none() {
            return self.wanting(wanted, node);
        }
        let mut scope = self.b.open(ScopeKind::Block, self.b.span(node));
        if !self.primary.is_empty() {
            for parameter in self.primary.clone() {
                self.b.bind_in(scope, parameter);
            }
            // What the value declares can have the name of one.
            scope = self.within(scope, |csharp| csharp.b.open(ScopeKind::Block, csharp.b.span(node)));
        }
        self.within(scope, |csharp| csharp.wanting(wanted, node))
    }

    fn enum_member(&mut self, node: Node, docs: &[Node]) {
        self.documented(docs, [self.b.scope(); 2], node);
        for (field, part) in fields(node) {
            if field != "name" {
                self.node(part);
                continue;
            }
            let decl = self.b.declare(part, DeclKind::Variable, Flags::MEMBER | Flags::STATIC);
            if let Some(class) = self.owner {
                let ty = self.b.term(Term::This { class, instance: true });
                self.typing(decl, Typing::Written(ty));
            }
        }
    }

    /// `IShape.Area` is no member that the name of the type or a value of it leads to. A base that belongs to no type says
    /// for which one it stands.
    fn explicit(&mut self, specifier: Node) -> Flags {
        if let Some(of) = first_part(specifier) {
            let (term, path) = (self.ty(of), self.b.unnamed_path());
            self.b.base(path, BaseKind::Implements, term, None);
        }
        Flags::REPLACED
    }

    /// A property, an event with accessors or an indexer.
    fn property(&mut self, node: Node, docs: &[Node]) {
        let scope = self.function(node);
        self.documented(docs, [scope; 2], node);
        let modifiers = self.modifiers(node);
        let (mut flags, mut ty, mut decl) = (modifiers | Flags::MEMBER, Builder::unknown(), None);
        let word = (0..node.child_count() as u32).filter_map(|at| node.child(at)).find(|word| word.kind() == "this");
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("type", _) => ty = self.ty(part),
                (_, "explicit_interface_specifier") => flags |= self.within(scope, |csharp| csharp.explicit(part)),
                ("name", _) => {
                    let own = self.b.declare(part, DeclKind::Variable, flags);
                    self.typing(own, Typing::Written(ty));
                    self.b.facts.scopes[scope].decl = Some(own);
                    decl = Some(own);
                }
                ("parameters", _) => {
                    if let Some(word) = word {
                        let known = self.known_only_as(word, INDEXER);
                        let (declared_in, container) = (self.b.scope(), self.b.container());
                        let own = DeclKind::Variable;
                        let own = self.b.declare_at(word, known, own, flags | Flags::UNLISTED, declared_in, container);
                        self.typing(own, Typing::Written(ty));
                    }
                    self.within(scope, |csharp| csharp.parameters(part));
                }
                ("value", "arrow_expression_clause") => {
                    self.within(scope, |csharp| csharp.body(part, scope, ty));
                }
                ("value", _) => {
                    self.first_value(part, ty);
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
            self.within(scope, |csharp| csharp.body(body, scope, ty));
        }
    }

    /// Reads the body of a function in its own scope, which holds its parameters as well. `result` is the type of what it
    /// gives back.
    pub(super) fn body(&mut self, node: Node, scope: ScopeId, result: TermId) -> TermId {
        self.b.facts.scopes[scope].body = self.b.span(node).start;
        self.b.arrive(node);
        let around = std::mem::replace(&mut self.result, result);
        let given = match node.kind() {
            "block" => {
                self.children(node);
                Builder::unknown()
            }
            "arrow_expression_clause" => first_part(node).map_or(Builder::unknown(), |of| self.wanting(result, of)),
            _ => self.wanting(result, node),
        };
        self.result = around;
        given
    }

    /// A method, a constructor, an operator, or a function inside of another one.
    pub(super) fn function_declaration(&mut self, node: Node, docs: &[Node]) {
        let name = node.child_by_field_name("name").filter(|_| node.kind() == "constructor_declaration");
        if name.is_some_and(|name| self.b.text(name) == "extension") {
            return self.extension(node);
        }
        let receiver = self.receiver.take();
        let scope = self.function(node);
        self.documented(docs, [scope; 2], node);
        // The grammar puts the functions behind a block that it cannot read outside of their class.
        let is_misplaced = self.lost_from.is_some_and(|from| from < self.b.span(node).start)
            && self.b.facts.enclosing_function(self.b.scope(), false).is_none();
        let is_local = node.kind() == "local_function_statement" && receiver.is_none() && !is_misplaced;
        let mut flags = if is_local { Properties::default() } else { self.modifiers(node) | Flags::MEMBER | Flags::METHOD };
        // `Box.Make()` calls a static one, and only the class around the block has it by its name.
        let receiver = receiver.filter(|_| !flags.has(Flags::STATIC));
        if receiver.is_some() {
            flags |= Flags::STATIC | Flags::EXTENSION;
        }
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
        let declared_in = self.declaring_scope.take().unwrap_or(self.b.scope());
        let word = (0..node.child_count() as u32).filter_map(|at| node.child(at));
        if let Some(word) = word.into_iter().find(|word| word.kind() == CONVERSION) {
            let (name, container) = (self.b.name(CONVERSION), self.b.container());
            let flags = Flags::MEMBER | Flags::STATIC | Flags::EXTENSION | Flags::UNLISTED;
            self.b.declare_at(word, name, DeclKind::Function, flags, declared_in, container);
        }
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("name", _) => {
                    // A constructor and a destructor have the name of the type, by which nobody means them.
                    let word = match node.kind() {
                        "constructor_declaration" => Some(CONSTRUCTOR),
                        "destructor_declaration" => Some(DESTRUCTOR),
                        _ => None,
                    };
                    flags |= if word.is_some() { Flags::UNLISTED } else { Flags::default() };
                    let known = match word {
                        Some(word) => self.known_only_as(part, word),
                        None => self.b.spelled(part).1,
                    };
                    let container = self.b.container();
                    let own = self.b.declare_at(part, known, DeclKind::Function, flags, declared_in, container);
                    self.b.facts.scopes[scope].decl = Some(own);
                    decl = Some(own);
                }
                (_, "explicit_interface_specifier") => flags |= self.within(scope, |csharp| csharp.explicit(part)),
                (_, "type_parameter_list") => {
                    self.within(scope, |csharp| csharp.type_parameters(part, Flags::default()));
                }
                ("parameters", _) => {
                    if let Some(word) = node.child_by_field_name("operator") {
                        let (name, container) = (self.b.name(word.kind()), self.b.container());
                        let flags = flags | Flags::UNLISTED;
                        decl = Some(self.b.declare_at(word, name, DeclKind::Function, flags, declared_in, container));
                    }
                    parameters = self.within(scope, |csharp| csharp.parameters(part));
                }
                (_, "constructor_initializer") => self.within(scope, |csharp| csharp.other_constructor(part)),
                ("returns" | "type", _) => result = self.within(scope, |csharp| csharp.ty(part)),
                (_, "type_parameter_constraints_clause") => {
                    self.within(scope, |csharp| csharp.constraints(part, decl));
                }
                ("body", _) => {
                    let mut wanted = result;
                    if self.is_async(node) {
                        wanted = self.part_of_all(result, Part::Value);
                    }
                    self.within(scope, |csharp| csharp.body(part, scope, wanted));
                }
                _ => {
                    self.within(scope, |csharp| csharp.node(part));
                }
            }
        }
        if let Some(decl) = decl {
            parameters.each.splice(..0, receiver);
            let signature = self.signature(&parameters, result);
            self.b.facts.decls[decl].signature = Some(signature);
        }
    }

    /// Reads `extension(Box box) { public int Twice() => 2 * box.Size; }`, which the grammar takes for a constructor with
    /// functions inside. Each is one of the type around the block that takes the value before the dot first. The grammar
    /// knows nothing else that can stand there, such as a property.
    fn extension(&mut self, node: Node) {
        if let Some(word) = node.child_by_field_name("name").filter(|_| node.has_error()) {
            self.lose_from(word);
        }
        let (around, scope) = (self.b.scope(), self.function(node));
        let mut receiver = (Builder::unknown(), Tag::default());
        if let Some(value) = node.child_by_field_name("parameters").and_then(first_part) {
            self.within(scope, |csharp| match value.child_by_field_name("type") {
                Some(_) => {
                    let mut found = Parameters::default();
                    csharp.parameter(value, &mut found);
                    receiver = found.each.pop().unwrap_or(receiver);
                }
                // `extension(Box)` only holds static ones.
                None => receiver.0 = csharp.ty(value),
            });
        }
        receiver.1.marks = receiver.1.marks | Marks::RECEIVER;
        let mut docs = Vec::new();
        for part in node.child_by_field_name("body").map_or(Vec::new(), named) {
            match part.kind() {
                "comment" => {
                    docs.push(part);
                    continue;
                }
                "local_function_statement" => {
                    (self.receiver, self.declaring_scope) = (Some(receiver), Some(around));
                    self.within(scope, |csharp| csharp.function_declaration(part, &docs));
                    let is_static = parts(part).any(|word| word.kind() == "modifier" && self.b.text(word) == "static");
                    if let Some(name) = part.child_by_field_name("name").filter(|_| is_static) {
                        self.lose(name);
                    }
                }
                _ => self.lose(part),
            }
            docs.clear();
        }
    }

    /// Nobody knows where anything behind the word `extension` stands that starts a block which the grammar cannot read.
    pub(super) fn lose_from(&mut self, word: Node) {
        self.lost_from.get_or_insert(self.b.span(word).start);
        self.lose(word);
    }

    /// Takes note of names that can be declared anywhere.
    fn lose(&mut self, node: Node) {
        if node.kind() == "identifier" {
            let name = self.b.spelled(node).1;
            self.b.facts.given.push(name);
        }
        parts(node).for_each(|part| self.lose(part));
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
            construct_only: false,
        };
        self.b.facts.signatures.push(signature)
    }

    /// Declares the parameters in the current scope, which is that of the function.
    fn parameters(&mut self, list: Node) -> Parameters {
        let mut found = Parameters::default();
        let mut ty = Builder::unknown();
        let is_blank = |part: &Node| part.child_by_field_name("name").is_some_and(|name| self.b.text(name) == "_");
        found.has_blanks = parts(list).filter(is_blank).count() > 1;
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
                "out" | "ref" => marks | Marks::PLACE,
                _ => marks,
            };
        }
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("type", _) => {
                    ty = self.ty(part);
                    // Nobody knows what such a value is, and it can be any.
                    if self.b.text(part).trim_end_matches('?') == "dynamic" {
                        marks = marks | Marks::ANY_TYPE;
                    }
                }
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
        // A word of the language that stands for any arguments.
        if self.b.text(name) == "__arglist" {
            self.describe(name);
            return found.each.push((ty, Tag { marks: Marks::MANY, ..Tag::default() }));
        }
        if found.has_blanks && self.b.text(name) == "_" {
            self.describe(name);
            return found.each.push((ty, Tag { marks, ..Tag::default() }));
        }
        // Those of a type stand in its head, where nothing else would say that nobody finds them by their name.
        let decl = self.b.declare(name, DeclKind::Variable, Flags::PARAMETER | Flags::LOCAL);
        self.typing(decl, if ty == Builder::unknown() { Typing::Unknown } else { Typing::Written(ty) });
        let label = self.b.facts.decls[decl].name;
        found.each.push((ty, Tag { label: Some(label), parameter: Some(decl), marks }));
        found.decls.push(decl);
        let property = self.record.as_ref().filter(|(.., written)| !written.contains(&self.b.text(name)));
        if let Some((body, path)) = property.map(|(body, path, _)| (*body, *path)) {
            // The type has a property of the name as well, unless it gets the same one from a type above it. A listing shows that.
            self.b.facts.decls[decl].flags |= Flags::UNLISTED;
            let flags = Flags::MEMBER | Flags::OPTIONAL;
            let property = self.b.declare_at(name, label, DeclKind::Variable, flags, body, path);
            self.typing(property, self.b.facts.decls[decl].typing);
        }
    }

    /// Reads a function without a name. `wanted` is the function type that its place asks for.
    pub(super) fn lambda(&mut self, node: Node, wanted: TermId) -> TermId {
        let scope = self.function(node);
        let is_lambda = node.kind() == "lambda_expression";
        self.b.facts.scopes[scope].unnamed = if is_lambda { Unnamed::Lambda } else { Unnamed::Function };
        let (mut parameters, mut result) = (Parameters::default(), Builder::unknown());
        if node.kind() == "anonymous_method_expression" && node.child_by_field_name("parameters").is_none() {
            // `delegate { }` takes whatever it is given.
            parameters.each.push((result, Tag { marks: Marks::MANY, ..Tag::default() }));
        }
        self.within(scope, |csharp| {
            for (field, part) in fields(node) {
                match (field, part.kind()) {
                    ("type", _) => result = csharp.ty(part),
                    (_, "implicit_parameter") => {
                        csharp.declare_parameter(part, Builder::unknown(), Marks::default(), &mut parameters);
                    }
                    ("parameters", _) => parameters = csharp.parameters(part),
                    ("body", _) | (_, "block") => {
                        let mut given = csharp.body(part, scope, result);
                        if csharp.is_async(node) {
                            given = csharp.holding("Task`1", &[given]);
                        }
                        result = if result == Builder::unknown() { given } else { result };
                    }
                    _ => {
                        csharp.node(part);
                    }
                }
            }
        });
        for (at, (ty, tag)) in parameters.each.iter_mut().enumerate() {
            let Some(decl) = tag.parameter else { continue };
            if *ty == Builder::unknown() && wanted != Builder::unknown() {
                let taken = self.b.term(Term::Element { of: wanted, part: Part::Nth(at as u32) });
                self.typing(decl, Typing::Value(taken));
            } else if let Term::BuiltIn(_) = self.b.facts.terms[*ty] {
                // All places of `int` share a term. One of its own leads from the parameter to the function.
                *ty = self.b.term(self.b.facts.terms[*ty]);
                self.typing(decl, Typing::Written(*ty));
            }
        }
        // No call can name what a lambda takes.
        parameters.each.iter_mut().for_each(|(_, tag)| *tag = Tag { marks: tag.marks, ..Tag::default() });
        let signature = self.signature(&parameters, result);
        self.b.term(Term::Function(signature))
    }
}

/// Whether the name of a type is one that only interfaces have. `IOException`, `IPAddress` and `IPv4InterfaceProperties` are
/// classes.
fn is_interface(name: &str) -> bool {
    let name = name.trim_start_matches('@');
    let mut letters = name.strip_prefix("IPv").map_or(name, |_| "").chars();
    let is_marked = letters.next() == Some('I') && letters.next().is_some_and(char::is_uppercase);
    is_marked && letters.next().is_none_or(char::is_lowercase)
}
