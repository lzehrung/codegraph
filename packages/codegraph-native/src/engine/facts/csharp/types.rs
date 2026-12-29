//! Written types, and the names in front of a dot that only a type or a namespace can have.

use super::*;

impl CSharp<'_, '_> {
    /// Reads a node where only a type can stand.
    pub(super) fn ty(&mut self, node: Node) -> TermId {
        self.is_type = true;
        let term = self.node(node);
        self.is_type = false;
        term
    }

    pub(super) fn written(&mut self, node: Node) -> TermId {
        match node.kind() {
            "identifier" | "generic_name" | "qualified_name" | "alias_qualified_name" => self.path(node, Usage::Type),
            "predefined_type" => self.predefined(node),
            // The type that the value has.
            "implicit_type" => Builder::unknown(),
            "array_type" => {
                let of = node.child_by_field_name("type").map_or(Builder::unknown(), |of| self.ty(of));
                self.field(node, "rank");
                self.b.term(Term::Sequence(of))
            }
            // What it points to stands behind `?.`, `.Value` or `->`.
            "nullable_type" | "pointer_type" => {
                let of = first_part(node).map_or(Builder::unknown(), |of| self.ty(of));
                self.b.term(Term::Pointer(of))
            }
            "ref_type" | "scoped_type" => first_part(node).map_or(Builder::unknown(), |of| self.ty(of)),
            "function_pointer_type" => {
                for part in parts(node).flat_map(|part| {
                    if part.kind() == "function_pointer_parameter" {
                        parts(part).collect()
                    } else {
                        vec![part]
                    }
                }) {
                    self.ty(part);
                }
                Builder::unknown()
            }
            "tuple_type" => {
                let inside = self.b.unnamed_path();
                let (mut each, mut has_names) = (Vec::new(), false);
                for element in parts(node) {
                    let ty = element.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
                    each.push(ty);
                    if let Some(name) = element.child_by_field_name("name") {
                        let decls = self.item_of(inside, name, each.len());
                        decls.into_iter().for_each(|decl| self.typing(decl, Typing::Written(ty)));
                        has_names = true;
                    }
                }
                self.tuple_of(has_names.then_some(inside), &each)
            }
            _ => self.node(node),
        }
    }

    /// Declares a property of something without a name.
    pub(super) fn part_of(&mut self, inside: TypePath, name: Node, typing: Typing) -> DeclId {
        let flags = Flags::MEMBER | Flags::UNLISTED;
        let decl = self.b.declare_in(name, DeclKind::Variable, flags, self.b.scope(), inside);
        self.typing(decl, typing);
        decl
    }

    /// Declares the element of a tuple at a place, which code can also call `Item1`.
    pub(super) fn item_of(&mut self, inside: TypePath, name: Node, place: usize) -> [DeclId; 2] {
        let decl = self.part_of(inside, name, Typing::Unknown);
        let word = self.b.name(&format!("Item{place}"));
        let (flags, scope) = (Flags::MEMBER | Flags::UNLISTED, self.b.scope());
        self.b.facts.also.push((decl, word));
        [decl, self.b.declare_at(name, word, DeclKind::Variable, flags, scope, inside)]
    }

    /// A list with a type at each place, some of which can have a name.
    pub(super) fn tuple_of(&mut self, inside: Option<TypePath>, each: &[TermId]) -> TermId {
        let base = match inside {
            Some(inside) => Term::Inline(inside),
            None => Term::Sequence(Builder::unknown()),
        };
        let (base, args) = (self.b.term(base), self.b.list(each));
        self.b.term(Term::Applied { base, args })
    }

    pub(super) fn predefined(&mut self, node: Node) -> TermId {
        match self.b.text(node) {
            "void" => self.b.term(Term::Literal(Literal::Nothing)),
            word => {
                let word = word.to_string();
                self.built_in(&word)
            }
        }
    }

    /// Where a name without a dot is looked for.
    pub(super) fn place(&mut self) -> Place {
        if self.is_from_top {
            Place::Member(self.b.term(Term::Space(TOP)))
        } else {
            Place::Bare
        }
    }

    /// Reads a path that ends at a type, or at a namespace if the usage allows one.
    pub(super) fn path(&mut self, node: Node, usage: Usage) -> TermId {
        let (Some(name), before) = (
            node.child_by_field_name("name"),
            node.child_by_field_name("qualifier").or(node.child_by_field_name("alias")),
        ) else {
            let place = self.place();
            return self.type_name(node, place, usage);
        };
        let of = match before {
            Some(alias) if node.kind() == "alias_qualified_name" => {
                if self.b.text(alias) == "global" {
                    self.describe(alias);
                    self.b.term(Term::Space(TOP))
                } else {
                    let scope = self.alias_scope(alias).unwrap_or(self.b.scope());
                    self.within(scope, |csharp| csharp.b.name_term(alias, Place::Bare, Usage::Qualifier))
                }
            }
            Some(qualifier) => self.path(qualifier, Usage::Qualifier),
            None => Builder::unknown(),
        };
        self.type_name(name, Place::Member(of), usage)
    }

    /// Where the alias of this name stands. `Kit::Box` means it although a nearer namespace or type has the name too.
    pub(super) fn alias_scope(&mut self, alias: Node) -> Option<ScopeId> {
        let (name, span) = (self.b.spelled(alias).1, self.b.span(alias));
        let facts = &self.b.facts;
        let is_one = |decl: &&Decl| decl.name == name && facts.scopes[decl.scope].span.contains(span);
        self.aliases.iter().rev().map(|alias| &facts.decls[*alias]).find(is_one).map(|decl| decl.scope)
    }

    /// Reads the name of a type with its type arguments. Types with other numbers of them are other types, so the number
    /// belongs to what the type is known by.
    pub(super) fn type_name(&mut self, node: Node, place: Place, usage: Usage) -> TermId {
        let Some((name, list)) = generic(node) else {
            let term = self.b.name_term(node, place, usage);
            // A written dynamic is unknown, but unlike var it cannot take the initializer's type.
            let is_dynamic = usage == Usage::Type && place == Place::Bare && self.b.text(node) == "dynamic";
            return if is_dynamic { self.b.term(Term::Unknown) } else { term };
        };
        // `typeof(Map<,>)` has nothing but the commas, and those inside of another list are none of this one.
        let commas = (0..list.child_count() as u32).filter_map(|at| list.child(at)).filter(|each| each.kind() == ",");
        let known = self.known_as(name, commas.count() + 1);
        let id = self.b.add_use_as(name, known, place, usage);
        let base = self.b.term(Term::Name(id));
        if first_part(list).is_none() {
            // `typeof(Box<>)`
            return base;
        }
        self.applied(Some(list), base)
    }

    /// The name of a type with this many type parameters.
    pub(super) fn known_as(&mut self, name: Node, count: usize) -> NameId {
        let (_, plain) = self.b.spelled(name);
        if count == 0 {
            return plain;
        }
        let text = self.b.facts.text(plain).to_string();
        self.b.name_as(&format!("{text}`{count}"), &text)
    }
}

/// The name and the type arguments in `Box<int>`.
pub(super) fn generic(node: Node) -> Option<(Node, Node)> {
    let mut each = parts(node).filter(|_| node.kind() == "generic_name");
    Some((each.next()?, each.next()?))
}
