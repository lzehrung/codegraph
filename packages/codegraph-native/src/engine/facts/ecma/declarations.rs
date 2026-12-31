//! Functions, classes, types, variables and binding patterns.

use crate::engine::facts::flags::ecma as marks;
use std::collections::BTreeMap;

use super::*;

/// Code that gives one name more values than this is not followed.
const MAX_VALUES: usize = 8;

impl Ecma<'_, '_> {
    /// Takes `source` apart. Without a binding the pattern assigns to names that exist.
    pub(super) fn pattern(&mut self, node: Node, source: TermId, binding: Option<Binding>) {
        match node.kind() {
            // Old scripts call a parameter `undefined`.
            "identifier" | "undefined" => self.pattern_name(node, source, binding),
            "shorthand_property_identifier_pattern" => {
                let value = self.b.term(Term::Unknown);
                self.pattern_name(node, value, binding);
                let property = self.b.add_use(node, Place::Member(source), Usage::Read);
                self.b.facts.terms[value] = Term::Name(property);
            }
            "object_pattern" => {
                for part in parts(node) {
                    self.pattern(part, source, binding);
                }
            }
            "array_pattern" => {
                let mut index = 0;
                for part in node.children(&mut node.walk()) {
                    if part.kind() == "," {
                        index += 1;
                    } else if part.is_named() && !part.is_extra() {
                        let which = if part.kind() == "rest_pattern" { Part::Rest } else { Part::Nth(index) };
                        let element = self.b.term(Term::Element { of: source, part: which });
                        self.pattern(part, element, binding);
                    }
                }
            }
            "pair_pattern" => {
                let property = node.child_by_field_name("key").map(|key| self.property(key, source));
                if let Some(value) = node.child_by_field_name("value") {
                    self.pattern(value, property.unwrap_or(Builder::unknown()), binding);
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(left) = node.child_by_field_name("left") {
                    self.pattern(left, source, binding);
                }
                self.field(node, "right");
            }
            "rest_pattern" => {
                if let Some(inner) = node.named_child(0) {
                    self.pattern(inner, source, binding);
                }
            }
            _ => {
                let target = self.node(node);
                self.b.set_usage(target, Usage::Write);
                self.give(target, source);
            }
        }
    }

    fn pattern_name(&mut self, node: Node, value: TermId, binding: Option<Binding>) {
        let Some(Binding { flags, scope }) = binding else {
            let id = self.b.add_use(node, Place::Bare, Usage::Write);
            self.given.push((id, value));
            return;
        };
        let decl = self.b.declare_in(node, DeclKind::Variable, flags, scope, self.b.container());
        self.b.facts.decls[decl].typing = Typing::Value(value);
    }

    /// The name in a key position as a member of `of`. A computed name is an expression of its own.
    fn property(&mut self, key: Node, of: TermId) -> TermId {
        match key_name(key) {
            Some(name) => self.b.name_term(name, Place::Member(of), Usage::Read),
            None => {
                self.naming(Some(Place::Member(of)), |ecma| ecma.children(key));
                self.b.term(Term::Element { of, part: Part::Value })
            }
        }
    }

    pub(super) fn variable(&mut self, node: Node, scope: ScopeId) {
        let field = |name| node.child_by_field_name(name);
        let Some(name) = field("name") else { return };
        if !self.bind_required(node, scope) {
            self.variable_of(name, field("type"), field("value"), scope);
        }
        if self.b.text(name) == "require" && field("value").is_some_and(|value| self.is_own_loader(value)) {
            self.loaders.push(scope);
        }
    }

    fn variable_of(&mut self, name: Node, written: Option<Node>, value: Option<Node>, scope: ScopeId) {
        let decl = DeclId::new(self.b.facts.decls.len());
        let source = self.b.term(Term::Unknown);
        self.pattern(name, source, Some(Binding { flags: Flags::default(), scope }));
        // Nothing reads itself to be made, so the `$state` of `const state = $state(0)` is something else.
        let prefixed = value.filter(|value| self.b.text(*value).starts_with(['$', '(']));
        let first = std::iter::successors(prefixed, |node| first_part(*node)).last();
        let maker = first.and_then(|first| Some(Name::new(self.b.text(first).strip_prefix('$')?)));
        let mut names = self.b.facts.decls.as_slice()[decl.index()..].iter().map(|each| self.b.facts.name(each.name));
        self.b.made.extend(maker.filter(|maker| names.any(|name| name == *maker)));
        let is_single = name.kind() == "identifier";
        // What the value declares belongs to the variable, so its identity does not depend on what stands before.
        self.b.enter_value(if is_single { self.b.facts.decls[decl].path } else { self.b.container() });
        let written = written.map(|written| self.node(written)).or_else(|| self.documented(name));
        let value = value.map(|value| self.value_of(value, is_single.then_some(decl), written));
        self.b.leave_container();
        self.b.facts.terms[source] = self.typed(written, value);
        // A name that starts with nothing gets its type from what it holds later.
        let is_empty = value.is_none_or(|value| self.b.facts.terms[value] == Term::Literal(Literal::Nothing));
        if is_single && written.is_none() && is_empty {
            self.b.facts.decls[decl].typing = Typing::Unknown;
        }
    }

    /// `using file = open()`, which the TypeScript grammar reads as an assignment that starts with the word. Those behind
    /// a comma declare a name as well. False for an ordinary assignment.
    pub(super) fn used_variable(&mut self, node: Node, left: Node, right: Node) -> bool {
        let list = node.parent().filter(|around| around.kind() == "sequence_expression");
        let mut first = list.and_then(first_part).unwrap_or(node);
        while let Some(inner) = first_part(first).filter(|_| first.kind() == "await_expression") {
            first = inner;
        }
        let is_using = first.child(0).is_some_and(|word| word.kind() == "using");
        if is_using {
            self.variable_of(left, None, Some(right), self.b.scope());
        }
        is_using
    }

    /// Takes note that the name under `target` gets a value.
    pub(super) fn give(&mut self, target: TermId, value: TermId) {
        if let Term::Name(id) = self.b.facts.terms[target] {
            self.given.push((id, value));
        }
    }

    /// Settles what the names of the file hold, once all values are known that the file gives them.
    pub(super) fn settle_values(&mut self) {
        let mut values = BTreeMap::<usize, Vec<TermId>>::new();
        for (id, value) in std::mem::take(&mut self.given) {
            let Use { name, scope, place, .. } = self.b.facts.uses[id];
            if let Some(decl) = self.b.meant(scope, name).0.filter(|_| place == Place::Bare) {
                values.entry(decl.index()).or_default().push(value);
                continue;
            }
            // Nobody knows the object, and another file can declare the name. A number or `null` has no members.
            let of = if let Place::Member(of) = place { self.b.facts.terms[of] } else { Term::Unknown };
            let is_own = matches!(of, Term::This { .. } | Term::Exports);
            if self.b.facts.is_untyped && !is_own && !matches!(self.b.facts.terms[value], Term::Literal(_)) {
                self.b.facts.given.push(name);
            }
        }
        self.b.facts.given.sort_unstable_by_key(|name| name.index());
        self.b.facts.given.dedup();
        for (decl, values) in values {
            self.hold(Id::new(decl), values);
        }
        if self.b.facts.is_untyped {
            self.forget_values();
        }
    }

    /// Says what a declaration holds that gets these values later. The compiler of TypeScript checks each of them against
    /// the first one, so there only a variable gets a type from them that starts without a type and without a value.
    /// Nobody checks JavaScript, so there it has to be the only value besides `null`, which has no members.
    fn hold(&mut self, id: DeclId, values: Vec<TermId>) {
        let is_untyped = self.b.facts.is_untyped;
        let Decl { kind, typing, .. } = self.b.facts.decls[id];
        if kind == DeclKind::Class && is_untyped {
            self.b.facts.decls[id].flags |= Flags::LOOSE;
        }
        let is_empty = typing == Typing::Unknown;
        if kind != DeclKind::Variable || !is_empty && !is_untyped {
            return;
        }
        let values: Vec<_> = values.into_iter().map(|value| self.b.kept(value)).collect();
        let terms = &self.b.facts.terms;
        let is_value = |value: &&TermId| terms[**value] != Term::Literal(Literal::Nothing);
        let is_checked = !is_untyped || is_empty && values.iter().filter(is_value).count() <= 1;
        let is_callable = values.iter().any(|value| matches!(terms[*value], Term::Function(_)));
        let (literals, mut all): (Vec<_>, Vec<_>) =
            values.into_iter().partition(|value| matches!(terms[*value], Term::Literal(_)));
        if all.is_empty() {
            all.extend(literals.first());
        }
        let is_known = is_checked && all.len() <= MAX_VALUES && all.iter().all(|value| terms[*value] != Term::Unknown);
        if is_callable {
            self.b.facts.decls[id].flags |= Flags::CALLABLE;
        }
        self.b.facts.decls[id].typing = if is_known {
            let all = self.b.list(&all);
            Typing::Value(self.b.term(Term::OneOf(all)))
        } else {
            Typing::Unknown
        };
    }

    /// Takes the type of its value from every JavaScript name that can get another one unseen: a member, which any code
    /// can reach, and a name that is declared twice.
    fn forget_values(&mut self) {
        for index in 0..self.b.facts.decls.len() {
            let id = Id::new(index);
            let Decl { name, kind, flags, scope, container, typing, .. } = self.b.facts.decls[id];
            // No other file can replace the value of a module: `module.exports = new App()`, `export default new App()`.
            let is_whole = ["default", "exports", WHOLE].contains(&self.b.facts.text(name));
            // `exports.run = other.run` is as good as the name that it repeats.
            let is_copy = matches!(typing, Typing::Value(value) if matches!(self.b.facts.terms[value], Term::Name(_)));
            if kind != DeclKind::Variable || container == EXPORTS_PATH && (is_whole || is_copy) {
                continue;
            }
            let first = self.b.meant(scope, name).0.filter(|_| !flags.has(Flags::MEMBER));
            if first != Some(id) {
                self.b.facts.decls[id].typing = Typing::Unknown;
                first.into_iter().for_each(|first| self.b.facts.decls[first].typing = Typing::Unknown);
            }
            if !self.b.facts.is_module && scope == Builder::module_scope() {
                self.b.facts.decls[id].flags |= Flags::LOOSE;
            }
        }
    }

    /// Reads the value that a declaration starts with.
    fn first_value(&mut self, node: Node, decl: Option<DeclId>, written: Option<TermId>) -> Option<TermId> {
        node.child_by_field_name("value").map(|value| self.value_of(value, decl, written))
    }

    /// Reads the value that a declaration holds from the start.
    pub(super) fn value_of(&mut self, value: Node, decl: Option<DeclId>, written: Option<TermId>) -> TermId {
        if decl.is_some() && FUNCTIONS.contains(&value.kind()) {
            self.holder = decl;
            return self.node(value);
        }
        // Without a written type nothing asks for the keys of a literal, so they only name its own properties.
        let expected = written.unwrap_or_else(|| self.b.term(Term::Literal(Literal::Nothing)));
        self.in_context(value, expected)
    }

    /// The term of something with a written type, a value, both or neither.
    fn typed(&mut self, written: Option<TermId>, value: Option<TermId>) -> Term {
        match (written, value) {
            (Some(ty), _) => Term::Cast(ty),
            (None, Some(value)) => {
                let value = self.b.kept(value);
                self.b.facts.terms[value]
            }
            (None, None) => Term::Unknown,
        }
    }

    pub(super) fn function(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let is_signature = node.kind() == "function_signature";
        let flags = if is_signature { Flags::SIGNATURE | Flags::PART } else { Flags::default() };
        let decl = self.b.declare(name, DeclKind::Function, flags);
        self.callable(node, Some(decl), Receiver::default());
    }

    /// Reads type parameters, parameters, return type and body of anything that can be called. Its holder names it.
    pub(super) fn callable(&mut self, node: Node, decl: Option<DeclId>, receiver: Receiver) -> SignatureId {
        let holder = self.holder.take();
        if let Some(holder) = holder.filter(|holder| self.b.facts.decls[*holder].kind == DeclKind::Variable) {
            self.b.facts.decls[holder].flags |= Flags::CALLABLE;
        }
        let decl = decl.or(holder);
        let outer = std::mem::replace(&mut self.receiver, receiver);
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        if self.factory == Some(node.id()) {
            self.loaders.push(scope);
        }
        self.b.facts.scopes[scope].decl = holder.or(decl);
        if node.kind() == "arrow_function" {
            self.b.facts.scopes[scope].unnamed = Unnamed::Arrow;
        }
        self.b.enter_value(decl.map_or(self.b.container(), |decl| self.b.facts.decls[decl].path));
        self.type_parameters(node);
        let construct_only = matches!(node.kind(), "constructor_type" | "construct_signature");
        let mut signature = Signature { max_args: Some(0), construct_only, ..Signature::default() };
        let mut params = Vec::new();
        let mut handed = self.handed.take().filter(|(function, _)| *function == node.id()).map(|(_, value)| value);
        let callback = self.callback.take().filter(|(function, _)| *function == node.id()).map(|(_, arg)| arg);
        let body = node.child_by_field_name("body");
        let mut param_flags = Flags::PARAMETER;
        if body.is_none() {
            param_flags |= Flags::OUTLINE_HIDDEN;
        }
        if let Some(single) = node.child_by_field_name("parameter") {
            let binding = Binding { flags: param_flags, scope };
            let source = match (handed, callback) {
                (Some(value), _) => value,
                (_, Some(of)) => {
                    let term = self.b.term(Term::Unknown);
                    self.b.facts.hints.push((term, Term::Element { of, part: Part::Nth(0) }));
                    term
                }
                _ => Builder::unknown(),
            };
            self.pattern(single, source, Some(binding));
            params.push(Builder::unknown());
            (signature.min_args, signature.max_args) = (1, Some(1));
        }
        for parameter in node.child_by_field_name("parameters").into_iter().flat_map(parts) {
            let hint = callback.map(|of| Term::Element { of, part: Part::Nth(params.len() as u32) });
            params.extend(self.parameter(parameter, handed.take(), hint, &mut signature, param_flags));
        }
        // Without a written type nothing is claimed about the result.
        let result = self.field(node, "return_type").or_else(|| self.field(node, "type"));
        let result = result.unwrap_or(Builder::unknown());
        signature.params = self.b.list(&params);
        signature.results = self.b.list(&[result]);
        match body {
            Some(block) if block.kind() == "statement_block" => self.children(block),
            Some(value) => {
                self.node(value);
            }
            None => {}
        }
        self.b.leave_container();
        self.b.leave();
        self.receiver = outer;
        let id = self.b.facts.signatures.push(signature);
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature.get_or_insert(id);
        }
        id
    }

