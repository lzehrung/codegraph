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
                for element in parts(node) {
                    let ty = element.child_by_field_name("type").map_or(Builder::unknown(), |ty| self.ty(ty));
                    if let Some(name) = element.child_by_field_name("name") {
                        self.part_of(inside, name, Typing::Written(ty));
                    }
                }
                self.b.term(Term::Inline(inside))
            }
            _ => self.node(node),
        }
    }

    /// Declares a part of something without a name: an element of a tuple, a property of an anonymous object.
    pub(super) fn part_of(&mut self, inside: TypePath, name: Node, typing: Typing) {
        let flags = Flags::MEMBER | Flags::UNLISTED;
        let decl = self.b.declare_in(name, DeclKind::Variable, flags, self.b.scope(), inside);
        self.typing(decl, typing);
    }

    pub(super) fn predefined(&mut self, node: Node) -> TermId {
        let literal = match self.b.text(node) {
            "string" => Literal::String,
            "bool" => Literal::Bool,
            "object" | "void" => Literal::Other,
            _ => Literal::Number,
        };
        self.b.term(Term::Literal(literal))
    }

    /// Where a name without a dot is looked for.
    pub(super) fn place(&mut self) -> Place {
        if self.is_whole {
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
                    self.b.name_term(alias, Place::Bare, Usage::Qualifier)
                }
            }
            Some(qualifier) => self.path(qualifier, Usage::Qualifier),
            None => Builder::unknown(),
        };
        self.type_name(name, Place::Member(of), usage)
    }

    /// Reads the name of a type with its type arguments. Types with other numbers of them are other types, so the number
    /// belongs to what the type is known by.
    pub(super) fn type_name(&mut self, node: Node, place: Place, usage: Usage) -> TermId {
        let Some((name, list)) = generic(node) else {
            let term = self.b.name_term(node, place, usage);
            // Values of this type can have any member.
            let is_any = usage == Usage::Type && place == Place::Bare && self.b.text(node) == "dynamic";
            return if is_any { Builder::unknown() } else { term };
        };
        let known = self.known_as(name, parts(list).count().max(self.b.text(list).split(',').count()));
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
