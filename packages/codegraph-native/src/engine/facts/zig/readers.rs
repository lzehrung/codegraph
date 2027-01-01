//! Calls whose arguments carry names read at run time. A literal key is a possible use of
//! just that name. An observed value affects a rename, not the written list of references.
use super::*;

#[derive(Clone, Copy)]
enum Reads {
    Value(usize),
    Key(usize, &'static str),
    Format(usize),
}

fn format_position(name: &str) -> Option<usize> {
    match name {
        "print" | "panic" | "info" | "warn" | "debug" | "err" => Some(0),
        "bufPrint" | "bufPrintZ" | "allocPrint" | "allocPrintZ" => Some(1),
        _ => None,
    }
}

fn tag_reader(name: &str) -> bool {
    matches!(name, "@tagName" | "stringToEnum" | "tagName")
}

pub(crate) fn reads_tags(name: &str) -> bool {
    tag_reader(name) || format_position(name).is_some()
}

impl Zig<'_, '_> {
    // Argument positions count only written arguments, including an explicit receiver.
    fn reads(&self, callee: Node) -> Option<Reads> {
        use Reads::*;
        if !matches!(callee.kind(), "field_expression" | "identifier" | "builtin_identifier") {
            return None;
        }
        let owner = callee.child_by_field_name("object");
        let word = callee.child_by_field_name("member").unwrap_or(callee);
        let context = owner.map(|o| self.b.text(o.child_by_field_name("member").unwrap_or(o)));
        match self.b.text(word) {
            "@fieldParentPtr" => Some(Key(0, FIELDS)),
            "@offsetOf" | "@bitOffsetOf" | "@unionInit" | "@FieldType" | "@hasField" | "fieldIndex" => Some(Key(1, FIELDS)),
            "@hasDecl" | "hasFn" | "hasMethod" => Some(Key(1, DECLS)),
            "@field" => Some(Key(1, COMPUTED)),
            "@typeInfo" | "@typeName" | "fieldNames" | "fields" => Some(Value(0)),
            name if tag_reader(name) => Some(Value(0)),
            "stringify" | "fmt" | "jsonStringify" | "serialize" => Some(Value(0)),
            "serializeAlloc" | "stringifyAlloc" => Some(Value(1)),
            "value" if context == Some("Stringify") => Some(Value(0)),
            "valueAlloc" | "write" if context == Some("Stringify") => Some(Value(1)),
            "write" if owner.is_some_and(|o| self.stringify_writer(o)) => Some(Value(0)),
            name if name.starts_with("parseFrom") => Some(Value(0)),
            name if context == Some("parse") && name.starts_with("from") => Some(Value(0)),
            name => format_position(name).map(Format),
        }
    }

    // A write to an ordinary byte stream does not inspect field names.
    fn stringify_writer(&self, owner: Node) -> bool {
        let facts = &self.b.facts;
        let name = Name::new(self.b.text(owner));
        let found = facts.scopes_from(self.b.scope()).find_map(|(scope, _)| {
            self.b.bindings.get(&(scope, name))?.decls().next()
        });
        let Some(decl) = found else { return false };
        let (Typing::Written(mut ty) | Typing::Value(mut ty)) = facts.decls[decl].typing else { return false };
        while let Term::TypeOf(of) | Term::Pointer(of) | Term::Cast(of) = facts.terms[ty] {
            ty = of;
        }
        name_in(facts, ty).is_some_and(|id| facts.text(facts.uses[id].name) == "Stringify")
    }

    pub(super) fn builtin_read(&mut self, word: Node, callee: TermId, args: Node) {
        match self.reads(word) {
            Some(Reads::Value(_)) => {
                let ty = self.content(args);
                self.observe(callee, &[ty]);
            }
            Some(Reads::Key(index, kind)) => {
                let mut owner = None;
                for (i, arg) in parts(args).enumerate() {
                    if i == index {
                        self.reflected_key(arg, kind, owner);
                    } else {
                        owner = Some(self.node(arg));
                    }
                }
            }
            _ => { self.node(args); }
        }
    }

    // The derived call has only the arguments whose names are observed. Keep the real
    // call separately, with its true arity and argument types.
    fn observe(&mut self, callee: TermId, values: &[TermId]) {
        let args = self.b.list(values);
        let call = self.b.term(Term::Call { callee, args });
        self.b.facts.derived.push(call);
    }

    fn reflected_key(&mut self, key: Node, kind: &'static str, owner: Option<TermId>) -> TermId {
        let literal = key.kind() == "string" && key.named_child_count() == 1;
        if let Some(text) = first_part(key).filter(|part| literal && part.kind() == "string_content") {
            self.b.add_use(text, Place::Member(Builder::unknown()), Usage::Perhaps);
            return Builder::unknown();
        }
        let value = self.node(key);
        let fields_only = kind == COMPUTED && owner.is_some_and(|term| self.pointer_parameter(term));
        self.computed(key, if fields_only { FIELDS } else { kind });
        value
    }

    pub(super) fn arguments<'t>(&mut self, word: Node, callee: TermId, arguments: impl Iterator<Item = Node<'t>>) -> Vec<TermId> {
        let read = self.reads(word);
        let mut args = Vec::new();
        let mut format = None;
        for (i, arg) in arguments.enumerate() {
            let value = match read {
                Some(Reads::Key(index, kind)) if index == i => self.reflected_key(arg, kind, args.first().copied()),
                Some(Reads::Value(index)) if index == i => self.observed_argument(callee, arg, None),
                Some(Reads::Format(index)) if i == index && arg.kind() == "string" => {
                    format = Some(self.b.text(arg)).filter(|text| text.contains("{t}"));
                    self.node(arg)
                }
                Some(Reads::Format(index)) if i == index + 1 && format.is_some() => self.observed_argument(callee, arg, format),
                _ => self.node(arg),
            };
            args.push(value);
        }
        args
    }

    fn observed_argument(&mut self, callee: TermId, arg: Node, format: Option<&str>) -> TermId {
        if arg.kind() != "anonymous_struct_initializer" {
            let value = self.node(arg);
            self.observe(callee, &[value]);
            return value;
        }
        // The anonymous record has no named owner, but its values can each have one.
        // For a literal format only the slots printed as tags carry names. Doubled
        // opening braces are plain text, not another argument.
        let mut slots = format.into_iter().flat_map(|text| text.split("{{")).flat_map(|s| s.split('{').skip(1));
        for entry in first_part(arg).into_iter().flat_map(parts) {
            let value = self.literal_entry(entry, Builder::unknown());
            if format.is_none() || slots.next().is_some_and(|s| s.starts_with("t}")) {
                self.observe(callee, &[value]);
            }
        }
        Builder::unknown()
    }
}