    /// Declares a parameter that gets the value `handed`, counts it and returns its type. `this` is not one that a caller
    /// passes.
    fn parameter(
        &mut self,
        node: Node,
        handed: Option<TermId>,
        hint: Option<Term>,
        signature: &mut Signature,
        mut flags: Flags,
    ) -> Option<TermId> {
        for decorator in parts_of(node, "decorator") {
            self.node(decorator);
        }
        // JavaScript writes the pattern without a node around it.
        let is_wrapped = matches!(node.kind(), "required_parameter" | "optional_parameter");
        let pattern = if is_wrapped { node.child_by_field_name("pattern") } else { Some(node) };
        let Some(pattern) = pattern.filter(|pattern| pattern.kind() != "this") else {
            self.field(node, "type");
            return None;
        };
        let scope = self.b.scope();
        let source = self.b.term(Term::Unknown);
        let is_constructor = |id: DeclId| {
            self.b.facts.text(self.b.facts.decls[id].name) == "constructor" && self.receiver.class.is_some()
        };
        let is_property = self.b.facts.scopes[scope].decl.is_some_and(is_constructor) && can_be_field(node);
        if !is_property {
            self.b.lacks(pattern, Roles::DECLARES);
        }
        let class = self.b.facts.scopes[scope].parent.filter(|_| is_property).zip(self.receiver.class);
        if let Some((body, path)) = class {
            // `constructor(private store: Store)` declares a field with the same token.
            let flags = Flags::MEMBER | self.modifiers(node);
            let field = self.b.declare_in(pattern, DeclKind::Variable, flags, body, path);
            self.b.facts.decls[field].typing = Typing::Value(source);
        }
        if class.is_some() {
            flags |= Flags::UNLISTED;
        }
        self.pattern(pattern, source, Some(Binding { flags, scope }));
        let written = self.field(node, "type");
        let value = node.child_by_field_name("value");
        let is_rest = pattern.kind() == "rest_pattern";
        let is_optional = value.is_some() || matches!(node.kind(), "optional_parameter" | "assignment_pattern");
        signature.max_args = if is_rest { None } else { signature.max_args.map(|most| most.saturating_add(1)) };
        // Whatever stands before a required parameter must be passed as well.
        if let (false, false, Some(count)) = (is_rest, is_optional, signature.max_args) {
            signature.min_args = count;
        }
        let value = value.map(|value| self.in_context(value, written.unwrap_or(Builder::unknown())));
        self.b.facts.terms[source] = self.typed(written, value.or(handed));
        if let Some(hint) = hint.filter(|_| self.b.facts.terms[source] == Term::Unknown) {
            self.b.facts.hints.push((source, hint));
        }
        Some(written.unwrap_or(Builder::unknown()))
    }

