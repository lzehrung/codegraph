//! What a value of Ruby comes from, as far as that says its class.
//!
//! Every expression gives a term. A variable is whatever its writes give, and a method whatever stands at one of its ends.

use super::*;
use crate::engine::facts::flags::ruby as marks;

/// How many ends of a method anybody follows.
const MAX_WAYS: usize = 16;

impl Ruby<'_, '_, '_> {
    /// The forms of which a part is the value. The rest of them says nothing about it.
    pub(super) fn value_form(&mut self, node: Node) -> Option<TermId> {
        Some(match node.kind() {
            "begin" | "block_body" | "body_statement" | "do" | "else" | "parenthesized_statements" | "then" => self.sequence(node),
            "if" | "unless" | "elsif" | "conditional" => {
                let [then, otherwise] = self.parts_for(node, ["consequence", "alternative"]);
                self.one_of(&[then, otherwise])
            }
            "if_modifier" | "unless_modifier" => self.parts_for(node, ["body"])[0],
            "rescue_modifier" => {
                let each = self.parts_for(node, ["body", "handler"]);
                self.one_of(&each)
            }
            "when" => self.parts_for(node, ["body"])[0],
            "rescue" => self.handler(node),
            "case" | "case_match" => {
                let value = node.child_by_field_name("value");
                let each: Vec<_> = parts(node).map(|part| (Some(part) != value, self.node(part))).collect();
                self.one_of(&each.into_iter().filter(|(is_way, _)| *is_way).map(|(_, way)| way).collect::<Vec<_>>())
            }
            "binary" => {
                let [left, right] = self.parts_for(node, ["left", "right"]);
                match node.child_by_field_name("operator").map(|operator| operator.kind()) {
                    Some("=~") => {
                        node.child_by_field_name("left").into_iter().for_each(|pattern| self.capture(pattern));
                        Builder::unknown()
                    }
                    Some("||" | "or") => self.one_of(&[left, right]),
                    Some("&&" | "and") => right,
                    Some("<<") => {
                        node.child_by_field_name("left").into_iter().for_each(|list| self.fill(list, right));
                        left
                    }
                    Some("+" | "-" | "|" | "&") => self.part_of(left, Part::Each),
                    _ => Builder::unknown(),
                }
            }
            "return" | "break" | "next" => {
                let given: Vec<_> = first_part(node).into_iter().flat_map(parts).map(|part| self.node(part)).collect();
                let end = match given[..] {
                    [] => self.nothing(),
                    [only] => only,
                    _ => Builder::unknown(),
                };
                match node.kind() {
                    "return" => self.ends.push(end),
                    "next" if self.around.is_made => self.ends.push(end),
                    "break" => self.breaks |= !given.is_empty(),
                    _ => {}
                }
                self.nothing()
            }
            "nil" => self.nothing(),
            "array" => self.list(node, "Array"),
            "hash" => self.list(node, "Hash"),
            "element_reference" => self.element(node),
            "string_array" | "symbol_array" => self.of_core(node, "Array"),
            "string" => {
                self.constant_text(node);
                self.of_core(node, "String")
            }
            "chained_string" | "heredoc_beginning" | "character" | "subshell" => self.of_core(node, "String"),
            "integer" => self.of_core(node, "Integer"),
            "float" => self.of_core(node, "Float"),
            "regex" => self.of_core(node, "Regexp"),
            _ => return None,
        })
    }

    /// The variables that `/(?<year>\d+)/ =~ text` writes.
    fn capture(&mut self, pattern: Node) {
        if pattern.kind() != "regex" {
            return;
        }
        for name in self.b.text(pattern).split("(?<").skip(1).filter_map(|part| Some(part.split_once('>')?.0)) {
            if self.b.declaring_scope(name).is_none() {
                self.captured.insert(name);
            } else if let Some(variable) = self.b.known(name).and_then(|name| self.b.meant(self.b.scope(), name).0) {
                self.give(Some(variable), Builder::unknown());
                self.b.facts.decls[variable].flags |= marks::CAPTURED;
            }
        }
    }

    /// Reads all parts of a node in their order, and gives the terms of these. One that is not written gives nothing.
    fn parts_for<const N: usize>(&mut self, node: Node, fields: [&str; N]) -> [TermId; N] {
        let wanted = fields.map(|field| node.child_by_field_name(field));
        let mut found = [None; N];
        for part in parts(node) {
            let term = self.node(part);
            if let Some(at) = wanted.iter().position(|each| *each == Some(part)) {
                found[at] = Some(term);
            }
        }
        found.map(|term| term.unwrap_or_else(|| self.nothing()))
    }

    /// The value of the last statement, or of a handler that runs in its place.
    fn sequence(&mut self, node: Node) -> TermId {
        let (mut last, mut handled) = (None, Vec::new());
        for part in parts(node) {
            let term = self.node(part);
            match part.kind() {
                "rescue" => handled.push(term),
                "ensure" => {}
                _ => last = Some(term),
            }
        }
        handled.insert(0, last.unwrap_or_else(|| self.nothing()));
        self.one_of(&handled)
    }

    /// `rescue Lost => error`
    fn handler(&mut self, node: Node) -> TermId {
        let (mut classes, mut value) = (Vec::new(), None);
        for part in parts(node) {
            match part.kind() {
                "exceptions" => classes = parts(part).map(|class| self.node(class)).collect(),
                "exception_variable" => {
                    let variable = first_part(part).and_then(|name| self.target(name));
                    let ways: Vec<_> = classes.iter().map(|class| self.kind_of(*class)).collect();
                    let caught = self.one_of(&ways);
                    self.give(variable, caught);
                }
                _ => value = Some(self.node(part)),
            }
        }
        value.unwrap_or_else(|| self.nothing())
    }

    pub(super) fn nothing(&mut self) -> TermId {
        self.b.term(Term::Literal(Literal::Nothing))
    }

    /// A value of a class of Ruby itself, which the project can add to.
    fn of_core(&mut self, node: Node, class: &'static str) -> TermId {
        self.children(node);
        self.core(class)
    }

    pub(super) fn core(&mut self, class: &'static str) -> TermId {
        if let Some(known) = self.core.get(class) {
            return *known;
        }
        let name = self.b.name_as(class, class);
        let class_term = self.b.term(Term::BuiltIn(name));
        let term = self.b.term(Term::Cast(class_term));
        self.core.insert(class, term);
        term
    }

    /// One of several values. It is written like a call of nothing that gets them, which `ruby_call` takes apart.
    pub(super) fn one_of(&mut self, ways: &[TermId]) -> TermId {
        match ways {
            [only] => *only,
            _ if ways.iter().all(|way| *way == Builder::unknown()) => Builder::unknown(),
            _ => {
                let args = self.b.list(ways);
                self.b.term(Term::Call { callee: Builder::unknown(), args })
            }
        }
    }

    /// A value of a class or of one below it, as `rescue` gets it.
    pub(super) fn kind_of(&mut self, class: TermId) -> TermId {
        let callee = self.b.term(Term::Cast(class));
        self.b.term(Term::Call { callee, args: List::default() })
    }

    /// What a call gives, or a variable that others than the code around it can write.
    pub(super) fn asked_of(&mut self, name: UseId) -> TermId {
        let callee = self.b.term(Term::Name(name));
        self.b.term(Term::Call { callee, args: List::default() })
    }

    /// What an object holds under a name that no token spells: `attr_reader :size` shows `@size`.
    pub(super) fn held(&mut self, name: &str, of: TermId) -> TermId {
        let name = self.b.name_as(name, name);
        let (callee, args) = (self.b.term(Term::BuiltIn(name)), self.b.list(&[of]));
        self.b.term(Term::Call { callee, args })
    }

    /// Says what a write gives a variable.
    pub(super) fn give(&mut self, variable: Option<DeclId>, value: TermId) {
        if let Some(variable) = variable {
            self.given.entry(variable.index()).or_default().push(value);
        }
    }

    /// Says of each variable what all of its writes give it.
    pub(super) fn settle(&mut self) {
        // Whoever has the object can call `size=`.
        for variable in std::mem::take(&mut self.written) {
            self.give(self.objects.get(&variable).copied(), Builder::unknown());
        }
        for (variable, list) in std::mem::take(&mut self.filled) {
            self.give(self.objects.get(&variable).copied(), list);
        }
        for (variable, ways) in std::mem::take(&mut self.given) {
            let value = self.one_of(&ways);
            // Of one that only starts with `nil`, others write the rest.
            let is_told = !matches!(self.b.facts.terms[value], Term::Unknown | Term::Literal(Literal::Nothing));
            if is_told {
                self.b.facts.decls[DeclId::new(variable)].typing = Typing::Value(value);
            }
        }
    }

    /// What a method gives back. No other file knows its variables, so what these are given takes their place.
    pub(super) fn result(&mut self, last: TermId, ends: Vec<TermId>) -> TermId {
        let (mut open, mut ways, mut seen) = (ends, Vec::new(), HashSet::new());
        open.push(last);
        while let Some(way) = open.pop() {
            match self.b.facts.terms[way] {
                Term::Call { callee, args } if callee == Builder::unknown() => open.extend(self.b.facts.list(args)),
                Term::Name(id) if self.locals.contains_key(&id.index()) => {
                    let variable = self.locals[&id.index()];
                    if seen.insert(variable) {
                        open.extend(self.given.get(&variable).into_iter().flatten());
                    }
                }
                _ => ways.push(way),
            }
            if ways.len() + open.len() > MAX_WAYS {
                return Builder::unknown();
            }
        }
        self.one_of(&ways)
    }
}
