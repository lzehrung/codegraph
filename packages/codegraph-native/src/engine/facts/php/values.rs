//! What the values in an expression are, and which variable each name means.

use super::slots::Write;
use super::*;

impl<'s> Php<'_, 's> {
    /// A variable at a place that uses it, or that gives it its first value.
    pub(super) fn variable(&mut self, node: Node, usage: Usage) -> TermId {
        let word = in_braces(node).unwrap_or(node);
        let name = plain(self.b.source, word);
        let known = self.b.name_as(&Room::Variable.member(name), &format!("${name}"));
        let depth = self.frames.len();
        let frame = self.frames.last_mut().expect("a file has a frame");
        if name == "this" {
            self.b.add_use_as(node, known, Place::Excluded(Exclusion::Description), usage);
            return frame.this.map_or(Builder::unknown(), |class| self.b.term(Term::This { class, instance: true }));
        }
        let is_known = frame.decls.contains_key(name) || frame.taken.contains(name) || frame.slots.globals.contains(name);
        let anchor = frame.slots.anchors.get(name).copied().filter(|(at, _)| *at == node.start_byte() && !is_known);
        if let Some((_, from)) = anchor {
            let scope = frame.scope;
            let key = Room::Variable.member(name);
            // Code that includes the file gets the variable as well, but it is no part of what the file offers.
            let flags = if frame.is_file { Flags::IMPLICIT_PRIVATE } else { Flags::default() };
            let decl = self.declare(node, &key, DeclKind::Variable, flags.into(), scope, TOP);
            self.frames[depth - 1].decls.insert(name, (decl, from));
            self.share(decl);
            return Builder::unknown();
        }
        let id = self.b.add_use_as(node, known, Place::Bare, usage);
        let is_about = |guard: &&usize| self.guards[**guard].name == name && self.guards[**guard].depth == depth;
        let guard = self.active.iter().rev().find(is_about).copied();
        self.frames[depth - 1].open.push(Open { id, name, at: node.start_byte(), guard, is_rewritten: false, is_passed: false });
        self.b.term(Term::Name(id))
    }

    /// A file that a function includes has the variables of the function. So a question about one of them has to come here.
    pub(super) fn share(&mut self, decl: DeclId) {
        if self.frames.last().is_some_and(|frame| frame.slots.has_include) {
            let name = self.b.facts.decls[decl].name;
            self.b.facts.use_names.push((name, name));
        }
    }

    /// Ends a function: each use of a variable in it gets what it means.
    pub(super) fn close(&mut self) {
        let Some(mut frame) = self.frames.pop() else { return };
        for open in std::mem::take(&mut frame.open) {
            let Some(&(decl, from)) = frame.decls.get(open.name) else {
                let is_passed = frame.takes_all || frame.taken.contains(open.name);
                match self.frames.last_mut().filter(|_| is_passed) {
                    Some(outer) => {
                        let writes = frame.slots.writes.get(open.name);
                        let is_rewritten = open.is_rewritten || writes.is_some_and(|writes| writes[0].at < open.at);
                        let is_passed = open.is_passed || frame.slots.is_passed_before(open.name, open.at);
                        outer.open.push(Open { guard: None, is_rewritten, is_passed, ..open });
                    }
                    // Nothing gives it a value, and it is none of another function.
                    None if !frame.is_file && !frame.slots.has_include && !frame.slots.globals.contains(open.name) => {
                        let lonely = self.b.name_as(&format!("${} ", open.name), &format!("${}", open.name));
                        self.b.facts.uses[open.id].name = lonely;
                    }
                    None => {}
                }
                continue;
            };
            let value = self.value_at(&mut frame, &open, decl);
            let each = &mut self.b.facts.uses[open.id];
            each.lexical = Lexical::Local(value.unwrap_or(decl));
            if open.at < from {
                each.usage = Usage::Perhaps;
            }
        }
        for (name, (decl, _)) in &frame.decls {
            if frame.slots.is_computed || frame.slots.spelled.contains(name) {
                self.b.facts.decls[*decl].flags |= Flags::OPEN_USES;
            }
        }
    }

    /// The variable with the value that it has at a use, as far as the code around it says.
    fn value_at(&mut self, frame: &mut Frame<'s>, open: &Open<'s>, decl: DeclId) -> Option<DeclId> {
        if open.is_rewritten {
            return Some(*frame.untyped.entry(decl).or_insert_with(|| narrowed(self.b, decl, Term::Unknown)));
        }
        let writes = frame.slots.writes.get(open.name);
        let behind = writes.map_or(0, |writes| writes.partition_point(|write| write.at < open.at));
        let last = writes.and_then(|writes| writes[..behind].iter().rposition(|write| write.from <= open.at));
        let last = last.zip(writes).map(|(at, writes)| (at, &writes[at]));
        if let Some(guard) = open.guard.map(|guard| &mut self.guards[guard]) {
            if last.is_none_or(|(_, last)| last.at < guard.from) {
                let term = Term::Cast(guard.ty);
                return Some(*guard.narrowed.get_or_insert_with(|| narrowed(self.b, decl, term)));
            }
        }
        let (at, last) = last.filter(|(_, last)| last.block.contains(&open.at) && (behind == 1 || last.is_statement))?;
        let value = last.value?;
        // Any function can change a variable of the file.
        let is_known = last.is_statement && !frame.is_file && !open.is_passed;
        let since = if is_known { frame.slots.passes_since(open.name, last, open.at) } else { None };
        let last = &mut frame.slots.writes.get_mut(open.name)?[at];
        if let Some(since) = since {
            let passes = frame.slots.passes.get(open.name).map_or(&[][..], |passes| &passes[since]);
            let calls = passes.iter().map(|pass| frame.handed.get(pass).copied());
            if let Some(settled) = settled(self.b, decl, last, value, calls) {
                return Some(settled);
            }
        }
        let value = self.b.facts.terms[value];
        Some(*last.narrowed.get_or_insert_with(|| narrowed(self.b, decl, value)))
    }

    /// Takes note of what a variable gets.
    pub(super) fn gives(&mut self, node: Node, value: TermId) {
        if node.kind() != "variable_name" {
            return;
        }
        let name = plain(self.b.source, node);
        // A closure writes a variable that it took along for the function around it, at a time that nobody knows.
        let Some(frame) = self.frames.last_mut() else { return };
        let Some(writes) = frame.slots.writes.get_mut(name) else { return };
        if let Ok(at) = writes.binary_search_by_key(&node.start_byte(), |write| write.at) {
            writes[at].value = Some(value);
        }
    }

    pub(super) fn value(&mut self, node: Node) -> TermId {
        match node.kind() {
            "assignment_expression" | "reference_assignment_expression" => return self.assignment(node),
            "augmented_assignment_expression" | "update_expression" => {
                let of = node.child_by_field_name("left").or(node.child_by_field_name("argument"));
                for part in parts(node) {
                    let term = self.node(part);
                    if Some(part) == of {
                        self.b.set_usage(term, Usage::Write);
                    }
                }
            }
            "parenthesized_expression" | "clone_expression" | "error_suppression_expression" => return self.content(node),
            "catch_clause" => self.caught(node),
            "binary_expression" => self.compared(node),
            "object_creation_expression" => return self.made(node),
            "function_call_expression" => return self.called(node),
            "member_call_expression" | "nullsafe_member_call_expression" | "scoped_call_expression" => return self.sent(node),
            "member_access_expression" | "nullsafe_member_access_expression" | "scoped_property_access_expression" => {
                return self.held(node);
            }
            "class_constant_access_expression" => return self.constant(node),
            _ => self.children(node),
        }
        Builder::unknown()
    }

    fn assignment(&mut self, node: Node) -> TermId {
        let (left, right) = (node.child_by_field_name("left"), node.child_by_field_name("right"));
        let mut value = Builder::unknown();
        for part in parts(node) {
            let term = self.node(part);
            if Some(part) == right {
                value = term;
            } else if Some(part) == left {
                self.b.set_usage(term, Usage::Write);
            }
        }
        if let Some(left) = left.filter(|_| value != Builder::unknown()) {
            self.gives(left, value);
        }
        value
    }

    fn caught(&mut self, node: Node) {
        let (ty, name) = (node.child_by_field_name("type"), node.child_by_field_name("name"));
        let mut written = Builder::unknown();
        for part in parts(node) {
            if Some(part) == ty {
                written = self.written(part);
            } else {
                self.node(part);
            }
        }
        let Some(name) = name.filter(|_| written != Builder::unknown()) else { return };
        let Some(frame) = self.frames.last() else { return };
        let word = plain(self.b.source, name);
        let is_only = frame.slots.writes.get(word).is_some_and(|writes| writes.len() == 1);
        match frame.decls.get(word).filter(|_| is_only) {
            Some((decl, _)) => self.b.facts.decls[*decl].typing = Typing::Written(written),
            // Another `catch` or a statement gives the variable something else.
            None => {
                let value = self.b.term(Term::Cast(written));
                self.gives(name, value);
            }
        }
    }

    fn compared(&mut self, node: Node) {
        let is_test = node.child_by_field_name("operator").is_some_and(|sign| sign.kind() == "instanceof");
        let (left, right) = (node.child_by_field_name("left"), node.child_by_field_name("right"));
        for part in parts(node) {
            if !is_test || Some(part) != right || !is_name(part) {
                self.node(part);
                continue;
            }
            let ty = self.class_name(part, Usage::Type);
            let name = left.filter(|left| left.kind() == "variable_name").map(|left| plain(self.b.source, left));
            self.tested = name.map(|name| (name, ty));
        }
    }

    /// Reads the arguments of a call, and how many there are. A call that only names a function has none: `read(...)`.
    pub(super) fn arguments(&mut self, call: TermId, list: Option<Node>) -> (List, Option<u16>) {
        let (mut given, mut is_spread) = (Vec::new(), false);
        for each in list.into_iter().flat_map(parts).filter(|each| each.kind() == "argument") {
            let label = each.child_by_field_name("name").filter(|label| label.kind() == "name");
            let (mut term, mut tag) = (Builder::unknown(), Tag::default());
            for part in parts(each) {
                if Some(part) == label {
                    let name = self.b.name_as(&Room::Variable.member(self.b.text(part)), self.b.text(part));
                    self.b.add_use_as(part, name, Place::Argument(call), Usage::Read);
                    tag.label = Some(name);
                } else if part.kind() == "variadic_unpacking" {
                    (tag.marks, is_spread) = (Marks::MANY, true);
                    self.children(part);
                } else {
                    term = self.node(part);
                    if let Some(frame) = self.frames.last_mut().filter(|_| part.kind() == "variable_name") {
                        frame.handed.insert(part.start_byte(), (call, given.len() as u32));
                    }
                }
            }
            given.push((term, tag));
        }
        let count = count(given.len()).filter(|_| !is_spread);
        (self.b.tagged(&given), count)
    }

    /// Whether code only takes the function: `read(...)`.
    fn is_taken(list: Option<Node>) -> bool {
        list.is_some_and(|list| parts(list).any(|part| part.kind() == "variadic_placeholder"))
    }

    fn call(&mut self, callee: TermId, list: Option<Node>) -> TermId {
        if Self::is_taken(list) {
            return Builder::unknown();
        }
        let call = self.b.term(Term::Unknown);
        let (args, count) = self.arguments(call, list);
        self.b.set_usage(callee, Usage::Call(count));
        self.b.facts.terms[call] = Term::Call { callee, args };
        call
    }

    fn called(&mut self, node: Node) -> TermId {
        let list = node.child_by_field_name("arguments");
        let Some(function) = node.child_by_field_name("function") else { return Builder::unknown() };
        let callee = if is_name(function) { self.named(function, Room::Function, Usage::Read) } else { self.node(function) };
        self.call(callee, list)
    }

    /// What stands before `->` or `::`.
    fn owner(&mut self, node: Node) -> TermId {
        let of = node.child_by_field_name("object").or(node.child_by_field_name("scope")).or(first_part(node));
        match of {
            Some(of) if is_name(of) => self.class_name(of, Usage::Type),
            Some(of) => {
                let value = self.node(of);
                // `$row::make()` asks the class of the object.
                let is_object = node.child_by_field_name("object").is_some();
                if is_object { value } else { self.b.term(Term::TypeOf(value)) }
            }
            None => Builder::unknown(),
        }
    }

    /// The name behind `->` or `::`, or a note that code works it out: `$row->$name`.
    fn member(&mut self, node: Node, of: TermId, room: Room) -> TermId {
        let name = node.child_by_field_name("name").or(node.named_child(1));
        let is_static = node.kind() == "scoped_property_access_expression";
        match name {
            Some(word) if word.kind() == "name" || is_static && word.kind() == "variable_name" => {
                let text = self.b.text(word);
                let name = self.b.name_as(&room.member(text), text);
                let id = self.b.add_use_as(word, name, Place::Member(of), Usage::Read);
                self.b.term(Term::Name(id))
            }
            Some(word) => {
                self.computed(word, of, room);
                self.node(word);
                Builder::unknown()
            }
            None => Builder::unknown(),
        }
    }

    /// A member that code names at run time. Lists of what it can be have to know of it.
    fn computed(&mut self, word: Node, of: TermId, room: Room) {
        let (name, at) = (self.b.name_as(&room.computed(), ""), self.b.span(word).start);
        self.b.push_use(name, Span { start: at, end: at }, Place::Member(of), Usage::Perhaps);
    }

    fn sent(&mut self, node: Node) -> TermId {
        let of = self.owner(node);
        let callee = self.member(node, of, Room::Function);
        self.call(callee, node.child_by_field_name("arguments"))
    }

    fn held(&mut self, node: Node) -> TermId {
        let of = self.owner(node);
        self.member(node, of, Room::Variable)
    }

    fn constant(&mut self, node: Node) -> TermId {
        let of = self.owner(node);
        match node.named_child(1) {
            // `Row::class` is the name of the class as a text.
            Some(word) if self.b.text(word).eq_ignore_ascii_case("class") => {
                self.excluded(word);
                Builder::unknown()
            }
            _ => self.member(node, of, Room::Constant),
        }
    }

    fn made(&mut self, node: Node) -> TermId {
        let Some(of) = first_part(node) else { return Builder::unknown() };
        let (call, list) = (self.b.term(Term::Unknown), parts(node).find(|part| part.kind() == "arguments"));
        let class = match of.kind() {
            "anonymous_class" => {
                let (path, args) = self.class(of, call);
                let class = self.b.term(Term::Space(path));
                self.b.facts.terms[call] = Term::Construct(class, args);
                return call;
            }
            _ if is_name(of) => self.class_name(of, Usage::Construct(None)),
            _ => self.node(of),
        };
        let (args, count) = self.arguments(call, list);
        self.b.set_usage(class, Usage::Construct(count));
        self.b.facts.terms[call] = Term::Construct(class, args);
        call
    }
}