    /// A class declaration or expression, which `owner` declares if it is exported as a value. The term means the class
    /// itself, as its static `this` does.
    pub(super) fn class(&mut self, node: Node, owner: Option<DeclId>) -> TermId {
        let whole = self.b.span(node);
        for decorator in parts_of(node, "decorator") {
            self.node(decorator);
        }
        let is_value = node.kind() == "class";
        if is_value {
            self.b.enter(ScopeKind::Block, whole);
        }
        let name = node.child_by_field_name("name");
        if let (Some(owner), Some(_)) = (owner, name) {
            self.b.bind_in(self.b.scope(), owner);
        }
        let decl = owner.or_else(|| name.map(|name| self.b.declare(name, DeclKind::Class, Flags::default())));
        if let Some(decl) = decl.filter(|_| node.kind() == "abstract_class_declaration") {
            self.b.facts.decls[decl].flags |= Flags::OVERRIDABLE;
        }
        let path = self.b.path_or_unnamed(decl);
        self.b.enter(ScopeKind::Head, whole);
        self.b.enter_container(path);
        self.type_parameters(node);
        let mut base = None;
        for clause in parts(node).filter(|part| part.kind() == "class_heritage").flat_map(parts) {
            match clause.kind() {
                "implements_clause" => self.bases(clause, path, BaseKind::Implements),
                "extends_clause" => {
                    for value in parts_of(clause, "value") {
                        let term = self.base(value, path, BaseKind::Extends);
                        base = base.or(Some(term));
                    }
                    for arguments in parts_of(clause, "type_arguments") {
                        self.children(arguments);
                    }
                }
                // JavaScript has no clause of its own around the base.
                _ => base = Some(self.base(clause, path, BaseKind::Extends)),
            }
        }
        if let Some(body) = node.child_by_field_name("body") {
            let private = parts(body).filter_map(|part| {
                let name = part.child_by_field_name("name").or_else(|| part.child_by_field_name("property"))?;
                (name.kind() == "private_property_identifier").then(|| self.b.spelled(name).1)
            });
            let private: Vec<_> = private.collect();
            let names: HashSet<_> = private.into_iter().map(|name| self.b.facts.name(name)).collect();
            let (has_private, first) = (!names.is_empty(), self.b.facts.decls.len());
            self.classes.push((path, names));
            self.members(body, path, decl, base);
            let own = self.b.facts.decls.as_slice()[first..].iter();
            let is_nominal = has_private
                || own.into_iter().any(|own| own.flags.has(Flags::GUARDED) && of_values(own.container) == path);
            if let Some(decl) = decl.filter(|_| is_nominal) {
                self.b.facts.decls[decl].flags |= marks::NOMINAL;
            }
            self.classes.pop();
        }
        self.b.leave_container();
        self.b.leave();
        if is_value {
            self.b.leave();
        }
        self.b.term(Term::This { class: path, instance: false })
    }

