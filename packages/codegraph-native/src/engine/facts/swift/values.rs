//! Expected types are terms, not guessed names. A label and a leading dot in
//! its argument consult the same call. Only the trusting pass reads hints.
use super::*;

impl Swift<'_, '_> {
    pub(super) fn expecting(&mut self, node: Node, expected: TermId) -> TermId {
        self.expected = expected;
        let value = self.node(node);
        // A damaged node can be skipped without entering `read`.
        self.expected = Builder::unknown();
        value
    }

    pub(super) fn children_expecting(&mut self, node: Node, expected: TermId) -> TermId {
        let mut value = Builder::unknown();
        for part in parts(node) {
            let term = self.expecting(part, expected);
            if term != Builder::unknown() { value = term; }
        }
        value
    }

    pub(super) fn leading(&mut self, word: Node, expected: TermId) -> TermId {
        let of = if expected == Builder::unknown() { expected } else {
            let instance = self.b.term(Term::Cast(expected));
            self.b.term(Term::TypeOf(instance))
        };
        self.identifier(word, Place::Member(of), Usage::Read)
    }

    pub(super) fn argument(&mut self, value: Node, callee: TermId, index: usize) -> TermId {
        let literal = match value.kind() {
            "simple_identifier" => return self.node(value),
            "integer_literal" | "hex_literal" | "oct_literal" | "bin_literal" => Some("Int"),
            "real_literal" => Some("Double"),
            "line_string_literal" | "multi_line_string_literal" | "raw_string_literal" => Some("String"),
            "boolean_literal" => Some("Bool"),
            _ => None,
        };
        if let Some(ty) = literal {
            self.children(value);
            let name = self.b.name(ty);
            return self.b.term(Term::BuiltIn(name));
        }
        let expected = self.slot(callee, index);
        self.expecting(value, expected)
    }

    pub(super) fn slot(&mut self, of: TermId, index: usize) -> TermId {
        if of == Builder::unknown() { return of; }
        self.b.term(Term::Element { of, part: Part::Nth(index as u32) })
    }

    fn comparison_slot(&mut self, op: Node, other: TermId, index: usize) -> TermId {
        let name = self.b.name(self.b.text(op));
        let target = self.b.term(Term::BuiltIn(name));
        let operands = self.b.term(Term::WithTarget { value: other, target });
        self.slot(operands, index)
    }

    pub(super) fn comparison(&mut self, node: Node) -> TermId {
        let mut operands = parts(node);
        let Some(left) = operands.next() else { return Builder::unknown() };
        let op = node.child_by_field_name("op");
        let reverse = left.kind() == "prefix_expression" && token(left, ".").is_some();
        let expected = if reverse { self.b.term(Term::Unknown) } else { Builder::unknown() };
        let lhs = self.expecting(left, expected);
        for part in operands.filter(|part| Some(*part) != op) {
            let Some(op) = op else { self.expecting(part, lhs); continue };
            if reverse {
                let rhs = self.node(part);
                let slot = self.comparison_slot(op, rhs, 0);
                self.b.facts.terms[expected] = Term::Cast(slot);
            } else if part.kind() == "prefix_expression" || part.kind() == "call_expression" {
                let slot = self.comparison_slot(op, lhs, 1);
                self.expecting(part, slot);
            } else {
                self.node(part);
            }
        }
        if node.kind() == "nil_coalescing_expression" { lhs } else { Builder::unknown() }
    }

    pub(super) fn suggest(&mut self, hint: Term) -> TermId {
        let unknown = self.b.term(Term::Unknown);
        self.b.facts.hints.push((unknown, hint));
        unknown
    }

    pub(super) fn closure(&mut self, node: Node, expected: TermId) {
        let scope = self.scope(node, ScopeKind::Function);
        self.b.facts.scopes[scope].unnamed = Unnamed::Closure;
        let result = std::mem::replace(&mut self.result, Builder::unknown());
        let callback = std::mem::replace(&mut self.callback, expected);
        self.children(node);
        self.callback = callback;
        self.result = result;
        self.b.leave();
    }

    pub(super) fn callback_input(&mut self, index: u32) -> TermId {
        if self.callback == Builder::unknown() { return self.callback; }
        self.suggest(Term::Element { of: self.callback, part: Part::Nth(index) })
    }

    pub(super) fn selection(&mut self, member: TermId) -> TermId {
        // Keep a declared member, including its metatype. Only the
        // trusting pass can supply a missing library operation.
        self.b.term(Term::Element { of: member, part: Part::Rest })
    }

    pub(super) fn function_type(&mut self, node: Node) -> TermId {
        let mut params = Vec::new();
        let mut result = None;
        for part in parts(node) {
            if Some(part) == node.child_by_field_name("params") {
                params.extend(parts(part).map(|one| self.node(one)));
            } else { result = Some(self.node(part)); }
        }
        let params = self.b.list(&params);
        let results = self.b.list(result.as_slice());
        let signature = self.b.facts.signatures.push(Signature { params, results, ..Signature::default() });
        self.b.term(Term::Function(signature))
    }

    /// An in-project declaration wins over the corresponding library type.
    pub(super) fn collection_type(&mut self, node: Node, base: TermId, args: Node) -> TermId {
        let head = first_part(node).map(|word| self.b.text(word)).unwrap_or_default();
        if node.named_child_count() != 2 || !matches!(head, "Array" | "ArraySlice" | "ContiguousArray" | "Set" | "Dictionary" | "Optional") {
            self.node(args);
            return base;
        }
        let mut types = parts(args).map(|part| self.node(part));
        let first = types.next().unwrap_or_else(Builder::unknown);
        let next = types.next();
        types.for_each(drop);
        let platform = match (head, next) {
            ("Dictionary", Some(value)) => self.b.term(Term::Map(first, value)),
            ("Optional", None) => first,
            (_, None) => self.b.term(Term::Sequence(first)),
            _ => return base,
        };
        self.b.term(Term::Either(base, platform))
    }

    pub(super) fn collection(&mut self, node: Node, expected: TermId) -> TermId {
        let tuple = matches!(node.kind(), "tuple_expression" | "tuple_type");
        if tuple && node.named_child_count() == 1 { return self.children_expecting(node, expected); }
        let map = matches!(node.kind(), "dictionary_literal" | "dictionary_type");
        let element = if expected == Builder::unknown() || tuple { Builder::unknown() } else {
            // Constructing a literal need not take the type iteration gives.
            let of = self.b.term(Term::TypeOf(expected));
            let part = if map { Part::Value } else { Part::Each };
            self.b.term(Term::Element { of, part })
        };
        let mut keys = Vec::new();
        let mut values = Vec::new();
        for (i, part) in parts(node).enumerate() {
            if map && i % 2 == 0 { keys.push(self.node(part)); continue; }
            if tuple && is_name(part) && calls::followed_by(part, ":") {
                self.b.add_use(part, Place::Excluded(Exclusion::Description), Usage::Read);
                continue;
            }
            let context = if tuple { self.slot(expected, values.len()) } else { element };
            values.push(self.expecting(part, context));
        }
        if tuple {
            let args = self.b.list(&values);
            let name = self.b.name("tuple");
            let base = self.b.term(Term::BuiltIn(name));
            return self.b.term(Term::Applied { base, args });
        }
        let mut common = |terms: &[TermId]| match terms {
            [] => Builder::unknown(),
            [only] => *only,
            _ => { let list = self.b.list(terms); self.b.term(Term::OneOf(list)) }
        };
        let value = common(&values);
        let collection = if map { Term::Map(common(&keys), value) } else { Term::Sequence(value) };
        self.b.term(collection)
    }
}
