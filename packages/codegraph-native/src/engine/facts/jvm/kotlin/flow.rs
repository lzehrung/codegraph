//! Refinements belong to a local binding and a control path, never to its spelling.
//! A delayed function cannot assume that a test in its caller is still in force.
use super::*;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Flow {
    pub(super) mutable: HashSet<DeclId>,
    pub(super) writes: HashMap<DeclId, Vec<TermId>>,
    captured: HashSet<DeclId>,
    refinements: Vec<(DeclId, TermId)>,
    pub(super) guards: Vec<(ScopeId, DeclId, TermId)>,
    pub(super) test: Option<Test>,
    /// Whether the innermost `when` asks for `this`, and what a test has just found out about it.
    pub(super) is_this: bool,
    this: Option<TermId>,
}

#[derive(Clone, Copy)]
pub(super) struct Test {
    decl: DeclId,
    value: TermId,
    positive: bool,
}

fn leaves(node: Node) -> bool {
    let tail = if node.kind() == "block" { parts(node).last().unwrap_or(node) } else { node };
    matches!(tail.kind(), "return_expression" | "throw_expression") && field(tail, "label").is_none()
}

impl Kotlin<'_, '_> {
    pub(super) fn wrote(&mut self, target: TermId, value: TermId) {
        if let Some(id) = self.local(target).filter(|id| self.flow.mutable.contains(id)) {
            let home = self.b.facts.decls[id].scope;
            let function = self.b.function_scope();
            if !self.b.facts.scopes_from(home).any(|(scope, _)| scope == function) {
                self.flow.captured.insert(id);
            }
            for (_, decl, term) in &mut self.flow.guards {
                if *decl == id {
                    *term = Builder::unknown();
                }
            }
            self.flow.writes.entry(id).or_default().push(value);
        }
    }
    /// A written type is stable. Otherwise the initializer and every write,
    /// including a write from a captured scope, must agree.
    pub(super) fn finish_writes(&mut self) {
        // A captured write may run before a read that precedes it in the text.
        for &(decl, guard) in &self.flow.refinements {
            if self.flow.captured.contains(&decl) {
                self.b.facts.terms[guard] = Term::Unknown;
            }
        }
        for (id, mut values) in self.flow.writes.drain() {
            let Typing::Value(initial) = self.b.facts.decls[id].typing else {
                continue;
            };
            values.push(initial);
            let list = self.b.list(&values);
            let ty = self.b.term(Term::OneOf(list));
            self.b.facts.decls[id].typing = Typing::Value(ty);
        }
    }
    pub(super) fn local(&self, term: TermId) -> Option<DeclId> {
        let Term::Name(id) = self.b.facts.terms[term] else {
            return None;
        };
        let each = &self.b.facts.uses[id];
        if each.place != Place::Bare {
            return None;
        }
        self.b.meant(each.scope, each.name).0
    }
    pub(super) fn refined(&self, term: TermId) -> Option<TermId> {
        if self.flow.guards.is_empty() {
            return None;
        }
        let id = self.local(term)?;
        let function = self.b.function_scope();
        self.flow
            .guards
            .iter()
            .rev()
            .find_map(|&(scope, decl, value)| (function == scope && decl == id).then_some(value))
            // A write cancels the old type test, not the binding. A later
            // test needs the original name to refine it again.
            .filter(|&value| value != Builder::unknown())
    }
    fn assume(&mut self, test: Option<Test>, positive: bool) {
        if let Some(test) =
            test.filter(|test| test.positive == positive && self.b.facts.decls[test.decl].flags.has(Flags::LOCAL))
        {
            if self.flow.mutable.contains(&test.decl) {
                self.flow.refinements.push((test.decl, test.value));
            }
            self.flow.guards.push((self.b.function_scope(), test.decl, test.value));
        }
    }
    pub(super) fn test(&mut self, node: Node, subject: Option<DeclId>) -> TermId {
        let mut decl = subject;
        let mut ty = None;
        for part in parts(node) {
            let term = self.node(part);
            if is_type(part) {
                ty = Some(term);
            } else {
                decl = self.local(term);
            }
        }
        let is_this = match node.kind() {
            "is_expression" => first_part(node).is_some_and(|part| self.b.text(part) == "this"),
            _ => self.flow.is_this,
        };
        self.flow.this = ty.filter(|_| is_this && !has(node, "!is")).map(|ty| self.b.term(Term::Cast(ty)));
        self.flow.test = decl.zip(ty).map(|(decl, ty)| Test {
            decl,
            value: self.b.term(Term::Cast(ty)),
            positive: !has(node, "!is"),
        });
        self.builtin("Boolean")
    }
    /// Reads code in which `this` has another type as well, and with it the names in there.
    fn narrowed(&mut self, node: Node, this: Option<TermId>) -> TermId {
        let Some(this) = this else { return self.node(node) };
        let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
        self.b.facts.scopes[scope].opening = Some(Opening::MembersOf(this));
        let value = self.node(node);
        self.b.leave();
        value
    }
    pub(super) fn statement(&mut self, node: Node) -> TermId {
        let result = self.node(node);
        if node.kind() == "call_expression" {
            let node = first_part(node)
                .filter(|n| n.kind() == "call_expression" && child(node, "annotated_lambda").is_some())
                .unwrap_or(node);
            let head = first_part(node).filter(|p| p.kind() == "identifier");
            let contract = head.is_some_and(|p| {
                matches!(self.b.text(p), "require" | "check") && self.b.declaring_scope(self.b.text(p)).is_none()
            });
            let arg = child(node, "value_arguments").and_then(first_part).and_then(first_part);
            if contract && arg.is_some_and(|a| matches!(a.kind(), "is_expression" | "binary_expression")) {
                self.assume(self.flow.test, true);
            }
        }
        result
    }
    pub(super) fn conditional(&mut self, node: Node) -> TermId {
        let mut items = parts(node);
        let Some(condition) = items.next() else { return Builder::unknown() };
        self.node(condition);
        let this = self.flow.this.take().filter(|_| condition.kind() == "is_expression");
        let test = self.flow.test.filter(|_| matches!(condition.kind(), "is_expression" | "binary_expression"));
        let start = self.flow.guards.len();
        let mut values = Vec::new();
        let mut survives = None;
        for (index, branch) in items.enumerate() {
            let positive = index == 0;
            self.assume(test, positive);
            let value = self.narrowed(branch, this.filter(|_| positive));
            if leaves(branch) {
                survives = Some(!positive);
            } else {
                values.push(value);
            }
            self.flow.guards.truncate(start);
        }
        if let Some(side) = survives {
            self.assume(test, side);
        }
        self.options(&values)
    }
    pub(super) fn entry_result(&mut self, node: Node, subject: Option<DeclId>) -> TermId {
        let start = self.flow.guards.len();
        let (mut value, mut this) = (Builder::unknown(), None);
        for part in parts(node) {
            if part.kind() == "type_test" && !has(node, ",") {
                self.test(part, subject);
                this = self.flow.this.take();
                self.assume(self.flow.test, true);
            } else if matches!(part.kind(), "binary_expression" | "is_expression")
                && !has(node, ",")
                && part.next_named_sibling().is_some()
            {
                self.node(part);
                this = self.flow.this.take().filter(|_| part.kind() == "is_expression");
                self.assume(self.flow.test, true);
            } else {
                value = self.narrowed(part, this);
            }
        }
        self.flow.guards.truncate(start);
        value
    }
    pub(super) fn binary(&mut self, node: Node) -> TermId {
        let mut items = parts(node);
        let Some(left) = items.next() else { return Builder::unknown() };
        let start = self.flow.guards.len();
        let a = self.node(left);
        let test = self.flow.test.filter(|_| matches!(left.kind(), "is_expression" | "binary_expression"));
        let conjunction = has(node, "&&");
        if conjunction || has(node, "||") {
            self.assume(test, conjunction);
        }
        let right_is_null = parts(node).nth(1).is_some_and(|n| self.b.text(n) == "null");
        let b = items.map(|part| self.node(part)).last().unwrap_or_else(Builder::unknown);
        self.flow.guards.truncate(start);
        self.flow.test = if right_is_null && (has(node, "!=") || has(node, "==")) {
            self.local(a).map(|decl| Test { decl, positive: has(node, "!="), value: self.b.term(Term::Dereference(a)) })
        } else if conjunction {
            test.filter(|t| t.positive)
        } else {
            None
        };
        if has(node, "?:") {
            let value = self.b.term(Term::Dereference(a));
            if parts(node).nth(1).is_some_and(leaves) {
                value
            } else {
                self.options(&[value, b])
            }
        } else if ["==", "!=", "===", "!==", "&&", "||", "<", ">", "<=", ">="].iter().any(|token| has(node, token)) {
            self.builtin("Boolean")
        } else {
            Builder::unknown()
        }
    }
}