    fn base(&mut self, node: Node, of: TypePath, kind: BaseKind) -> TermId {
        let term = self.node(node);
        // Type arguments are no part of what is extended.
        let written =
            Some(node).filter(|node| node.kind() == "generic_type").and_then(|node| node.child_by_field_name("name"));
        let at = Some(self.b.span(written.unwrap_or(node)));
        self.b.base(of, kind, term, at);
        term
    }

    pub(super) fn bases(&mut self, clause: Node, of: TypePath, kind: BaseKind) {
        for ty in parts(clause) {
            self.base(ty, of, kind);
        }
    }

    pub(super) fn members(&mut self, body: Node, path: TypePath, decl: Option<DeclId>, base: Option<TermId>) {
        let scope = self.b.enter(ScopeKind::Type, self.b.span(body));
        self.b.facts.scopes[scope].decl = decl;
        self.b.enter_container(path);
        // Elsewhere the word is a mistake, and the member is an ordinary one.
        let can_be_static = body.kind() == "class_body";
        let mut rest = parts(body).peekable();
        while let Some(part) = rest.next() {
            let is_static = can_be_static && has_token(part, "static");
            let receiver = Receiver { class: Some(path), base, is_static };
            match part.kind() {
                "method_definition" | "method_signature" | "abstract_method_signature" => {
                    self.method(part, part, receiver)
                }
                "public_field_definition" | "field_definition" | "property_signature" => {
                    match rest.next_if(|next| goes_on(part, *next)) {
                        Some(callable) if self.is_construct(part) => {
                            self.exclude(part, Exclusion::Description);
                            self.callable(callable, None, receiver);
                        }
                        Some(callable) => self.method(part, callable, receiver),
                        None => self.member_field(part, receiver),
                    }
                }
                "call_signature" | "construct_signature" => {
                    self.callable(part, None, receiver);
                }
                "class_static_block" => {
                    let outer = std::mem::replace(&mut self.receiver, Receiver { is_static: true, ..receiver });
                    self.children(part);
                    self.receiver = outer;
                }
                _ => {
                    self.node(part);
                }
            }
        }
        self.b.leave_container();
        self.b.leave();
    }

