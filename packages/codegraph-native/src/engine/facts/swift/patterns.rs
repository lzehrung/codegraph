//! A pattern sees its input before it introduces names. The successful branch
//! of a guard lasts through the rest of the block, not through its `else`.
use super::*;

impl Swift<'_, '_> {
    pub(super) fn variable(&mut self, name: Node, ty: Typing, after: u32, flags: Properties) {
        if self.b.text(name) == "_" {
            self.identifier(name, Place::Bare, Usage::Write);
            return;
        }
        let id = self.declare(name, DeclKind::Variable, flags);
        let decl = &mut self.b.facts.decls[id];
        decl.typing = ty;
        decl.visible_from = after;
    }

    pub(super) fn pattern(&mut self, node: Node, bind: bool, subject: TermId, after: u32, flags: Properties) {
        let bind = bind || child(node, "value_binding_pattern").is_some();
        if let Some(ty) = named(node).filter(|_| token(node, "as").is_some()) {
            // `let e as ErrorType` declares e before the type use.
            let cast = self.b.term(Term::Unknown);
            if let Some(inner) = child(node, "pattern") {
                self.pattern(inner, bind, cast, after, flags);
            }
            let value = self.node(ty);
            self.b.facts.terms[cast] = Term::Cast(value);
            return;
        }
        let mut payload = subject;
        let mut slot = 0;
        for part in parts(node) {
            if part.kind() == "pattern" {
                let ty = self.slot(payload, slot);
                self.pattern(part, bind, ty, after, flags);
                slot += 1;
            } else if !is_name(part) {
                self.node(part);
            } else if part.prev_sibling().is_some_and(|before| before.kind() == ".") {
                payload = self.leading(part, subject);
            } else if calls::followed_by(part, ":") {
                // A tuple label or a case's external label, never a binding.
                self.b.add_use(part, Place::Excluded(Exclusion::Description), Usage::Read);
            } else if bind || node.child_by_field_name("bound_identifier") == Some(part) {
                self.variable(part, Typing::Value(subject), after, flags);
            } else {
                self.node(part);
            }
        }
    }

    fn initializer(&mut self, value: TermId) -> Typing {
        match self.b.facts.terms[value] {
            Term::Unknown => Typing::Unknown,
            Term::Call { .. } | Term::Cast(_) | Term::Sequence(_) | Term::Map(..) | Term::Applied { .. } => Typing::Value(value),
            _ => Typing::Written(self.suggest(Term::TypeOf(value))),
        }
    }

    fn attributes(&mut self, modifiers: Node) -> Option<TermId> {
        let mut wrappers = Vec::new();
        for part in parts(modifiers) {
            if part.kind() != "attribute" { self.node(part); continue; }
            let mut arguments = parts(part);
            if let Some(name) = arguments.next() { wrappers.push(self.node(name)); }
            for arg in arguments { self.node(arg); }
        }
        if let [only] = *wrappers { Some(only) } else { None }
    }

