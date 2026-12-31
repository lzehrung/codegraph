//! Receivers, argument lists and expressions that produce values.
use super::*;

impl Kotlin<'_, '_> {
    pub(super) fn builtin(&mut self, name: &str) -> TermId {
        let name = self.b.name(name);
        let ty = self.b.term(Term::BuiltIn(name));
        self.b.term(Term::Cast(ty))
    }
    pub(super) fn literal(&mut self, node: Node) -> TermId {
        self.children(node);
        let value = self.b.text(node);
        self.builtin(match node.kind() {
            "character_literal" => "Char",
            "number_literal" if value.ends_with('L') => "Long",
            "number_literal" if value.ends_with(['u', 'U']) => "UInt",
            "number_literal" if value.starts_with("0x") || value.starts_with("0X") => "Int",
            "number_literal" if value.ends_with(['f', 'F']) => "Float",
            "number_literal" if value.contains(['.', 'e', 'E']) => "Double",
            "number_literal" => "Int",
            _ => "String",
        })
    }
    pub(super) fn unary(&mut self, node: Node) -> TermId {
        let term = self.content(node);
        if has(node, "++") || has(node, "--") {
            self.b.set_usage(term, Usage::Write);
            self.wrote(term, Builder::unknown());
        }
        if has(node, "!!") {
            return self.b.term(Term::Dereference(term));
        }
        if has(node, "!") {
            self.builtin("Boolean")
        } else {
            term
        }
    }
    pub(super) fn infix(&mut self, node: Node) -> TermId {
        let mut items = parts(node);
        let (Some(a), Some(name), Some(b)) = (items.next(), items.next(), items.next()) else {
            return Builder::unknown();
        };
        let of = self.node(a);
        let callee = self.b.name_term(name, Place::Member(of), Usage::Call(Some(1)));
        let value = self.node(b);
        let args = self.b.list(&[value]);
        self.b.term(Term::Call { callee, args })
    }
    pub(super) fn label_use(&mut self, label: Node) {
        let name = self.b.spelled(label).1;
        let target = self.lambdas.iter().rev().find(|entry| entry.label == Some(name));
        let is_around = |(_, scope): (ScopeId, &Scope)| scope.decl.is_some_and(|id| self.b.facts.decls[id].name == name);
        if target.is_none() && !self.b.facts.scopes_from(self.b.scope()).any(is_around) {
            // `this@size` in the accessor of an extension property names that property.
            self.b.add_use_as(label, name, Place::Unplaced, Usage::Read);
            return;
        }
        let place = match target {
            Some(entry) if entry.callee == Builder::unknown() => Place::Label,
            Some(entry) => Place::Key(entry.callee),
            None => Place::Key(Builder::unknown()),
        };
        self.b.add_use_as(label, name, place, Usage::Qualifier);
    }
    pub(super) fn receiver(&mut self, node: Node) -> TermId {
        let label = child(node, "identifier");
        let name = label.map(|label| self.b.spelled(label).1);
        let use_id = self.b.add_use(node, Place::Bare, Usage::Read);
        if let Some(label) = label {
            self.label_use(label);
        }
        let mut selected = None;
        for (id, scope) in self.b.facts.scopes_from(self.b.scope()) {
            if !matches!(scope.kind, ScopeKind::Function | ScopeKind::Type) {
                continue;
            }
            let Some(Opening::MembersOf(term)) = scope.opening else {
                continue;
            };
            let owner = scope.decl.map(|decl| self.b.facts.decls[decl].name);
            let lambda = || self.lambdas.iter().rev().find(|entry| entry.scope == id).and_then(|entry| entry.label);
            if name.is_none() || owner.or_else(lambda) == name {
                selected = Some((id, term, scope.unnamed));
                break;
            }
        }
        let Some((scope, term, unnamed)) = selected else {
            return Builder::unknown();
        };
        if label.is_some() {
            self.b.facts.uses[use_id].scope = scope;
        }
        if unnamed == Unnamed::Lambda {
            // A plain callback has no receiver of its own. Its this can
            // instead denote an enclosing instance, if known.
            let name = self.b.term(Term::Name(use_id));
            let outer = self.b.term(Term::Cast(name));
            return self.b.term(Term::Either(term, outer));
        }
        term
    }
    pub(super) fn bare(&mut self, node: Node, usage: Usage) -> TermId {
        if node.kind() == "identifier" && token(node, self.b.source).is_some_and(|word| word.end > node.end_byte()) {
            return Builder::unknown();
        }
        // The grammar can split a lambda's leading (item).price into a
        // rejected parameter list ending at the dot and a bare price.
        if !self.lambdas.is_empty() && self.b.source[..node.start_byte()].trim_end().ends_with('.') {
            let mut head = node;
            while let Some(parent) = head.parent().filter(|p| p.start_byte() == head.start_byte()) {
                head = parent;
            }
            if let Some(error) = head.prev_named_sibling().filter(Node::is_error) {
                let list = child(error, "multi_variable_declaration").filter(|n| n.named_child_count() == 1);
                let item = list.and_then(first_part).filter(|n| n.named_child_count() == 1);
                let Some(name) = item.and_then(|n| child(n, "identifier")) else { return Builder::unknown() };
                let mut of = self.bare(name, Usage::Read);
                if has(error, "?") {
                    of = self.b.term(Term::Dereference(of));
                }
                return self.b.name_term(node, Place::Member(of), usage);
            }
        }
        let text = self.b.text(node);
        let place = match text {
            "null" | "true" | "false" | "break" | "continue" => Place::Excluded(Exclusion::Description),
            _ => Place::Bare,
        };
        let term = self.b.name_term(node, place, usage);
        if matches!(text, "true" | "false") {
            return self.builtin("Boolean");
        }
        if usage != Usage::Read {
            return term;
        }
        if text == "it" {
            if let Some(Lambda { scope, implicit: Some(input), .. }) = self.lambdas.last() {
                let binding = self.b.declaring_scope("it");
                if !self
                    .b
                    .facts
                    .scopes_from(self.b.scope())
                    .take_while(|(id, _)| id != scope)
                    .any(|(id, _)| Some(id) == binding)
                {
                    if let Term::Name(id) = self.b.facts.terms[term] {
                        self.b.facts.uses[id].place = Place::Key(Builder::unknown());
                    }
                    return *input;
                }
            }
        }
        self.refined(term).unwrap_or(term)
    }
    pub(super) fn content(&mut self, node: Node) -> TermId {
        let mut items = parts(node);
        let Some(first) = items.next() else {
            return Builder::unknown();
        };
        let value = self.node(first);
        for part in items {
            self.node(part);
        }
        value
    }
    // A safe call unwraps its receiver, not its result. Flatten T?? to T?.
    fn nullable(&mut self, term: TermId) -> TermId {
        let inner = self.b.term(Term::Dereference(term));
        self.b.term(Term::Pointer(inner))
    }
    pub(super) fn navigation(&mut self, node: Node, usage: Usage) -> TermId {
        let mut parts = parts(node);
        let Some(first) = parts.next() else {
            return Builder::unknown();
        };
        // The grammar puts the prefix of `!a.f(x)` on `a` rather than the call.
        let mut term =
            if first.kind() == "unary_expression" && has(first, "!") { self.content(first) } else { self.node(first) };
        if has(node, "?.") {
            term = self.b.term(Term::Dereference(term));
        }
        let usage = if has(node, "::") {
            // `T::class` asks for the type behind a type parameter.
            let is_parameter = |b: &Builder, id: UseId| {
                let (decl, _) = b.meant(b.scope(), b.facts.uses[id].name);
                decl.is_some_and(|decl| b.facts.decls[decl].flags.has(Flags::TYPE_PARAMETER))
            };
            if matches!(self.b.facts.terms[term], Term::Name(id) if is_parameter(self.b, id)) {
                self.b.set_usage(term, Usage::Type);
            }
            term = self.b.term(Term::Cast(term));
            Usage::ElementName
        } else {
            usage
        };
        for part in parts {
            if part.kind() == "identifier" {
                term = self.b.name_term(part, Place::Member(term), usage);
                if usage == Usage::ElementName {
                    enum_reader(self.b, term, List::default(), &self.enum_aliases, || None);
                }
            } else {
                self.node(part);
            }
        }
        if has(node, "?.") && !matches!(usage, Usage::Call(_)) {
            self.nullable(term)
        } else {
            term
        }
    }
    pub(super) fn assign(&mut self, node: Node) {
        let mut items = parts(node);
        let Some(left) = items.next() else { return };
        let target = match left.kind() {
            "identifier" => self.bare(left, Usage::Write),
            "navigation_expression" => self.navigation(left, Usage::Write),
            _ => self.node(left),
        };
        let start = self.flow.guards.len();
        // Check a self-dependent write against the type it must preserve.
        if let Some(id) = self.local(target).filter(|id| {
            self.flow.mutable.contains(id) && !self.flow.writes.contains_key(id) && self.refined(target).is_none()
        }) {
            if let Typing::Value(value) = self.b.facts.decls[id].typing {
                self.flow.guards.push((self.b.function_scope(), id, value));
            }
        }
        let value = items.map(|part| self.node(part)).last().unwrap_or_else(Builder::unknown);
        self.flow.guards.truncate(start);
        self.wrote(target, if has(node, "=") { value } else { Builder::unknown() });
    }
    pub(super) fn arguments(&mut self, args: Node, list: &mut Vec<(TermId, Tag)>, names: &mut Vec<UseId>) {
        self.call_arguments(args, list, names, Builder::unknown());
    }
    fn call_arguments(&mut self, args: Node, list: &mut Vec<(TermId, Tag)>, names: &mut Vec<UseId>, callee: TermId) {
        for arg in parts(args) {
            let mut tag = Tag::default();
            let mut value = Builder::unknown();
            let named = has(arg, "=");
            for part in parts(arg) {
                if named && part.kind() == "identifier" && tag.label.is_none() {
                    let id = self.b.add_use(part, Place::Argument(Builder::unknown()), Usage::Read);
                    tag.label = Some(self.b.facts.uses[id].name);
                    names.push(id);
                } else {
                    if part.kind() == "spread_expression" {
                        tag.marks = Marks::MANY;
                    }
                    if part.kind() == "lambda_literal" {
                        self.callback = Some((callee, list.len() as u32));
                    }
                    value = self.node(part);
                    if matches!(part.kind(), "number_literal" | "unary_expression") {
                        value = self.small_number(part, value);
                    }
                }
            }
            list.push((value, tag));
        }
    }
    /// The argument `5` is an `Int` that can stand for a `Short` and for a `Byte` too. One more cast around the type says the
    /// first, and another one says both.
    fn small_number(&mut self, node: Node, mut value: TermId) -> TermId {
        let text = self.b.text(node).replace('_', "");
        let (digits, radix) = match text.get(..2) {
            Some("0x" | "0X") => (&text[2..], 16),
            Some("0b" | "0B") => (&text[2..], 2),
            _ => (text.as_str(), 10),
        };
        let Ok(number) = i64::from_str_radix(digits, radix) else { return value };
        for fits in [i16::try_from(number).is_ok(), i8::try_from(number).is_ok()] {
            if fits {
                value = self.b.term(Term::Cast(value));
            }
        }
        value
    }
    /// What `this(...)` or `super(...)` behind the head of a constructor runs.
    fn constructed(&mut self, node: Node) -> TermId {
        if has(node, "super") {
            if let [base] = self.parents[..] {
                return base;
            }
            let bases = self.b.list(&self.parents);
            return self.b.term(Term::Union(bases));
        }
        let class = self.b.facts.scopes_from(self.b.scope()).find(|(_, scope)| scope.kind == ScopeKind::Type);
        let class = class.filter(|_| has(node, "this")).map(|(_, scope)| scope.container);
        class.map_or_else(Builder::unknown, |class| self.b.term(Term::This { class, instance: false }))
    }
    pub(super) fn call(&mut self, node: Node) -> TermId {
        let Some(first) = first_part(node) else {
            return Builder::unknown();
        };
        // A trailing lambda wraps the previous call. It still fills that call's last slot.
        let trailing = child(node, "annotated_lambda");
        let call =
            if trailing.is_some() && first.kind() == "call_expression" && child(first, "value_arguments").is_some() {
                first
            } else {
                node
            };
        let mut parts = parts(call);
        let Some(head) = parts.next() else {
            return Builder::unknown();
        };
        let head =
            if head.kind() == "unary_expression" && has(head, "!") { first_part(head).unwrap_or(head) } else { head };
        let mut callee = match head.kind() {
            "identifier" => self.bare(head, Usage::Call(None)),
            "navigation_expression" => self.navigation(head, Usage::Call(None)),
            "value_arguments" => self.constructed(node),
            _ => self.node(head),
        };
        let original = callee;
        let mut list = Vec::new();
        let mut names = Vec::new();
        for part in Some(head).filter(|p| p.kind() == "value_arguments").into_iter().chain(parts) {
            match part.kind() {
                "value_arguments" => self.call_arguments(part, &mut list, &mut names, original),
                "type_arguments" => callee = self.applied(Some(part), callee),
                "annotated_lambda" => {}
                _ => {
                    self.node(part);
                }
            }
        }
        if let Some(lambda) = trailing {
            let test = self.flow.test;
            self.callback = Some((original, list.len() as u32));
            let value = self.content(lambda);
            self.callback = None;
            self.flow.test = test;
            list.push((value, Tag { marks: Marks::BEHIND, ..Tag::default() }));
        }
        let count = (!list.iter().any(|(_, tag)| tag.marks.has(Marks::MANY))).then_some(list.len() as u16);
        if !is_type(head) && head.kind() != "value_arguments" {
            self.b.set_usage(original, Usage::Call(count));
        }
        let args = self.b.tagged(&list);
        enum_reader(self.b, callee, args, &self.enum_aliases, || {
            let last = crate::engine::facts::parts(child(call, "value_arguments")?).last()?;
            crate::engine::facts::parts(last).last()
        });
        let call = self.b.term(Term::Call { callee, args });
        let copy = !names.is_empty()
            && name_in(&self.b.facts, callee).is_some_and(|id| self.b.facts.text(self.b.facts.uses[id].name) == "copy");
        for id in names {
            self.b.facts.uses[id].place = if copy { Place::Key(call) } else { Place::Argument(call) };
        }
        if has(head, "?.") {
            self.nullable(call)
        } else {
            call
        }
    }

