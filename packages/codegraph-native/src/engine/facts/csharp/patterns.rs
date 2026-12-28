//! Patterns and queries: what they compare, and the variables that they declare on the way.

use super::*;

impl CSharp<'_, '_> {
    /// Reads a pattern that is held against [`Self::input`].
    pub(super) fn pattern(&mut self, node: Node) -> bool {
        match node.kind() {
            "and_pattern" | "or_pattern" | "negated_pattern" | "parenthesized_pattern" => self.children(node),
            "constant_pattern" => {
                first_part(node).map(|value| self.constant(value));
            }
            "type_pattern" => {
                for part in parts(node) {
                    self.ty(part);
                }
            }
            "declaration_pattern" | "recursive_pattern" | "var_pattern" | "list_pattern" => self.shape(node),
            "subpattern" => {
                self.held_against(Builder::unknown(), |csharp| csharp.children(node));
            }
            _ => return false,
        }
        true
    }

    /// Reads what the grammar takes for a value. A pattern only compares, so `(1, var size)` takes a value apart and makes
    /// none, and in `Box && isOpen` the first name can be a type.
    fn constant(&mut self, node: Node) {
        match node.kind() {
            "tuple_expression" => self.positions(node, self.input),
            "declaration_expression" => self.shape(node),
            _ => {
                self.tested = Some(node.start_byte());
                self.node(node);
            }
        }
    }

    /// Reads the pattern for each part of a value. Only the function that takes it apart says how a part is called.
    fn positions(&mut self, node: Node, of: TermId) {
        for (at, each) in parts(node).enumerate() {
            let mut inside: Vec<_> = parts(each).collect();
            if inside.len() > 1 {
                self.key(inside.remove(0), Builder::unknown(), Usage::Read);
            }
            let input = self.part_of_all(of, Part::Nth(at as u32));
            self.held_against(input, |csharp| {
                for part in inside {
                    if each.kind() == "argument" {
                        csharp.constant(part);
                    } else {
                        csharp.node(part);
                    }
                }
            });
        }
    }

    pub(super) fn held_against<T>(&mut self, input: TermId, work: impl FnOnce(&mut Self) -> T) -> T {
        let before = std::mem::replace(&mut self.input, input);
        let result = work(self);
        self.input = before;
        result
    }