    pub(super) fn property(&mut self, node: Node) {
        let mut flags = self.flags(node);
        let local = self.member().is_none() && !self.b.is_top(self.b.scope());
        if self.member().is_some() && node.child_by_field_name("computed_value").is_none() {
            let attrs = child(node, "modifiers").into_iter().flat_map(parts);
            let generated = attrs.into_iter().any(|part| match self.b.text(part) {
                "lazy" => true,
                "@usableFromInline" | "@inlinable" => false,
                _ => part.kind() == "attribute",
            });
            if !generated { flags |= marks::STORED; }
        }
        let before = self.is_static;
        if self.member().is_some() { self.is_static = flags.has(Flags::STATIC); }
        let mut wrapper = None;
        let mut children = parts(node).peekable();
        while let Some(pattern) = children.next() {
            if pattern.kind() == "modifiers" {
                wrapper = self.attributes(pattern);
                continue;
            }
            if pattern.kind() != "pattern" {
                self.node(pattern);
                continue;
            }
            // A name cut off by an unrecognised character is not the shorter
            // name that happens to precede the error.
            if pattern.next_sibling().is_some_and(|n| n.is_error() && n.start_byte() == pattern.end_byte()) {
                continue;
            }
            let first = self.b.facts.decls.len();
            let tuple = child(pattern, "pattern").map(|_| self.b.term(Term::Unknown));
            self.pattern(pattern, true, tuple.unwrap_or_else(Builder::unknown), 0, flags);
            let past = self.b.facts.decls.len();
            let mut ty = Typing::Unknown;
            let mut end = self.b.span(pattern).end;
            let mut has_default = false;
            let mut callable = false;
            while let Some(part) = children.next_if(|p| p.kind() != "pattern") {
                end = self.b.span(part).end;
                let expected = if let Typing::Written(value) = ty { value } else { Builder::unknown() };
                let previous = std::mem::replace(&mut self.result, expected);
                let accessor = matches!(part.kind(), "computed_property" | "willset_didset_block");
                let member_body = accessor && flags.has(Flags::MEMBER) && past == first + 1;
                if member_body {
                    let scope = self.scope(part, ScopeKind::Block);
                    self.b.facts.scopes[scope].decl = Some(DeclId::new(first));
                }
                let value = self.expecting(part, expected);
                if member_body { self.b.leave(); }
                self.result = previous;
                match part.kind() {
                    "type_annotation" => {
                        ty = Typing::Written(value);
                        has_default = child(part, "optional_type").is_some();
                        callable = self.function_type_under_optional(value).is_some();
                    }
                    "computed_property" | "willset_didset_block" => {}
                    _ => {
                        has_default = true;
                        // A method value has no call syntax. Keep its written
                        // function type as the context that selects an overload.
                        if matches!(self.b.facts.terms[value], Term::Name(_)) {
                            if let Some(target) = self.function_type_under_optional(expected) {
                                self.b.term(Term::WithTarget { value, target });
                            }
                        }
                        if matches!(ty, Typing::Unknown) {
                            ty = if tuple.is_some() { Typing::Value(value) } else { self.initializer(value) };
                            callable = part.kind() == "lambda_literal";
                        }
                    }
                }
            }
            if let Some(slot) = tuple {
                if let Typing::Written(value) | Typing::Value(value) = ty {
                    self.b.facts.terms[slot] = Term::Cast(value);
                }
            } else if let Some(target) = wrapper {
                let value = match ty {
                    Typing::Written(term) | Typing::Value(term) => term,
                    Typing::Unknown => Builder::unknown(),
                };
                ty = Typing::Written(self.b.term(Term::WithTarget { value, target }));
                if first + 1 == past {
                    let property = DeclId::new(first);
                    let name = self.b.facts.decls[property].name;
                    for prefix in ["_", "$"] {
                        let other = self.b.name(&format!("{prefix}{}", self.b.facts.text(name)));
                        self.b.facts.also.push((property, other));
                    }
                }
            }
            for decl in &mut self.b.facts.decls.as_mut_slice()[first..past] {
                if local { decl.visible_from = end; }
                if has_default { decl.flags |= Flags::OPTIONAL; }
                if callable && tuple.is_none() { decl.flags |= Flags::CALLABLE; }
                if tuple.is_none() && first + 1 == past { decl.typing = ty; }
            }
        }
        self.is_static = before;
    }

    pub(super) fn input(&mut self, node: Node) {
        let Some(name) = named(node).filter(|&word| is_name(word) || word.kind() == "self_expression") else { return };
        let lambda = node.kind() == "lambda_parameter";
        let shorthand = !lambda && node.child_by_field_name("value").is_none();
        let mut ty = if shorthand { self.previous(name) } else { Typing::Unknown };
        let flags = if shorthand { Flags::OPEN_USES } else { Flags::default() };
        let id = self.declare(name, DeclKind::Variable, flags);
        // Every capture initializer runs in the enclosing context, before
        // any binding of this capture list is available.
        let start = node.parent().filter(|p| p.kind() == "capture_list").unwrap_or(node);
        self.b.facts.decls[id].visible_from = self.b.span(start).end;
        for part in parts(node).filter(|part| part.start_byte() >= name.end_byte()) {
            let term = self.node(part);
            ty = if lambda { Typing::Written(term) } else { Typing::Value(term) };
        }
        if lambda && matches!(ty, Typing::Unknown) {
            let index = node.parent().map_or(0, |params| parts(params).take_while(|p| *p != node).count());
            ty = Typing::Value(self.callback_input(index as u32));
        }
        self.b.facts.decls[id].typing = ty;
    }