    /// Whether a word that stands alone on its line is the `new` of a construct signature. With anything else beside it,
    /// it is the name of a method.
    fn is_construct(&self, field: Node) -> bool {
        let is_new = field.child_by_field_name("name").is_some_and(|name| self.b.text(name) == "new");
        is_new && field.child_count() == 1 && field.kind() == "property_signature"
    }

    /// Declares a member whose name is spelled out. A computed name is only read.
    fn member(&mut self, node: Node, kind: DeclKind, receiver: Receiver) -> Option<DeclId> {
        let key = node.child_by_field_name("name").or_else(|| node.child_by_field_name("property"))?;
        // A place in broken text where the parser misses a name.
        if key.byte_range().is_empty() {
            return None;
        }
        let Some(name) = key_name(key) else {
            // `[Symbol.iterator]() {}`: nobody finds it by a name, but it has code of its own.
            let head = kind == DeclKind::Function && key.kind() == "computed_property_name";
            let mut flags = Properties::from(Flags::MEMBER | self.modifiers(node));
            if head {
                flags |= marks::COMPUTED_KEY;
            }
            let decl = self.b.declare_in(key, kind, flags, self.b.scope(), self.b.container());
            if head {
                let scope = self.b.enter(ScopeKind::Head, self.b.span(key));
                self.b.facts.scopes[scope].decl = Some(decl);
            }
            self.naming(MEMBER, |ecma| ecma.children(key));
            if head {
                self.b.leave();
            }
            return Some(decl);
        };
        // A private name is read through the class around the code, which does not tell static ones apart.
        let is_private = name.kind() == "private_property_identifier";
        let container = self.b.container();
        let container = if receiver.is_static && !is_private { of_name(container) } else { container };
        Some(self.b.declare_in(name, kind, Flags::MEMBER | self.modifiers(node), self.b.scope(), container))
    }

