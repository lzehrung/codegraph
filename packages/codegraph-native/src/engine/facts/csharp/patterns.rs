//! Patterns and queries: what they compare, and the variables that they declare on the way.

use super::*;

impl CSharp<'_, '_> {
    /// Reads a pattern that is held against [`Self::input`].
    pub(super) fn pattern(&mut self, node: Node) -> bool {
        match node.kind() {
            "and_pattern" | "or_pattern" | "negated_pattern" | "parenthesized_pattern" => self.children(node),
            // A name alone can be a constant or a type.
            "constant_pattern" => {
                self.content(node);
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

    pub(super) fn held_against<T>(&mut self, input: TermId, work: impl FnOnce(&mut Self) -> T) -> T {
        let before = std::mem::replace(&mut self.input, input);
        let result = work(self);
        self.input = before;
        result
    }

    fn shape(&mut self, node: Node) {
        let mut of = self.input;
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
                // Only the function that takes the value apart says what a part is and how it is called.
                (_, "positional_pattern_clause") => {
                    for each in parts(part) {
                        let mut inside: Vec<_> = parts(each).collect();
                        if inside.len() > 1 {
                            self.key(inside.remove(0), Builder::unknown(), Usage::Read);
                        }
                        self.held_against(Builder::unknown(), |csharp| csharp.all(inside));
                    }
                }
                (_, "parenthesized_variable_designation") => {
                    self.designation(part, self.b.scope());
                }
                (_, "discard") => {}
                _ => {
                    self.held_against(Builder::unknown(), |csharp| csharp.node(part));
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
    pub(super) fn query(&mut self, node: Node) {
        self.clauses(node, &parts(node).collect::<Vec<_>>());
    }

    fn clauses(&mut self, node: Node, all: &[Node]) {
        for (at, part) in all.iter().enumerate() {
            let part = *part;
            match part.kind() {
                "from_clause" | "join_clause" => {
                    let mut name = None;
                    for (field, inside) in fields(part) {
                        match (field, inside.kind(), name) {
                            ("type", ..) => {
                                self.ty(inside);
                            }
                            (_, "identifier", None) => name = Some(self.local(inside, Typing::Unknown)),
                            (_, "join_into_clause", _) => {
                                first_part(inside).map(|name| self.local(name, Typing::Unknown));
                            }
                            _ => {
                                self.node(inside);
                                // The first of these is what it comes from.
                                let end = self.b.span(inside).end;
                                let decl = name.map(|name| &mut self.b.facts.decls[name]);
                                if let Some(decl) = decl.filter(|decl| decl.visible_from == 0) {
                                    decl.visible_from = end;
                                }
                            }
                        }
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
                        csharp.local(part, Typing::Unknown);
                        csharp.clauses(node, &all[at + 1..]);
                    });
                }
                _ => {
                    self.node(part);
                }
            }
        }
    }
}