    /// The grammar can read `get<Page> { ... }` and `enumValueOf<Suit>(s)`
    /// as nested comparisons. Require joined brackets to distinguish them.
    pub(super) fn generic_call(&mut self, node: Node) -> Option<TermId> {
        let left = first_part(node).filter(|p| p.kind() == "binary_expression")?;
        let is_given = |p: &Node| matches!(p.kind(), "lambda_literal" | "labeled_expression" | "parenthesized_expression");
        let body = parts(node).nth(1).filter(is_given)?;
        let mut operands = parts(left);
        let (head, arg) = (operands.next()?, operands.next()?);
        let parenthesized = body.kind() == "parenthesized_expression";
        if !matches!(arg.kind(), "identifier" | "navigation_expression")
            || &self.b.source[head.end_byte()..arg.start_byte()] != "<"
            || !has(node, ">")
            || parenthesized && &self.b.source[arg.end_byte()..body.start_byte()] != ">"
        {
            return None;
        }
        let callee = match head.kind() {
            "identifier" => self.bare(head, Usage::Call(None)),
            "navigation_expression" => self.navigation(head, Usage::Call(None)),
            _ => self.node(head),
        };
        self.b.set_usage(callee, Usage::Call(Some(1)));
        let ty = if arg.kind() == "identifier" {
            self.b.name_term(arg, Place::Bare, Usage::Type)
        } else {
            self.user_type(arg)
        };
        self.callback = (!parenthesized).then_some((callee, 0));
        let value = self.node(body);
        self.callback = None;
        let types = self.b.list(&[ty]);
        let applied = self.b.term(Term::Applied { base: callee, args: types });
        let marks = if parenthesized { Marks::default() } else { Marks::BEHIND };
        let args = self.b.tagged(&[(value, Tag { marks, ..Tag::default() })]);
        if parenthesized {
            enum_reader(self.b, applied, args, &self.enum_aliases, || first_part(body));
        }
        Some(self.b.term(Term::Call { callee: applied, args }))
    }