    /// What the words around the name of a member say about it: `private name?`.
    fn modifiers(&self, member: Node) -> Flags {
        let mut flags = Flags::default();
        let anonymous = member.parent().is_some_and(|body| body.kind() == "object_type")
            && self.b.facts.scopes[self.b.scope()].decl.is_none();
        if anonymous {
            flags |= Flags::OUTLINE_HIDDEN;
        }
        let mut cursor = member.walk();
        for word in member.children(&mut cursor) {
            match word.kind() {
                "accessibility_modifier" if self.b.text(word) != "public" => flags |= Flags::GUARDED,
                "?" => flags |= Flags::OPTIONAL,
                _ => {}
            }
        }
        flags
    }

    /// A method. `named` holds its name, which is `node` itself unless the name stands on a line of its own.
    pub(super) fn method(&mut self, named: Node, node: Node, receiver: Receiver) {
        if named != node {
            for decorator in parts_of(named, "decorator") {
                self.node(decorator);
            }
        }
        let decl = self.member(named, DeclKind::Function, receiver);
        let signature = self.callable(node, decl, receiver);
        let Some(decl) = decl else { return };
        let is_overridable = node.kind() == "abstract_method_signature"
            || has_token(named, "override_modifier")
            || has_token(named, "abstract");
        let flags = &mut self.b.facts.decls[decl].flags;
        *flags |= Flags::METHOD;
        if node.child_by_field_name("body").is_none() {
            *flags |= Flags::SIGNATURE | Flags::PART;
        }
        if is_overridable {
            *flags |= Flags::OVERRIDABLE;
        }
        // An accessor is read like a field: a getter has the type it returns, a setter the type it takes.
        let Signature { params, results, .. } = self.b.facts.signatures[signature];
        let accessor = if has_token(node, "get") { Some(results) } else { has_token(node, "set").then_some(params) };
        if let Some(&ty) = accessor.and_then(|list| self.b.facts.list(list).first()) {
            self.b.facts.decls[decl].typing = Typing::Written(ty);
        }
    }