    fn shape(&mut self, node: Node) {
        // Nothing matches no pattern but its own.
        let mut of = self.input;
        if of != Builder::unknown() {
            of = self.b.term(Term::Dereference(of));
        }
        let mut typing = Typing::Value(of);
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("type", "implicit_type") => {}
                ("type", _) => {
                    of = self.ty(part);
                    typing = Typing::Written(of);
                }
                ("name", _) => {
                    // What a list holds is no list.
                    let typing = if node.kind() == "list_pattern" { Typing::Unknown } else { typing };
                    self.local(part, if of == Builder::unknown() { Typing::Unknown } else { typing });
                }
                (_, "property_pattern_clause") => {
                    for each in parts(part) {
                        let mut inside = parts(each);
                        let (Some(key), Some(value)) = (inside.next(), inside.next()) else {
                            self.children(each);
                            continue;
                        };
                        let of = self.key(key, of, Usage::Read);
                        self.held_against(of, |csharp| csharp.node(value));
                    }
                }
                (_, "positional_pattern_clause") => self.positions(part, of),
                (_, "parenthesized_variable_designation") => {
                    self.designation(part, self.b.scope());
                }
                (_, "discard") => {}
                _ => {
                    let is_list = node.kind() == "list_pattern";
                    let input = if is_list { self.part_of_all(of, Part::Value) } else { Builder::unknown() };
                    self.held_against(input, |csharp| csharp.node(part));
                }
            }
        }
    }

    /// Reads a member that is named without a value: `Size` in `{ Size: 1 }`, and `Box.Size` in `{ Box.Size: 1 }`.
    pub(super) fn key(&mut self, node: Node, of: TermId, usage: Usage) -> TermId {
        let inside = node.child_by_field_name("expression").zip(node.child_by_field_name("name"));
        match (node.kind(), inside) {
            ("identifier", _) => self.b.name_term(node, Place::Key(of), usage),
            ("member_access_expression", Some((first, name))) => {
                let of = self.key(first, of, Usage::Read);
                self.b.name_term(name, Place::Member(of), usage)
            }
            _ => self.node(node),
        }
    }

    /// `from each in all let size = each.Size select size`. What a variable comes from does not see it yet.
    pub(super) fn query(&mut self, node: Node) -> TermId {
        let each = self.clauses(node, &parts(node).collect::<Vec<_>>());
        let all = self.holding("IEnumerable`1", &[each]);
        self.b.term(Term::Cast(all))
    }

    /// Reads where a variable comes from, and gives that.
    fn source(&mut self, node: Node) -> TermId {
        let (mut name, mut ty, mut from) = (None, Builder::unknown(), Builder::unknown());
        for (field, inside) in fields(node).into_iter().filter(|(_, inside)| inside.kind() != "join_into_clause") {
            match (field, inside.kind(), name) {
                ("type", ..) => ty = self.ty(inside),
                (_, "identifier", None) => name = Some(self.local(inside, Typing::Written(ty))),
                _ => {
                    let of = self.node(inside);
                    // The first of these is what it comes from.
                    let is_first = |name: &DeclId| self.b.facts.decls[*name].visible_from == 0;
                    if let Some(name) = name.filter(is_first) {
                        self.b.facts.decls[name].visible_from = self.b.span(inside).end;
                        let each = self.b.term(Term::Element { of, part: Part::Each });
                        self.take_apart(&[Some(name)], each);
                        from = of;
                    }
                }
            }
        }
        from
    }

    /// Gives one of the values that the clauses make.
    fn clauses(&mut self, node: Node, all: &[Node]) -> TermId {
        let mut each = Builder::unknown();
        for (at, part) in all.iter().enumerate() {
            let part = *part;
            match part.kind() {
                "from_clause" | "join_clause" => {
                    let into = parts(part).find(|inside| inside.kind() == "join_into_clause").and_then(first_part);
                    let Some(into) = into else {
                        self.source(part);
                        continue;
                    };
                    // Behind `join lid in lids on box equals lid into held`, nobody sees `lid`.
                    let scope = self.b.open(ScopeKind::Block, self.b.span(part));
                    let from = self.within(scope, |csharp| csharp.source(part));
                    let held = self.local(into, Typing::Unknown);
                    self.b.facts.decls[held].visible_from = self.b.span(part).end;
                    self.take_apart(&[Some(held)], from);
                }
                "select_clause" => {
                    each = if let Some(value) = first_part(part) { self.node(value) } else { self.this() };
                }
                "group_clause" => {
                    let inside: Vec<_> = parts(part).map(|value| self.node(value)).collect();
                    if let [value, key] = inside[..] {
                        let group = self.holding("IGrouping`2", &[key, value]);
                        each = self.b.term(Term::Cast(group));
                    }
                }
                "let_clause" => {
                    let mut inside = parts(part);
                    let name = inside.next().map(|name| self.local(name, Typing::Unknown));
                    let value = inside.next().map(|value| self.node(value));
                    if let Some((name, value)) = name.zip(value) {
                        self.typing(name, Typing::Value(value));
                        self.b.facts.decls[name].visible_from = self.b.span(part).end;
                    }
                }
                // `into groups` starts again with this variable alone.
                "identifier" => {
                    let span = Span { start: self.b.span(part).start, end: self.b.span(node).end };
                    let scope = self.b.open(ScopeKind::Block, span);
                    return self.within(scope, |csharp| {
                        let name = csharp.local(part, Typing::Unknown);
                        csharp.take_apart(&[Some(name)], each);
                        csharp.clauses(node, &all[at + 1..])
                    });
                }
                _ => {
                    self.node(part);
                }
            }
        }
        each
    }
}