    fn previous(&mut self, name: Node) -> Typing {
        let (_, word) = self.b.spelled(name);
        let (decl, _) = self.b.meant(self.b.scope(), word);
        // The token also reads an outer name, possibly in another file.
        // That role cannot be edited independently of the declaration.
        self.b.add_use(name, Place::Hint(None), Usage::Read);
        decl.map_or(Typing::Unknown, |id| {
            self.b.facts.decls[id].flags |= Flags::OPEN_USES;
            self.b.facts.decls[id].typing
        })
    }

    pub(super) fn iteration(&mut self, node: Node) {
        let item = node.child_by_field_name("item");
        let end = node.child_by_field_name("collection").map_or(0, |part| self.b.span(part).end);
        self.scope(node, ScopeKind::Block);
        let slot = self.b.term(Term::Unknown);
        for part in parts(node) {
            if Some(part) == item {
                self.pattern(part, true, slot, end, Flags::default().into());
            } else {
                let of = self.node(part);
                if Some(part) == node.child_by_field_name("collection") {
                    self.b.facts.terms[slot] = Term::Element { of, part: Part::Each };
                }
            }
        }
        self.b.leave();
    }

    pub(super) fn condition(&mut self, node: Node) {
        let outer = self.b.scope();
        let success = self.scope(node, ScopeKind::Block);
        let guard = node.kind() == "guard_statement";
        if guard {
            self.b.facts.scopes[success].span.end = self.b.facts.scopes[outer].span.end;
        }
        let mut items = Vec::new();
        let mut cursor = node.walk();
        let mut in_test = true;
        for (i, part) in node.children(&mut cursor).enumerate() {
            let field = node.field_name_for_child(i as u32);
            let end = matches!(part.kind(), "{" | "else");
            if in_test && (end || part.kind() == "," && field != Some("condition")) {
                self.test(&items, self.b.span(part).start);
                items.clear();
                in_test = !end;
            }
            if part.kind() == "else" {
                self.b.stand_in(outer);
            } else if in_test {
                items.push((part, field));
            } else if part.is_named() {
                self.node(part);
            }
        }
        self.b.stand_in(if guard { success } else { outer });
    }

    fn test(&mut self, items: &[(Node, Option<&str>)], after: u32) {
        let bind = items.iter().any(|(n, _)| n.kind() == "value_binding_pattern");
        let assigned = items.iter().position(|(n, _)| n.kind() == "=");
        let subject = assigned.map(|_| self.b.term(Term::Unknown));
        let mut payload = None;
        let mut slot = 0;
        for (index, &(part, field)) in items.iter().enumerate().filter(|(_, (part, _))| part.is_named()) {
            if let Some((_, target)) = assigned.zip(subject).filter(|(equals, _)| index > *equals) {
                let value = self.node(part);
                self.b.facts.terms[target] = Term::TypeOf(value);
            } else if field == Some("bound_identifier") {
                // In `if let x` only the new binding has a written name.
                let ty = subject.map_or_else(|| self.previous(part), Typing::Written);
                let flags = if assigned.is_none() { Flags::OPEN_USES } else { Flags::default() };
                self.variable(part, ty, after, flags.into());
            } else if part.kind() == "pattern" {
                let ty = self.slot(payload.or(subject).unwrap_or_else(Builder::unknown), slot);
                self.pattern(part, bind, ty, after, Flags::default().into());
                slot += 1;
            } else if is_name(part) && part.prev_sibling().is_some_and(|n| n.kind() == ".") {
                payload = Some(self.leading(part, subject.unwrap_or_else(Builder::unknown)));
            } else if is_name(part) && calls::followed_by(part, ":") {
                self.b.add_use(part, Place::Excluded(Exclusion::Description), Usage::Read);
            } else {
                self.node(part);
            }
        }
    }
}