    fn member_field(&mut self, node: Node, receiver: Receiver) {
        for decorator in parts_of(node, "decorator") {
            self.node(decorator);
        }
        let decl = self.member(node, DeclKind::Variable, receiver);
        let outer = std::mem::replace(&mut self.receiver, receiver);
        let written = self.field(node, "type").or_else(|| self.documented(node));
        let value = self.first_value(node, decl, written);
        self.receiver = outer;
        let Some(decl) = decl else { return };
        let typed = self.typed(written, value);
        let source = self.b.term(typed);
        let decl = &mut self.b.facts.decls[decl];
        decl.typing = if typed == Term::Unknown { Typing::Unknown } else { Typing::Value(source) };
        if matches!(typed, Term::Cast(_) | Term::Name(_) | Term::Applied { .. }) && !decl.flags.has(Flags::CALLABLE) {
            decl.flags |= Flags::CHECK_CALLABLE;
        }
        if node.kind() == "property_signature" {
            decl.flags |= Flags::STRUCTURAL | Flags::PART;
        }
    }
}

/// Whether `next` is the rest of the method that `field` names. The parser library ends a member behind a name that stands
/// alone on its line, although the parameters follow on the next one.
fn goes_on(field: Node, next: Node) -> bool {
    let is_headless = next.kind() == "call_signature"
        || next.child_by_field_name("name").is_some_and(|name| name.byte_range().is_empty());
    let is_plain = ["type", "value"].iter().all(|part| field.child_by_field_name(part).is_none());
    let mut between = field.next_sibling().filter(|_| is_headless && is_plain);
    while let Some(comment) = between.filter(Node::is_extra) {
        between = comment.next_sibling();
    }
    between == Some(next)
}
