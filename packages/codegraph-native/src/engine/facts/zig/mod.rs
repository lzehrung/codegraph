//! Zig names. The declarations of a container are visible throughout it, not its fields.
//! In code each new variable starts after its initializer. A payload lives in just one arm.

use tree_sitter::Node;

use super::lowering::Lowering;
use super::*;
use crate::engine::name::HashedSet;

pub(crate) fn lower(root: Node, b: &mut Builder) {
    Zig { b, labels: Vec::new() }.node(root);
    // A second binding of the same name is an error, even if the first stands later in a container.
    let facts = &b.facts;
    let mut conflicts = HashedSet::default();
    for (&(scope, name), chain) in &b.bindings {
        let first = &facts.decls[chain.decls().next().unwrap()];
        let shadowed = facts.scopes_from(scope).skip(1).any(|(outer, _)| {
            let Some(chain) = b.bindings.get(&(outer, name)) else {
                return false;
            };
            chain.decls().any(|id| facts.decls[id].visible_from <= first.span.start)
        });
        if shadowed || chain.decls().nth(1).is_some() {
            conflicts.insert((scope, name));
        }
    }
    if !conflicts.is_empty() {
        for id in b.facts.uses.ids() {
            let each = &b.facts.uses[id];
            if each.place != Place::Bare || each.lexical != Lexical::Free {
                continue;
            }
            let name = b.facts.name(each.name);
            let blocked = b.facts.scopes_from(each.scope).any(|(scope, _)| {
                conflicts.contains(&(scope, name))
                    && b.bindings[&(scope, name)]
                        .decls()
                        .any(|decl| b.facts.decls[decl].visible_from <= each.span.start)
            });
            if blocked {
                let each = &mut b.facts.uses[id];
                each.place = Place::Unplaced;
                each.usage = Usage::Perhaps;
            }
        }
    }
}

struct Zig<'a, 's> {
    b: &'a mut Builder<'s>,
    labels: Vec<DeclId>,
}

fn container(node: Node) -> bool {
    matches!(node.kind(), "struct_declaration" | "enum_declaration" | "union_declaration" | "opaque_declaration")
}

impl<'s> Lowering<'s> for Zig<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "identifier" => return self.word(node, Usage::Read),
            "builtin_identifier" => {
                self.b.add_use(node, Place::Excluded(Exclusion::Description), Usage::Read);
            }
            "builtin_function" => return self.builtin(node),
            "using_namespace_declaration" => {
                // Even a private opening can supply names whose owner we cannot prove.
                let scope = self.b.scope();
                self.b.facts.scopes[scope].opening = Some(Opening::Unsaid);
                self.children(node);
            }
            "variable_declaration" => self.variables(node),
            "function_declaration" | "test_declaration" | "function_signature" => self.function(node),
            "parameter" | "container_field" => self.typed(node),
            _ if container(node) => return self.container(node, None),
            "field_expression" => {
                let of = self.field(node, "object").unwrap_or_else(Builder::unknown);
                if let Some(member) = node.child_by_field_name("member") {
                    return self.b.name_term(member, Place::Member(of), Usage::Read);
                }
            }
            "block" => {
                self.b.enter(ScopeKind::Block, self.b.span(node));
                self.children(node);
                self.b.leave();
            }
            "labeled_statement" | "labeled_type_expression" => self.labeled(node),
            "break_label" => self.jump(node),
            "if_statement" | "if_expression" | "else_clause" | "catch_expression" | "errdefer_statement"
            | "for_statement" | "for_expression" | "while_statement" | "while_expression" | "switch_case" => {
                self.arms(node)
            }
            "error_type" | "error_set_declaration" | "string" | "multiline_string" | "builtin_type" => {}
            _ => self.children(node),
        }
        Builder::unknown()
    }
}

impl Zig<'_, '_> {
    fn word(&mut self, word: Node, usage: Usage) -> TermId {
        let place = if self.b.text(word) == "_" { Place::Excluded(Exclusion::Blank) } else { Place::Bare };
        self.b.name_term(word, place, usage)
    }

    fn builtin(&mut self, node: Node) -> TermId {
        let mut args = parts(node);
        let Some(word) = args.next() else { return Builder::unknown() };
        self.node(word);
        let Some(args) = args.next() else { return Builder::unknown() };
        let address = || {
            if self.b.text(word) != "@import" || args.named_child_count() != 1 {
                return None;
            }
            let string = first_part(args).filter(|arg| arg.kind() == "string" && arg.named_child_count() == 1)?;
            first_part(string).filter(|s| s.kind() == "string_content")
        };
        if let Some(path) = address() {
            let import = Import::new(self.b.text(path).into(), ImportKind::Effect, self.b.scope());
            let id = self.b.import(import);
            self.b.add_use(path, Place::Address(Some(id)), Usage::Read);
            return self.b.term(Term::Loaded(id));
        }
        self.node(args);
        Builder::unknown()
    }

    fn item(&mut self, node: Node, word: Node, kind: DeclKind) -> DeclId {
        let public = node.child(0).is_some_and(|c| c.kind() == "pub");
        let mut flags = if public { Flags::EXPORTED } else { Flags::default() };
        let member = self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Type;
        if member {
            flags |= Flags::MEMBER | Flags::STATIC;
        }
        let id = self.b.declare(word, kind, flags);
        if member {
            self.b.bind(id);
        } else if public && self.b.scope() == Builder::module_scope() {
            let name = Some(self.b.facts.decls[id].name);
            self.b.facts.exports.push(Export { name, target: ExportTarget::Own(id), type_only: false, is_kept: false });
        }
        id
    }