    // The grammar may read an unbraced if-branch as the call `for (x in xs)`,
    // with the body either in an infix expression or in the next statement.
    fn loop_header<'t>(&self, branch: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        let call = if branch.kind() == "infix_expression" { first_part(branch)? } else { branch };
        if call.kind() != "call_expression" || self.b.text(first_part(call)?) != "for" {
            return None;
        }
        let arg = first_part(child(call, "value_arguments")?)?;
        let test = child(arg, "in_expression")?;
        let name = first_part(test).filter(|n| n.kind() == "identifier")?;
        Some((name, parts(test).nth(1)?))
    }
    fn split_loop(&mut self, branch: Node, name: Node, input: Node, body: Option<Node>) {
        let end = body.unwrap_or(branch).end_byte();
        self.b.enter(ScopeKind::Block, self.b.byte_span(&(name.start_byte()..end)));
        let local = self.b.declare(name, DeclKind::Variable, Flags::LOCAL);
        self.b.facts.decls[local].visible_from = self.b.span(input).end;
        let of = self.node(input);
        let each = self.b.term(Term::Element { of, part: Part::Each });
        self.b.facts.decls[local].typing = Typing::Value(each);
        if let Some(body) = body {
            self.statement(body);
        } else {
            for part in parts(branch).skip(1) {
                self.node(part);
            }
        }
        self.b.leave();
    }
    pub(super) fn lambda(&mut self, node: Node, expected: Option<TermId>) -> TermId {
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].unnamed = Unnamed::Lambda;
        let (callee, index) = self.callback.take().unwrap_or((Builder::unknown(), 0));
        // A written label shadows the call's implicit label, even with the same spelling.
        let written = node.parent().and_then(|a| child(a, "label"));
        let (label, target) = if let Some(label) = written {
            let declared = self.b.declare(label, DeclKind::Label, Flags::LOCAL);
            (Some(self.b.facts.decls[declared].name), Builder::unknown())
        } else {
            (name_in(&self.b.facts, callee).map(|id| self.b.facts.uses[id].name), callee)
        };
        let argument = expected.unwrap_or_else(|| self.b.term(Term::Element { of: callee, part: Part::Nth(index) }));
        let receiver = self.b.term(Term::Element { of: argument, part: Part::Key });
        self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(receiver));
        let implicit = child(node, "lambda_parameters")
            .is_none()
            .then(|| self.b.term(Term::Element { of: argument, part: Part::Nth(0) }));
        self.lambdas.push(Lambda { scope, label, callee: target, implicit });
        let mut result = Builder::unknown();
        let start = self.flow.guards.len();
        let mut parameters = Vec::new();
        let mut body = None;
        for part in parts(node) {
            if part.kind() == "lambda_parameters" {
                for each in parts(part) {
                    let input = self.b.term(Term::Element { of: argument, part: Part::Nth(parameters.len() as u32) });
                    self.pattern(each, Flags::PARAMETER.into(), 0, scope, |_| input);
                    parameters.push(input);
                }
            } else {
                if body.is_none() {
                    body = Some(self.b.enter(ScopeKind::Block, self.b.span(node)));
                }
                result = self.node(part);
            }
        }
        if body.is_some() {
            self.b.leave();
        }
        self.b.leave();
        self.flow.guards.truncate(start);
        self.lambdas.pop();
        let count = parameters.len() as u16;
        let params = self.b.list(&parameters);
        let results = self.b.list(&[result]);
        let signature = Signature { params, results, min_args: count, max_args: Some(count), ..Signature::default() };
        let id = self.b.facts.signatures.push(signature);
        self.b.term(Term::Function(id))
    }

    pub(super) fn subject(&mut self, node: Node) -> Option<DeclId> {
        let mut binding = None;
        let mut value = Builder::unknown();
        for part in parts(node) {
            if is_binding(part) {
                binding = self.binding(part, Flags::LOCAL.into(), self.b.span(node).end, self.b.scope());
            } else {
                self.flow.is_this = self.b.text(part) == "this";
                value = self.node(part);
            }
        }
        if let Some(id) = binding {
            if self.b.facts.decls[id].typing == Typing::Unknown {
                self.b.facts.decls[id].typing = Typing::Value(value);
            }
        }
        binding.or_else(|| self.local(value))
    }
    pub(super) fn block(&mut self, node: Node) -> TermId {
        if node.kind() == "when_expression" && node.has_error() {
            return Builder::unknown();
        }
        let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
        let start = self.flow.guards.len();
        let is_this = std::mem::take(&mut self.flow.is_this);
        let mut subject = None;
        let mut result = Builder::unknown();
        let mut choices = Vec::new();
        let mut caught = None;
        let mut contents = parts(node);
        while let Some(part) = contents.next() {
            if part.kind() == "if_expression" {
                let branch = parts(part).last();
                if let Some((branch, (name, input))) = branch.and_then(|b| self.loop_header(b).map(|p| (b, p))) {
                    for earlier in parts(part).take_while(|p| *p != branch) {
                        self.node(earlier);
                    }
                    let body = if branch.kind() == "infix_expression" { None } else { contents.next() };
                    self.split_loop(branch, name, input, body);
                    continue;
                }
            }
            // A statement can have its own KDoc. Declarations below attach
            // theirs to a new scope that also knows their type and value parameters.
            if !matches!(
                part.kind(),
                "class_declaration"
                    | "object_declaration"
                    | "type_alias"
                    | "function_declaration"
                    | "property_declaration"
            ) {
                self.documented(part, scope);
            }
            match (node.kind(), part.kind()) {
                ("catch_block", "identifier") if self.b.text(part) == "_" => {
                    self.b.add_use(part, Place::Excluded(Exclusion::Blank), Usage::Write);
                }
                ("catch_block", "identifier") => {
                    caught = Some(self.b.declare(part, DeclKind::Variable, Flags::LOCAL));
                }
                ("catch_block", _) if is_type(part) => {
                    let ty = self.node(part);
                    if let Some(id) = caught {
                        self.b.facts.decls[id].typing = Typing::Written(ty);
                    }
                }
                ("for_statement", _) if is_binding(part) => {
                    if let Some(input) = contents.next() {
                        self.pattern(part, Flags::LOCAL.into(), self.b.span(input).end, scope, |this| {
                            let of = this.node(input);
                            this.b.term(Term::Element { of, part: Part::Each })
                        });
                    }
                }
                (_, "label") if matches!(self.b.text(part), "break@" | "continue@") => {}
                (_, "label") => {
                    self.b.declare(part, DeclKind::Label, Flags::LOCAL);
                }
                ("labeled_expression", "identifier")
                    if first_part(node).is_some_and(|first| matches!(self.b.text(first), "break@" | "continue@")) =>
                {
                    self.b.add_use(part, Place::Label, Usage::Read);
                }
                (_, "when_subject") => subject = self.subject(part),
                (_, "when_entry") => choices.push(self.entry_result(part, subject)),
                _ => result = self.statement(part),
            }
        }
        self.flow.guards.truncate(start);
        self.flow.is_this = is_this;
        self.b.leave();
        if choices.is_empty() {
            result
        } else {
            self.options(&choices)
        }
    }
    pub(super) fn options(&mut self, choices: &[TermId]) -> TermId {
        let list = self.b.list(choices);
        self.b.term(Term::OneOf(list))
    }
    pub(super) fn alternatives(&mut self, node: Node) -> TermId {
        let mut values = Vec::new();
        for part in parts(node) {
            let value = self.node(part);
            if part.kind() != "finally_block" {
                values.push(value);
            }
        }
        self.options(&values)
    }
}