/// The variable once more, with the value that one place says. Only a reader is told.
fn narrowed(b: &mut Builder, decl: DeclId, value: Term) -> DeclId {
    let open = b.term(Term::Unknown);
    b.facts.hints.push((open, value));
    again(b, decl, open)
}

/// The variable with the value of a write, after all of these calls got it. Nothing if nobody has read one of them.
fn settled(
    b: &mut Builder,
    decl: DeclId,
    write: &mut Write,
    value: TermId,
    calls: impl ExactSizeIterator<Item = Option<(TermId, u32)>>,
) -> Option<DeclId> {
    let count = calls.len();
    if write.settled.is_empty() {
        write.settled.push((value, None));
    }
    for call in calls.skip(write.settled.len() - 1) {
        let ((call, argument), value) = (call?, write.settled.last()?.0);
        let term = b.term(Term::Passed { call, argument, value });
        // A reader takes it for what it was.
        let first = b.facts.terms[write.settled[0].0];
        b.facts.hints.push((term, first));
        write.settled.push((term, None));
    }
    let (value, known) = &mut write.settled[count];
    Some(*known.get_or_insert_with(|| again(b, decl, *value)))
}

/// The variable once more, with a value.
fn again(b: &mut Builder, decl: DeclId, value: TermId) -> DeclId {
    let again = Decl { doc: None, typing: Typing::Value(value), narrows: Some(decl), ..b.facts.decls[decl] };
    b.facts.decls.push(again)
}