    fn container(&mut self, node: Node, owner: Option<DeclId>) -> TermId {
        let path = self.b.path_or_unnamed(owner);
        let scope = self.b.enter(ScopeKind::Type, self.b.span(node));
        self.b.facts.scopes[scope].decl = owner;
        self.b.enter_container(path);
        self.children(node);
        self.b.leave_container();
        self.b.leave();
        self.b.term(Term::Inline(path))
    }

    // In `x, var y = pair` only y is new. A comma in a nested expression is not a separator.
    fn variables(&mut self, node: Node) {
        let mut owner = None;
        let mut declares = false;
        let mut left = true;
        let mut mixed = false;
        for part in node.children(&mut node.walk()).filter(|c| !c.is_extra()) {
            match part.kind() {
                "const" | "var" => declares = true,
                "," => mixed = true,
                "=" => left = false,
                "identifier" if declares && self.b.text(part) != "_" => {
                    let is_container = part.next_named_sibling().is_some_and(container);
                    let kind = if is_container { DeclKind::Class } else { DeclKind::Variable };
                    let id = self.item(node, part, kind);
                    if self.b.facts.scopes[self.b.scope()].kind == ScopeKind::Block {
                        self.b.facts.decls[id].visible_from = self.b.span(node).end;
                    }
                    owner = Some(id);
                    declares = false;
                }
                "identifier" if left && Some(part) != node.child_by_field_name("type") => {
                    self.word(part, Usage::Write);
                    declares = false;
                }
                _ if !left && !mixed && container(part) => {
                    self.container(part, owner);
                }
                _ if part.is_named() => {
                    let value = self.node(part);
                    if let Some(id) = owner.filter(|_| !left && !mixed) {
                        self.b.facts.decls[id].typing = Typing::Value(value);
                    }
                }
                _ => {}
            }
        }
    }

    fn function(&mut self, node: Node) {
        let word = node
            .child_by_field_name("name")
            .filter(|c| node.kind() == "function_declaration" && c.kind() == "identifier");
        let id = word.map(|word| self.item(node, word, DeclKind::Function));
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].opening = None;
        self.b.facts.scopes[scope].decl = id;
        for part in parts(node).filter(|part| Some(*part) != word) {
            self.node(part);
        }
        self.b.leave();
    }

    fn typed(&mut self, node: Node) {
        // In a tuple struct the grammar calls the whole type a name, even `[]const u8`.
        let tuple = node.child_by_field_name("type").is_none()
            && node.parent().is_some_and(|owner| owner.kind() == "struct_declaration");
        let name = node.child_by_field_name("name").filter(|part| !tuple && part.kind() == "identifier");
        if let Some(word) = name {
            if self.b.text(word) == "_" {
                self.word(word, Usage::Write);
            } else {
                let field = node.kind() == "container_field";
                let flags = if field { Flags::MEMBER } else { Flags::PARAMETER };
                let id = self.b.declare(word, DeclKind::Variable, flags);
                if !field {
                    self.b.facts.decls[id].visible_from = self.b.span(node).end;
                }
            }
        }
        for part in parts(node).filter(|part| Some(*part) != name) {
            self.node(part);
        }
    }

    fn arms(&mut self, node: Node) {
        let mut inside = false;
        for part in node.children(&mut node.walk()).filter(|c| !c.is_extra()) {
            if inside && matches!(part.kind(), "else" | "else_clause") {
                self.b.leave();
                inside = false;
            }
            if part.kind() == "payload" {
                self.b.enter(ScopeKind::Block, self.b.span(node));
                inside = true;
                for word in parts(part).filter(|p| p.kind() == "identifier") {
                    if self.b.text(word) == "_" {
                        self.word(word, Usage::Write);
                    } else {
                        self.b.declare(word, DeclKind::Variable, Flags::default());
                    }
                }
            } else if part.is_named() {
                self.node(part);
            }
        }
        if inside {
            self.b.leave();
        }
    }

    fn labeled(&mut self, node: Node) {
        let depth = self.labels.len();
        for part in parts(node) {
            if part.kind() == "block_label" {
                if let Some(word) = first_part(part) {
                    // Unlike a function-wide jump label, this is a navigable local. Only a jump
                    // can reach its scope, so the ordinary value in `break :x x` stays visible.
                    let scope = self.b.open(ScopeKind::Block, self.b.span(node));
                    let label = self.b.declare_in(word, DeclKind::Variable, Flags::UNLISTED, scope, self.b.container());
                    self.labels.push(label);
                }
            } else {
                self.node(part);
            }
        }
        self.labels.truncate(depth);
    }

    fn jump(&mut self, node: Node) {
        let Some(word) = first_part(node) else { return };
        let id = self.b.add_use(word, Place::Bare, Usage::Read);
        let name = self.b.facts.uses[id].name;
        let found = self.labels.iter().rev().find(|&&label| self.b.facts.decls[label].name == name);
        let each = &mut self.b.facts.uses[id];
        if let Some(&label) = found {
            each.lexical = Lexical::Local(label);
        } else {
            each.place = Place::Unplaced;
            each.usage = Usage::Perhaps;
        }
    }
}
