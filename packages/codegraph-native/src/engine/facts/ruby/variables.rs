//! Variables of Ruby: what a method, a block or a body writes, what `self` has as `@name`, and what everything sees as
//! `$name`.
//!
//! Nothing declares a variable. The first write of a name does so here, and each later one is a use of that.

use super::*;

impl Ruby<'_, '_, '_> {
    /// The forms that write variables, and the variables of objects.
    pub(super) fn variable_form(&mut self, node: Node) -> TermId {
        match node.kind() {
            "instance_variable" | "class_variable" | "global_variable" => return self.object_variable(node, false),
            "assignment" => self.assignment(node),
            "operator_assignment" => {
                let (left, right) = (node.child_by_field_name("left"), node.child_by_field_name("right"));
                match left {
                    // It reads what it writes, and one name can only mean one of the two methods.
                    Some(left) if left.kind() == "call" => {
                        self.node(left);
                    }
                    left => left.into_iter().for_each(|left| self.target(left)),
                }
                right.map(|right| self.node(right));
            }
            "exception_variable" => first_part(node).into_iter().for_each(|name| self.target(name)),
            "for" => {
                node.child_by_field_name("pattern").into_iter().for_each(|pattern| self.target(pattern));
                self.field(node, "value");
                self.field(node, "body");
            }
            "in_clause" | "match_pattern" | "test_pattern" => {
                for part in parts(node) {
                    let is_pattern = node.child_by_field_name("pattern") == Some(part);
                    if is_pattern {
                        self.pattern(part);
                    } else {
                        self.node(part);
                    }
                }
            }
            _ => {}
        }
        Builder::unknown()
    }

    fn assignment(&mut self, node: Node) {
        let (Some(left), right) = (node.child_by_field_name("left"), node.child_by_field_name("right")) else { return };
        let right_makes_class = right.filter(|right| right.kind() == "call" && definitions::makes_class(self.b.source, *right));
        let is_constant = matches!(left.kind(), "constant" | "scope_resolution");
        if let (true, Some(call)) = (is_constant, right_makes_class) {
            let decl = self.declare_module(left);
            self.made_class(call, decl);
            return;
        }
        let constant = if is_constant { self.constant(left) } else { self.target(left); None };
        let value = right.map_or(Builder::unknown(), |right| self.node(right));
        if let Some(constant) = constant.filter(|_| value != Builder::unknown()) {
            self.b.facts.decls[constant].typing = Typing::Value(value);
        }
    }

    /// Whatever gets a value: a variable, several of them, a constant, or what a method of the name does with it.
    fn target(&mut self, node: Node) {
        match node.kind() {
            "identifier" => self.write(node),
            "instance_variable" | "class_variable" | "global_variable" => {
                self.object_variable(node, true);
            }
            "constant" | "scope_resolution" => {
                self.constant(node);
            }
            // `self.size = 1` calls `size=`.
            "call" if node.child_by_field_name("arguments").is_none() => self.write_by_call(node),
            "left_assignment_list" | "destructured_left_assignment" | "rest_assignment" => {
                parts(node).for_each(|part| self.target(part));
            }
            _ => {
                self.node(node);
            }
        }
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
    }

    fn write(&mut self, node: Node) {
        self.read_texts(node.start_byte());
        if self.b.declaring_scope(self.b.text(node)).is_some() {
            self.b.add_use(node, Place::Bare, Usage::Write);
        } else {
            self.b.declare(node, DeclKind::Variable, Flags::LOCAL | Flags::OPEN_USES);
        }
    }

    /// `@name`, `@@name` and `$name`
    fn object_variable(&mut self, node: Node, is_write: bool) -> TermId {
        self.read_texts(node.start_byte());
        let usage = if is_write { Usage::Write } else { Usage::Read };
        let name = Name::new(self.b.text(node));
        let (scope, container, flags, place) = if node.kind() == "global_variable" {
            (Builder::module_scope(), ROOT_PATH, Flags::EXPORTED, Place::Bare)
        } else {
            let Some((container, of)) = self.object(node.kind() == "class_variable") else {
                return self.b.name_term(node, Place::Member(Builder::unknown()), usage);
            };
            let of = self.b.term(of);
            (self.around.home, container, Flags::MEMBER, Place::Member(of))
        };
        if is_write && !self.b.has_declared(path_of(container, name)) {
            self.b.declare_in(node, DeclKind::Variable, flags | Flags::PART | Flags::UNLISTED | Flags::OPEN_USES, scope, container);
            return Builder::unknown();
        }
        self.b.name_term(node, place, usage)
    }

    /// What has the `@name` of a place, and the term for it. A class and its values share `@@name`.
    fn object(&mut self, is_shared: bool) -> Option<(TypePath, Term)> {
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
        for each in list.into_iter().flat_map(parts) {
            self.parameter(each);
        }
    }

    fn parameter(&mut self, node: Node) {
        match node.kind() {
            "identifier" => {
                self.read_texts(node.start_byte());
                self.b.declare(node, DeclKind::Variable, Flags::LOCAL | Flags::PARAMETER | Flags::OPEN_USES);
            }
            "destructured_parameter" => parts(node).for_each(|part| self.parameter(part)),
            _ => {
                node.child_by_field_name("name").into_iter().for_each(|name| self.parameter(name));
                self.field(node, "value");
            }
        }
    }

    /// What `in` compares a value with, and the names that it gives to parts of the value.
    fn pattern(&mut self, node: Node) {
        match node.kind() {
            "identifier" => self.write(node),
            "array_pattern" | "find_pattern" | "hash_pattern" | "alternative_pattern" | "parenthesized_pattern" => {
                parts(node).for_each(|part| self.pattern(part));
            }
            "as_pattern" => {
                node.child_by_field_name("value").into_iter().for_each(|value| self.pattern(value));
                node.child_by_field_name("name").into_iter().for_each(|name| self.write(name));
            }
            "keyword_pattern" => {
                let Some(key) = node.child_by_field_name("key") else { return };
                match node.child_by_field_name("value") {
                    Some(value) => {
                        self.unknown(key);
                        self.pattern(value);
                    }
                    None => self.write(key),
                }
            }
            "splat_parameter" | "hash_splat_parameter" => {
                node.child_by_field_name("name").into_iter().for_each(|name| self.write(name));
            }
            "variable_reference_pattern" => {
                self.children(node);
            }
            _ => {
                self.node(node);
            }
        }
    }
}
