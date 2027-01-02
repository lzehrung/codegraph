//! Variables of Ruby: what a method, a block or a body writes, what `self` has as `@name`, and what everything sees as
//! `$name`.
//!
//! Nothing declares a variable. The first write of a name does so here, and each later one is a use of that.

use super::*;

impl Ruby<'_, '_, '_> {
    /// The forms that write variables, and the variables of objects.
    pub(super) fn variable_form(&mut self, node: Node) -> TermId {
        match node.kind() {
            "instance_variable" | "class_variable" | "global_variable" => return self.object_variable(node),
            "assignment" => return self.assignment(node),
            "operator_assignment" => return self.changed(node),
            "for" => {
                let pattern = node.child_by_field_name("pattern");
                let variable = pattern.and_then(|pattern| self.target(pattern));
                // The word `in` stands in one node with the list.
                let list = node.child_by_field_name("value").and_then(first_part);
                let list = list.map_or(Builder::unknown(), |list| self.node(list));
                let each = self.part_of(list, Part::Value);
                self.give(variable, each);
                self.field(node, "body");
            }
            "in_clause" | "match_pattern" | "test_pattern" => {
                let (body, mut value) = (node.child_by_field_name("body"), self.nothing());
                for part in parts(node) {
                    let is_pattern = node.child_by_field_name("pattern") == Some(part);
                    if is_pattern {
                        self.pattern(part);
                    } else {
                        let term = self.node(part);
                        value = if body == Some(part) { term } else { value };
                    }
                }
                return value;
            }
            _ => {}
        }
        Builder::unknown()
    }

    fn assignment(&mut self, node: Node) -> TermId {
        let (left, right) = (node.child_by_field_name("left"), node.child_by_field_name("right"));
        let Some((left, right)) = left.zip(right) else { return Builder::unknown() };
        let is_constant = matches!(left.kind(), "constant" | "scope_resolution");
        if is_constant && right.kind() == "call" && definitions::makes_class(self.b.source, right) {
            let decl = self.declare_module(left);
            return self.made_class(right, decl);
        }
        if left.kind() == "left_assignment_list" {
            return self.several(left, right);
        }
        let variable = self.target(left);
        let value = self.node(right);
        match variable {
            Some(constant) if is_constant && value != Builder::unknown() => {
                self.b.facts.decls[constant].typing = Typing::Value(value);
            }
            Some(_) if is_constant => {}
            None if left.kind() == "element_reference" => {
                left.child_by_field_name("object").into_iter().for_each(|list| self.fill(list, value));
            }
            variable => self.give(variable, value),
        }
        value
    }

    /// `left, right = Row.new, 1`. What is taken out of one value is not known.
    fn several(&mut self, left: Node, right: Node) -> TermId {
        let is_each = matches!(right.kind(), "array" | "right_assignment_list")
            && parts(left).count() == parts(right).count()
            && !parts(left).chain(parts(right)).any(|part| matches!(part.kind(), "rest_assignment" | "splat_argument"));
        if !is_each {
            self.lose(left);
            return self.node(right);
        }
        let variables: Vec<_> = parts(left).map(|part| self.target(part)).collect();
        for (variable, part) in variables.into_iter().zip(parts(right)) {
            let value = self.node(part);
            self.give(variable, value);
        }
        Builder::unknown()
    }

    /// `@row ||= Row.new`, `count += 1`
    fn changed(&mut self, node: Node) -> TermId {
        let field = |name| node.child_by_field_name(name);
        let is_kept = field("operator").is_some_and(|operator| matches!(operator.kind(), "||=" | "&&="));
        let variable = match field("left") {
            // It runs `size` and then `size=`. A reader is shown the first.
            Some(left) if left.kind() == "call" => {
                self.node(left);
                self.write_beside(left);
                None
            }
            left => left.and_then(|left| self.target_of(left, false)),
        };
        let value = field("right").map_or(Builder::unknown(), |right| self.node(right));
        self.give(variable, if is_kept { value } else { Builder::unknown() });
        match (variable, field("left").map(|left| left.kind())) {
            (Some(_), Some("instance_variable")) if is_kept => {
                let of = self.object(false).map_or(Term::Unknown, |(_, of)| of);
                let (name, of) = (self.b.text(field("left").unwrap_or(node)), self.b.term(of));
                self.held(name, of)
            }
            (Some(variable), Some("identifier")) => {
                let ways = self.given.get(&variable.index()).cloned().unwrap_or_default();
                self.one_of(&ways)
            }
            // `rows[:first] ||= Row.new` gives what stood there before, if anything did.
            _ if is_kept => self.one_of(&[Builder::unknown(), value]),
            _ => Builder::unknown(),
        }
    }

    /// Writes into a name what nobody follows.
    fn lose(&mut self, node: Node) {
        let variable = self.target(node);
        self.give(variable, Builder::unknown());
    }

    /// The same for a name in a pattern.
    fn bind(&mut self, name: Node) {
        let variable = self.write(name, true);
        self.give(variable, Builder::unknown());
    }

    /// Whatever gets a value: a variable, several of them, a constant, or what a method of the name does with it. Gives what
    /// the value goes into.
    pub(super) fn target(&mut self, node: Node) -> Option<DeclId> {
        self.target_of(node, true)
    }

    /// `is_new`: the value does not come from the one before.
    fn target_of(&mut self, node: Node, is_new: bool) -> Option<DeclId> {
        match node.kind() {
            "identifier" => return self.write(node, is_new),
            "instance_variable" | "class_variable" | "global_variable" => return self.object_write(node, is_new),
            "constant" | "scope_resolution" => return self.constant(node),
            // `self.size = 1` calls `size=`.
            "call" if node.child_by_field_name("arguments").is_none() => self.write_by_call(node),
            "left_assignment_list" | "destructured_left_assignment" | "rest_assignment" => {
                parts(node).for_each(|part| self.lose(part));
            }
            _ => {
                self.node(node);
            }
        }
        None
    }

    fn write_by_call(&mut self, node: Node) {
        let (Some(receiver), Some(method)) = (node.child_by_field_name("receiver"), node.child_by_field_name("method")) else {
            return self.children(node);
        };
        let of = self.node(receiver);
        self.read_texts(method.start_byte());
        let text = self.b.text(method);
        let name = self.b.name_as(&format!("{text}="), text);
        self.b.add_use_as(method, name, Place::Member(of), Usage::Call(Some(1)));
        // `attr_accessor :size` makes `size=` as well.
        self.can_run(name, text);
    }

    /// The `size=` of `row.size += 1`, whose method the last use names.
    fn write_beside(&mut self, call: Node) {
        let Some(method) = call.child_by_field_name("method").filter(|_| call.child_by_field_name("arguments").is_none()) else { return };
        let last = self.b.facts.uses.as_slice().last().map(|each| each.place);
        if let Some(of @ Place::Member(_)) = last {
            let text = self.b.text(method);
            let name = self.b.name_as(&format!("{text}="), text);
            self.b.add_use_as(method, name, of, Usage::Call(Some(1)));
            self.can_run(name, text);
        }
    }

    fn write(&mut self, node: Node, is_new: bool) -> Option<DeclId> {
        self.read_texts(node.start_byte());
        if self.b.declaring_scope(self.b.text(node)).is_some() {
            let variable = self.variable(node);
            self.b.add_use(node, Place::Bare, Usage::Write);
            // A parameter is in no outline, and what the code writes into it is.
            let again = variable.filter(|_| is_new);
            again.into_iter().for_each(|variable| self.b.write_again(variable, node, Flags::LOCAL.into(), self.written_by(node)));
            return variable;
        }
        Some(self.b.declare(node, DeclKind::Variable, Flags::LOCAL))
    }

    /// `@name`, `@@name` and `$name`
    fn object_variable(&mut self, node: Node) -> TermId {
        self.read_texts(node.start_byte());
        let place = match self.holder(node) {
            None => Place::Member(Builder::unknown()),
            Some((.., None)) => Place::Bare,
            Some((.., Some(of))) => Place::Member(self.b.term(of)),
        };
        let callee = self.b.name_term(node, place, Usage::Read);
        self.b.term(Term::Call { callee, args: List::default() })
    }

    fn object_write(&mut self, node: Node, is_new: bool) -> Option<DeclId> {
        self.read_texts(node.start_byte());
        let Some((scope, container, flags, of)) = self.holder(node) else {
            self.b.name_term(node, Place::Member(Builder::unknown()), Usage::Write);
            return None;
        };
        let path = path_of(container, Name::new(self.b.text(node)));
        if let Some(known) = self.objects.get(&path).copied() {
            let place = of.map_or(Place::Bare, |of| Place::Member(self.b.term(of)));
            self.b.name_term(node, place, Usage::Write);
            if is_new {
                self.b.write_again(known, node, self.b.facts.decls[known].flags, self.written_by(node));
            }
            return Some(known);
        }
        let flags = flags | Flags::PART | Flags::UNLISTED;
        let decl = self.b.declare_in(node, DeclKind::Variable, flags, scope, container);
        self.objects.insert(path, decl);
        Some(decl)
    }

    /// Where a variable that outlives its method stands, and what has it. Nothing if nobody knows what `self` is.
    fn holder(&mut self, node: Node) -> Option<(ScopeId, TypePath, Flags, Option<Term>)> {
        if node.kind() == "global_variable" {
            return Some((Builder::module_scope(), ROOT_PATH, Flags::EXPORTED, None));
        }
        let (container, of) = self.object(node.kind() == "class_variable")?;
        Some((self.around.home, container, Flags::MEMBER, Some(of)))
    }

    /// What has the `@name` of a place, and the term for it. A class and its values share `@@name`.
    pub(super) fn object(&self, is_shared: bool) -> Option<(TypePath, Term)> {
        let class = self.around.class;
        Some(match self.around.itself {
            Itself::Unknown => return None,
            Itself::Main => {
                (self.main, Term::Inline(self.main))
            }
            Itself::Class if !is_shared => (of_name(class), Term::This { class, instance: false }),
            // A block in the body of a class most often runs for a value of it.
            Itself::Class | Itself::Instance | Itself::Either => (class, Term::This { class, instance: true }),
        })
    }

    pub(super) fn parameters(&mut self, list: Option<Node>) {
        let Some(list) = list else { return };
        // `|row; other|` declares a variable that gets nothing.
        let own = parts_of(list, "locals");
        for (at, each) in parts(list).enumerate() {
            let given = if own.contains(&each) { Builder::unknown() } else { self.handed(at) };
            self.parameter(each, given);
        }
    }

    fn parameter(&mut self, node: Node, given: TermId) {
        match node.kind() {
            "identifier" => {
                self.read_texts(node.start_byte());
                let decl = self.b.declare(node, DeclKind::Variable, Flags::LOCAL | Flags::UNLISTED | Flags::OUTLINE_HIDDEN);
                self.give(Some(decl), given);
            }
            "destructured_parameter" => parts(node).for_each(|part| self.parameter(part, Builder::unknown())),
            _ => {
                let name = node.child_by_field_name("name");
                name.into_iter().for_each(|name| self.parameter(name, Builder::unknown()));
                // Only such a one has a name for whoever calls.
                if let Some(key) = name.filter(|_| node.kind() == "keyword_parameter").and_then(|name| self.variable(name)) {
                    self.b.facts.decls[key].flags |= Flags::PARAMETER;
                }
                if let Some(usual) = self.field(node, "value") {
                    self.give(name.and_then(|name| self.variable(name)), usual);
                }
            }
        }
    }

    /// What `in` compares a value with, and the names that it gives to parts of the value.
    fn pattern(&mut self, node: Node) {
        match node.kind() {
            "identifier" => self.bind(node),
            "array_pattern" | "find_pattern" | "hash_pattern" | "alternative_pattern" | "parenthesized_pattern" => {
                parts(node).for_each(|part| self.pattern(part));
            }
            "as_pattern" => {
                node.child_by_field_name("value").into_iter().for_each(|value| self.pattern(value));
                node.child_by_field_name("name").into_iter().for_each(|name| self.bind(name));
            }
            "keyword_pattern" => {
                let Some(key) = node.child_by_field_name("key") else { return };
                match node.child_by_field_name("value") {
                    Some(value) => {
                        self.unknown(key);
                        self.pattern(value);
                    }
                    None => {
                        self.bind(key);
                        self.unknown_key(key);
                    }
                }
            }
            "splat_parameter" | "hash_splat_parameter" => {
                node.child_by_field_name("name").into_iter().for_each(|name| self.bind(name));
            }
            "variable_reference_pattern" => {
                self.children(node);
            }
            _ => {
                self.node(node);
            }
        }
    }

    /// Where a written variable has its value: `first, second = second, first` reads both before it writes either.
    fn written_by(&self, node: Node) -> u32 {
        let is_list = |around: &Node| {
            matches!(around.kind(), "left_assignment_list" | "destructured_left_assignment" | "rest_assignment")
        };
        let target = std::iter::successors(Some(node), |part| part.parent().filter(is_list)).last().unwrap_or(node);
        let assignment = target.parent().filter(|parent| parent.child_by_field_name("left") == Some(target));
        assignment.map_or(self.b.span(node).start, |assignment| self.b.span(assignment).end)
    }
}
