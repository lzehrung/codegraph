//! Statements, and the scopes of the variables that they declare.

use super::*;

impl CSharp<'_, '_> {
    /// Reads a statement that has a rule of its own. A variable in a condition or behind `out` lives as long as the statement
    /// of a loop, and otherwise until the end of the block around it.
    pub(super) fn statement(&mut self, node: Node) -> bool {
        match node.kind() {
            "block" | "do_statement" | "fixed_statement" | "for_statement" | "lock_statement" | "using_statement"
            | "while_statement" | "switch_body" => self.in_block(node, |csharp| csharp.children(node)),
            "if_statement" => {
                for (field, part) in fields(node) {
                    let is_embedded = field != "condition" && !matches!(part.kind(), "block" | "if_statement");
                    if is_embedded {
                        self.in_block(part, |csharp| {
                            csharp.node(part);
                        });
                    } else {
                        self.node(part);
                    }
                }
            }
            "foreach_statement" => self.in_block(node, |csharp| csharp.foreach(node)),
            "switch_section" => {
                let shared = self.b.scope();
                self.in_block(node, |csharp| {
                    for part in parts(node) {
                        let declares =
                            matches!(part.kind(), "local_declaration_statement" | "local_function_statement");
                        csharp.declaring_scope = declares.then_some(shared);
                        csharp.node(part);
                        csharp.declaring_scope = None;
                    }
                });
            }
            "catch_clause" => self.in_block(node, |csharp| {
                for part in parts(node) {
                    if part.kind() == "catch_declaration" {
                        let ty = part.child_by_field_name("type").map_or(Builder::unknown(), |ty| csharp.ty(ty));
                        if let Some(name) = part.child_by_field_name("name") {
                            csharp.local(name, Typing::Written(ty));
                        }
                    } else {
                        csharp.node(part);
                    }
                }
            }),
            "local_function_statement" => self.function_declaration(node, &[]),
            "return_statement" => {
                if let Some(value) = first_part(node) {
                    self.wanting(self.result, value);
                }
            }
            "variable_declaration" => self.variables(node, None),
            "labeled_statement" => {
                for (at, part) in parts(node).enumerate() {
                    if at == 0 && part.kind() == "identifier" {
                        self.b.declare(part, DeclKind::Label, Flags::default());
                    } else {
                        self.node(part);
                    }
                }
            }
            "goto_statement" => {
                let is_case = has_word(node, "case");
                for part in parts(node) {
                    if part.kind() == "identifier" && !is_case {
                        self.b.add_use(part, Place::Label, Usage::Read);
                    } else {
                        self.node(part);
                    }
                }
            }
            _ => return false,
        }
        true
    }

    /// Declares a variable in the current scope.
    pub(super) fn local(&mut self, name: Node, typing: Typing) -> DeclId {
        let decl = self.b.declare(name, DeclKind::Variable, Flags::default());
        self.typing(decl, if typing == Typing::Written(Builder::unknown()) { Typing::Unknown } else { typing });
        decl
    }

    /// The same where a value is taken apart or held against a pattern. `_` says that nobody wants the part.
    pub(super) fn designated(&mut self, name: Node, typing: Typing) {
        if self.b.text(name) == "_" {
            self.describe(name);
        } else {
            self.local(name, typing);
        }
    }

    fn foreach(&mut self, node: Node) {
        let (mut ty, mut names) = (Builder::unknown(), Vec::new());
        // What it goes over does not see the variable.
        let declared_in = self.b.open(ScopeKind::Block, self.b.span(node));
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("type", _) => ty = self.ty(part),
                ("left", "identifier") => {
                    names = vec![Some(self.within(declared_in, |csharp| csharp.local(part, Typing::Written(ty))))];
                }
                ("left", "tuple_pattern") => names = self.designation(part, declared_in),
                ("right", _) => {
                    let of = self.node(part);
                    let each = self.b.term(Term::Element { of, part: Part::Each });
                    self.take_apart(&names, each);
                }
                _ => {
                    self.within(declared_in, |csharp| csharp.node(part));
                }
            }
        }
    }

    /// Says what variables hold that take a value apart, or the one that takes all of it, if nothing is written.
    pub(super) fn take_apart(&mut self, names: &[Option<DeclId>], of: TermId) {
        let count = names.len() as u32;
        for (index, decl) in names.iter().enumerate().filter_map(|(at, decl)| Some((at as u32, (*decl)?))) {
            if self.b.facts.decls[decl].typing == Typing::Unknown {
                let part = if count == 1 { of } else { self.b.term(Term::Element { of, part: Part::Nth(index) }) };
                self.typing(decl, Typing::Value(part));
            }
        }
    }

    /// Declares every name in `(x, (y, _))` and gives those directly in it. Nothing stands for a part without a name.
    pub(super) fn designation(&mut self, node: Node, declared_in: ScopeId) -> Vec<Option<DeclId>> {
        let mut found = Vec::new();
        for part in parts(node) {
            found.push(match part.kind() {
                "identifier" if self.b.text(part) != "_" => {
                    let container = self.b.container();
                    Some(self.b.declare_in(part, DeclKind::Variable, Flags::default(), declared_in, container))
                }
                "discard" => None,
                "identifier" => {
                    self.describe(part);
                    None
                }
                _ => {
                    self.designation(part, declared_in);
                    None
                }
            });
        }
        found
    }

    /// Reads the variables of one statement or, with the flags of a member, those of a type.
    pub(super) fn variables(&mut self, node: Node, member: Option<Flags>) {
        let declared_in = self.declaring_scope.take().unwrap_or(self.b.scope());
        let mut ty = Builder::unknown();
        for (field, part) in fields(node) {
            if field == "type" {
                ty = self.ty(part);
            } else if part.kind() == "variable_declarator" {
                self.variable(part, ty, declared_in, member);
            } else {
                self.node(part);
            }
        }
    }

    fn variable(&mut self, node: Node, ty: TermId, declared_in: ScopeId, member: Option<Flags>) {
        let mut names = Vec::new();
        for (field, part) in fields(node) {
            match (field, part.kind()) {
                ("name", "identifier") => {
                    let container = self.b.container();
                    let flags = member.unwrap_or_default();
                    let decl = self.b.declare_in(part, DeclKind::Variable, flags, declared_in, container);
                    if ty != Builder::unknown() {
                        self.typing(decl, Typing::Written(ty));
                    }
                    names.push(Some(decl));
                }
                (_, "tuple_pattern" | "parenthesized_variable_designation") => {
                    names = self.designation(part, declared_in)
                }
                (_, "bracketed_argument_list") => self.children(part),
                _ => {
                    // `var (size, name) = (1, "")` gives the parts no other name.
                    let ty = if names.len() > 1 { self.value_of("object") } else { ty };
                    let value = if member.is_some() { self.first_value(part, ty) } else { self.wanting(ty, part) };
                    self.take_apart(&names, value);
                }
            }
        }
    }
}
