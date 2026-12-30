//! Python statements: what they bind, and in which order their parts run.

use super::*;

impl<'s> Python<'_, 's> {
    /// Reads a statement that needs its own rule, or returns false.
    pub(super) fn statement(&mut self, node: Node) -> bool {
        match node.kind() {
            "assignment" => {
                self.assignment(node);
            }
            "augmented_assignment" => self.augmented(node),
            "if_statement" => self.condition(node),
            "while_statement" => self.repetition(node),
            "for_statement" => self.iteration(node),
            "try_statement" => self.attempt(node),
            "with_statement" => self.managed(node),
            "match_statement" => self.selection(node),
            "as_pattern" => self.binding(node, false),
            "break_statement" => self.b.flow.leave(Exit::Loop),
            "continue_statement" => self.b.flow.leave(Exit::Round),
            "return_statement" | "raise_statement" => {
                self.children(node);
                self.b.flow.leave(Exit::Function);
            }
            "delete_statement" => parts(node).for_each(|target| self.delete(target)),
            "global_statement" => parts(node).for_each(|name| self.global(name)),
            "nonlocal_statement" => parts(node).for_each(|name| self.nonlocal(name)),
            "import_statement" | "import_from_statement" | "future_import_statement" => {
                let is_outermost = node.parent().is_none_or(|around| around.kind() == "module");
                self.way = if is_outermost { Way::Plain } else { Way::Within };
                match node.kind() {
                    "import_statement" => parts(node).for_each(|clause| self.import(clause)),
                    _ => self.import_from(node),
                }
            }
            "decorated_definition" => self.decorated(node),
            "function_definition" => self.function(node, &[]),
            "class_definition" => self.class(node, &[]),
            "type_alias_statement" => self.type_alias(node),
            _ => return false,
        }
        true
    }

    /// `left: type = right`, whose right side can be another assignment. Gives the value.
    fn assignment(&mut self, node: Node) -> TermId {
        let [left, ty, right] = ["left", "type", "right"].map(|field| node.child_by_field_name(field));
        let Some(left) = left else { return Builder::unknown() };
        let is_name = left.kind() == "identifier";
        // The text writes the value behind the names that take it or a part of it.
        let source = self.b.term(Term::Unknown);
        let (written, held) = match right {
            None if is_name => (self.note(left), Held::default()),
            _ => self.held(|python| python.target(left, source)),
        };
        self.repeated = written.zip(right).and_then(|((decl, _), right)| self.repeating(left, right, decl));
        let ty = ty.map(|ty| (ty, self.annotation(ty)));
        let is_alias = ty.is_some_and(|(ty, _)| self.b.text(ty).ends_with("TypeAlias"));
        let value = match right {
            Some(right) if right.kind() == "assignment" => self.assignment(right),
            Some(right) if is_name && self.is_list(left) => self.list(right),
            Some(right) if is_alias => self.within(Strings::Types, |python| python.node(right)),
            Some(right) => self.node(right),
            None => Builder::unknown(),
        };
        let value = self.b.kept(value);
        self.b.facts.terms[source] =
            if left.kind() == "attribute" { self.outward(value, 0) } else { self.b.facts.terms[value] };
        self.b.release(held);
        if let Some(((decl, _), right)) = written.zip(right).filter(|_| is_name && ty.is_none()) {
            self.outgrow(decl, right);
        }
        // An alias is what its value says.
        if let Some(((decl, _), (written, ty))) = written.zip(ty).filter(|_| !is_alias) {
            self.typing(decl, Typing::Written(ty));
            if is_name && right.is_some() {
                self.b.written_value(decl, Typing::Written(ty));
            }
            self.field_of_class(decl, (written, ty), right);
        }
        value
    }

    /// Forgets the written type of a variable that gets a value of another class: nothing holds a program to it.
    fn outgrow(&mut self, decl: DeclId, value: Node) {
        let Typing::Written(ty) = self.b.facts.decls[decl].typing else { return };
        let Some(made) = value.child_by_field_name("function").filter(|_| value.kind() == "call") else { return };
        let made = last_name(self.b, made);
        if made.starts_with(char::is_uppercase) && !self.names(ty, made) {
            self.typing(decl, Typing::Value(Builder::unknown()));
        }
    }

    /// Whether a written type names a class: `Row`, `Row | None`, `Optional[Row]`.
    fn names(&self, ty: TermId, class: &str) -> bool {
        let facts = &self.b.facts;
        let in_list = |list: List| facts.lists[list.range()].iter().any(|ty| self.names(*ty, class));
        match facts.terms[ty] {
            Term::Name(id) => facts.text(facts.uses[id].name) == class,
            Term::Applied { base, args } => self.names(base, class) || in_list(args),
            Term::Union(list) | Term::OneOf(list) => in_list(list),
            _ => false,
        }
    }

    fn augmented(&mut self, node: Node) {
        let [left, right] = ["left", "right"].map(|field| node.child_by_field_name(field));
        let Some((left, right)) = left.zip(right) else { return };
        if left.kind() != "identifier" {
            self.change(left, Usage::Write);
            self.node(right);
            return;
        }
        let (written, held) = self.held(|python| {
            let written = python.write(left);
            if let Some((decl, _)) = written {
                python.b.written_value(decl, Typing::Unknown);
            }
            written
        });
        if self.is_list(left) {
            self.list(right)
        } else {
            self.node(right)
        };
        // The class of what was there before says what comes out.
        if let Some((decl, is_first)) = written {
            self.gains(decl, Builder::unknown(), is_first);
        }
        self.b.release(held);
    }

    /// Reads what a value goes to. This says which variable a single name is, and whether it is declared here.
    pub(super) fn target(&mut self, node: Node, source: TermId) -> Option<(DeclId, bool)> {
        self.b.arrive(node);
        match node.kind() {
            "identifier" => {
                let written = self.write(node);
                if let Some((decl, is_first)) = written {
                    self.b.written_value(decl, Typing::Value(source));
                    self.gains(decl, source, is_first);
                }
                return written;
            }
            "attribute" => return self.give(node, source, Usage::Write, true),
            "as_pattern_target" | "parenthesized_expression" => {
                return first_part(node).and_then(|inner| self.target(inner, source));
            }
            "list_splat_pattern" | "list_splat" => {
                let rest = self.b.term(Term::Sequence(Builder::unknown()));
                first_part(node).and_then(|inner| self.target(inner, rest));
            }
            "pattern_list" | "tuple_pattern" | "list_pattern" | "tuple" | "list" | "expression_list" => {
                let mut is_behind = false;
                for (index, part) in (0..).zip(parts(node)) {
                    // Nobody counts what `*rest` takes.
                    let item = Term::Element { of: source, part: Part::Nth(index) };
                    let item = if is_behind { Builder::unknown() } else { self.b.term(item) };
                    is_behind |= part.kind().starts_with("list_splat");
                    self.target(part, item);
                }
            }
            _ => {
                self.node(node);
            }
        }
        None
    }

    /// Takes note of a value that code gives to an attribute. `self.name = value` in a method declares it for the class, unless
    /// the class has it already, or the code only changes what is there.
    fn give(&mut self, node: Node, source: TermId, usage: Usage, declares: bool) -> Option<(DeclId, bool)> {
        let (object, name) = node.child_by_field_name("object").zip(node.child_by_field_name("attribute"))?;
        let of = self.before_dot(object, name);
        let spelled = self.b.spelled(name).1;
        let own = self.receiver.filter(|receiver| self.is_receiver(object, receiver));
        let Some(Receiver { class, body, name: receiver, is_class }) = own else {
            self.b.add_use(name, Place::Member(of), usage);
            self.b.lacks(name, Roles::DECLARES);
            self.given.push((spelled, source));
            return None;
        };
        let spot = (body, self.b.facts.name(spelled));
        let known = self.attribute_so_far(body, spot.1);
        if known.is_some() || !declares || self.b.binds(body, spot.1) {
            self.b.add_use(name, Place::Member(of), usage);
            self.b.lacks(name, Roles::DECLARES);
            match known {
                Some(known) => self.gains(known, source, false),
                None => self.given.extend((!declares).then_some((spelled, source))),
            }
            return None;
        }
        // Only the values of the class have it, unless a method gives it to the class.
        let is_class = is_class || self.b.known(self.b.text(object)) != Some(receiver);
        let flags = if is_class { Flags::MEMBER } else { Flags::MEMBER | Flags::OPTIONAL };
        let decl = self.b.declare_in(name, DeclKind::Variable, flags, body, class);
        self.attributes.insert(spot, decl);
        self.gains(decl, source, true);
        if self.classes.get(&class).is_some_and(|class| !class.bases.is_empty()) {
            // A class above can have the attribute already.
            let above = self.super_of(class);
            let above = self.b.term(above);
            self.b.add_use(name, Place::Also(above), Usage::Write);
        } else {
            self.b.lacks(name, Roles::KEY);
        }
        Some((decl, true))
    }

    /// A value as other files can read it, which do not know the names inside of a function.
    pub(super) fn outward(&mut self, value: TermId, depth: u32) -> Term {
        let term = self.b.facts.terms[value];
        let id = match term {
            Term::Name(id) if self.b.facts.uses[id].place == Place::Bare => id,
            Term::OneOf(list) if depth < 4 => {
                let each: Vec<_> = self.b.facts.list(list).to_vec();
                let each: Vec<_> = each.into_iter().map(|one| self.outward(one, depth + 1)).collect();
                let each: Vec<_> = each.into_iter().map(|one| self.b.term(one)).collect();
                return Term::OneOf(self.b.list(&each));
            }
            _ => return term,
        };
        let name = self.b.facts.uses[id].name;
        let scope = self.home(name).map(|home| home.scope).filter(|scope| *scope != Builder::module_scope());
        let known = scope.and_then(|scope| self.variables.get(&(scope, self.b.facts.name(name))));
        match known.map(|known| self.b.facts.decls[*known].typing) {
            Some(Typing::Written(ty)) => Term::Cast(ty),
            Some(Typing::Value(value)) if depth < 4 => self.outward(value, depth + 1),
            Some(_) => Term::Unknown,
            None => term,
        }
    }

    fn delete(&mut self, node: Node) {
        match node.kind() {
            "identifier" => {
                let id = self.b.add_use(node, Place::Bare, Usage::Read);
                let name = self.b.facts.uses[id].name;
                if let Some(Home { scope, .. }) = self.home(name) {
                    self.b.flow.delete(scope, self.b.facts.name(name));
                }
            }
            "expression_list" | "tuple" | "list" | "parenthesized_expression" => {
                parts(node).for_each(|part| self.delete(part));
            }
            _ => self.change(node, Usage::Read),
        }
    }

    /// Reads something of which nobody knows what it holds from here on.
    fn change(&mut self, node: Node, usage: Usage) {
        if node.kind() == "attribute" {
            self.give(node, Builder::unknown(), usage, false);
        } else {
            let target = self.node(node);
            self.b.set_usage(target, usage);
        }
    }

    /// Whether the node is `self` or `cls`, or the name of the class in one of its own methods.
    fn is_receiver(&self, node: Node, receiver: &Receiver) -> bool {
        let text = self.b.text(node);
        let is_class = || self.classes.get(&receiver.class).is_some_and(|class| class.name == text);
        node.kind() == "identifier" && (self.b.known(text) == Some(receiver.name) || is_class())
    }

    /// The attribute that a class has so far, from its body or from a method.
    fn attribute_so_far(&self, body: ScopeId, name: Name) -> Option<DeclId> {
        self.attributes.get(&(body, name)).or(self.variables.get(&(body, name))).copied()
    }

    fn global(&mut self, node: Node) {
        let name = self.name_at(node);
        self.b.flow.globals.insert((self.b.scope(), name));
        self.b.flow.unstable.insert((Builder::module_scope(), name));
        self.b.add_use(node, Place::Bare, Usage::Read);
    }

    fn nonlocal(&mut self, node: Node) {
        let (own, name) = (self.b.scope(), self.name_at(node));
        let around = self.b.facts.scopes_from(own).skip(1);
        let functions: Vec<_> =
            around.filter(|(_, scope)| scope.kind == ScopeKind::Function).map(|(id, _)| id).collect();
        let bound = functions.iter().find(|scope| self.b.binds(**scope, name)).copied();
        // The only one around has the name, also if it binds it later in the text.
        let home = bound.or(functions.first().copied().filter(|_| functions.len() == 1));
        self.outer.insert((own, name), home);
        self.b.flow.unstable.extend(functions.into_iter().map(|scope| (scope, name)));
        if home.is_some() {
            self.b.add_use(node, Place::Bare, Usage::Read);
        }
    }

    fn condition(&mut self, node: Node) {
        let Some(test) = node.child_by_field_name("condition") else { return };
        self.node(test);
        let mut branch = self.b.flow.branch();
        let is_for_types = self.is_for_types || last_name(self.b, test) == "TYPE_CHECKING";
        let around = std::mem::replace(&mut self.is_for_types, is_for_types);
        self.field(node, "consequence");
        self.is_for_types = around;
        self.b.flow.end_way(&mut branch);
        let mut has_rest = false;
        for clause in parts_of(node, "alternative") {
            has_rest |= clause.kind() == "else_clause";
            self.node(clause);
            self.b.flow.end_way(&mut branch);
        }
        self.b.flow.join(branch, has_rest);
    }

    fn repetition(&mut self, node: Node) {
        self.b.start_loop();
        let test = node.child_by_field_name("condition");
        let is_endless = test.is_some_and(|test| matches!(self.b.text(test), "True" | "1"));
        self.field(node, "condition");
        self.field(node, "body");
        let branch = self.b.end_loop(is_endless);
        self.field(node, "alternative");
        self.b.leave_loop(branch);
    }

    fn iteration(&mut self, node: Node) {
        let Some((left, right)) = node.child_by_field_name("left").zip(node.child_by_field_name("right")) else {
            return;
        };
        let source = self.b.term(Term::Unknown);
        let (_, held) = self.held(|python| python.target(left, source));
        let of = self.node(right);
        self.b.facts.terms[source] = Term::Element { of, part: Part::Each };
        self.b.start_loop();
        self.b.release(held);
        self.field(node, "body");
        let branch = self.b.end_loop(false);
        self.field(node, "alternative");
        self.b.leave_loop(branch);
    }

    fn attempt(&mut self, node: Node) {
        let whole = self.b.flow.branch();
        let mut branch = self.b.flow.branch();
        self.field(node, "body");
        let way = self.b.flow.take_back(&branch);
        let clauses = |kind: &'static str| parts(node).filter(move |part| part.kind() == kind);
        self.b.flow.stop_anywhere(&branch, false);
        let mut handlers = self.b.flow.branch();
        for handler in clauses("except_clause") {
            self.handler(handler);
            self.b.flow.end_way(&mut handlers);
        }
        self.b.flow.join(handlers, true);
        let caught = self.b.flow.take_back(&branch);
        // The text puts it behind the handlers, but it goes on where the body has ended.
        self.b.flow.resume(way);
        self.each(clauses("else_clause"));
        self.b.flow.end_way(&mut branch);
        // The first way is the one that a reader is shown.
        self.b.flow.resume(caught);
        self.b.flow.end_way(&mut branch);
        self.b.flow.join(branch, true);
        for last in clauses("finally_clause") {
            let never_gets_here = self.b.flow.stop_anywhere(&whole, true);
            self.children(last);
            if never_gets_here {
                self.b.flow.leave(Exit::Function);
            }
        }
    }

    /// `except Error as name:`, whose name is gone behind it.
    fn handler(&mut self, node: Node) {
        let caught = parts(node).find(|part| part.kind() == "as_pattern");
        for part in parts(node) {
            if Some(part) == caught {
                self.binding(part, true);
            } else {
                self.node(part);
            }
        }
        let alias = caught.and_then(|caught| first_part(caught.child_by_field_name("alias")?));
        if let Some(alias) = alias.filter(|alias| alias.kind() == "identifier") {
            let name = self.b.spelled(alias).1;
            if let Some(Home { scope, .. }) = self.home(name) {
                self.b.flow.delete(scope, self.b.facts.name(name));
            }
        }
    }

    fn managed(&mut self, node: Node) {
        let mut goes_on = false;
        let is_async = node.child(0).is_some_and(|word| word.kind() == "async");
        self.entered_by = if is_async { "async with" } else { "with" };
        let before = self.b.flow.without_values;
        for clause in parts(node).filter(|part| part.kind() == "with_clause") {
            self.b.flow.without_values = before || parts(clause).nth(1).is_some();
            self.node(clause);
            let values = parts(clause).filter_map(|item| item.child_by_field_name("value"));
            let values = values.map(|value| if value.kind() == "as_pattern" { first_part(value) } else { Some(value) });
            // The one common context manager that goes on after a mistake.
            goes_on |= values.flatten().any(|value| last_name(self.b, value) == "suppress");
        }
        self.b.flow.without_values = true;
        if !goes_on {
            self.field(node, "body");
            self.b.flow.without_values = before;
            return;
        }
        let mut branch = self.b.flow.branch();
        self.field(node, "body");
        self.b.flow.end_way(&mut branch);
        self.b.flow.stop_anywhere(&branch, false);
        self.b.flow.end_way(&mut branch);
        self.b.flow.join(branch, true);
        self.b.flow.without_values = before;
    }

    /// `value as name`
    fn binding(&mut self, node: Node, is_caught: bool) {
        let Some(value) = first_part(node) else { return };
        let class = self.node(value);
        let source = if is_caught {
            self.b.term(if value.kind() == "tuple" { Term::Unknown } else { Term::Cast(class) })
        } else {
            // A call of the method that belongs to these words. No program can have them as a label.
            let label = Some(self.b.name(self.entered_by));
            let args = self.b.tagged(&[(Builder::unknown(), Tag { label, ..Tag::default() })]);
            self.b.term(Term::Call { callee: class, args })
        };
        if let Some(alias) = node.child_by_field_name("alias") {
            let start = self.b.facts.decls.len();
            self.target(alias, source);
            for at in start..self.b.facts.decls.len() {
                let id = DeclId::new(at);
                let name = self.b.facts.decls[id].name;
                let listed = !is_caught
                    && matches!(&self.b.facts.public_api, PublicApi::Listed(names) if names.contains(&name));
                if !listed {
                    self.b.facts.decls[id].flags |= Flags::IMPLICIT_PRIVATE;
                }
            }
        }
    }

    fn selection(&mut self, node: Node) {
        self.each(parts_of(node, "subject"));
        let mut branch = self.b.flow.branch();
        let mut has_rest = false;
        for case in node.child_by_field_name("body").into_iter().flat_map(parts) {
            let patterns: Vec<_> = parts(case).filter(|part| part.kind() == "case_pattern").collect();
            patterns.iter().for_each(|pattern| self.pattern(*pattern));
            let guard = self.field(case, "guard");
            self.field(case, "consequence");
            self.b.flow.end_way(&mut branch);
            let takes_all = |text: &str| text.chars().all(|each| each.is_alphanumeric() || each == '_');
            let is_any = |pattern: &Node| is_capture(*pattern) && takes_all(self.b.text(*pattern));
            has_rest |= guard.is_none() && patterns.len() == 1 && patterns.iter().all(is_any);
        }
        self.b.flow.join(branch, has_rest);
    }

    /// Reads what a value is compared with. A single name in it takes the value.
    fn pattern(&mut self, node: Node) {
        self.b.arrive(node);
        match node.kind() {
            "identifier" => self.capture(node),
            "dotted_name" if node.named_child_count() == 1 => self.pattern_parts(node),
            "dotted_name" => {
                self.dotted(node);
            }
            "class_pattern" => {
                let mut inside = parts(node);
                let class = inside.next().map_or(Builder::unknown(), |class| self.dotted(class));
                let value = self.b.term(Term::Cast(class));
                inside.for_each(|part| self.class_part(part, value));
            }
            "dict_pattern" => {
                for part in parts(node) {
                    let is_key = !matches!(part.kind(), "case_pattern" | "splat_pattern");
                    if is_key {
                        self.node(part);
                    } else {
                        self.pattern(part);
                    }
                }
            }
            "string" | "concatenated_string" => {
                self.node(node);
            }
            _ => self.pattern_parts(node),
        }
    }

    fn pattern_parts(&mut self, node: Node) {
        parts(node).for_each(|part| self.pattern(part));
    }

    /// `name=pattern` in the pattern of a class, where the name is an attribute of the value.
    fn class_part(&mut self, node: Node, value: TermId) {
        let keyword = first_part(node).filter(|part| part.kind() == "keyword_pattern");
        let Some(keyword) = keyword else { return self.pattern(node) };
        for (index, part) in parts(keyword).enumerate() {
            if index == 0 {
                self.b.add_use(part, Place::Member(value), Usage::Read);
            } else {
                self.pattern(part);
            }
        }
    }

    fn capture(&mut self, node: Node) {
        if self.b.text(node) == "_" {
            return self.exclude(node, Exclusion::Blank);
        }
        self.target(node, Builder::unknown());
    }
}

/// Whether a case has nothing but one name.
fn is_capture(pattern: Node) -> bool {
    first_part(pattern).is_none_or(|part| part.kind() == "dotted_name" && part.named_child_count() == 1)
}
