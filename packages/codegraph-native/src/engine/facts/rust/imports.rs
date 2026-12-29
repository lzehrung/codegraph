//! Each path prefix has its own target. Only a leaf binds a name, even in a nested use tree.

use super::*;

impl Rust<'_, '_> {
    pub(super) fn module(&mut self, node: Node, word: Node) {
        let (span, name) = self.b.spelled(word);
        let mut from = format!("{}{}", self.namespace, self.b.facts.text(name));
        let attribute = node.prev_named_sibling().filter(|part| part.kind() == "attribute_item");
        if let Some(attr) = attribute.and_then(first_part).and_then(first_part) {
            match self.b.text(attr) {
                "macro_use" => {
                    self.b.import(Import::new(from.as_str().into(), ImportKind::Effect, self.b.scope()));
                }
                "path" => {
                    let Some(value) = attr.parent().and_then(|a| field(a, "value")) else { return };
                    let Some(literal) = self.b.text(value).strip_prefix('"').and_then(|s| s.strip_suffix('"')) else { return };
                    if !self.namespace.is_empty() || !literal.ends_with(".rs") || literal.contains(['\\', ':']) {
                        return;
                    }
                    from = literal.to_owned();
                }
                _ => {}
            }
        }
        let id = self.b.import(Import {
            local: Some(name),
            local_span: Some(span),
            imported_span: Some(span),
            ..Import::new(from.into(), ImportKind::Whole, self.b.scope())
        });
        self.b.add_use(word, Place::Import(id), Usage::Type);
        // The import leads to the file. The same token also declares the name
        // that an outline and a rename handle need. It is not a second binding.
        let scope = self.b.open(ScopeKind::Type, span);
        let flags = Flags::REPLACED | Flags::OPEN_USES;
        self.b.declare_in(word, DeclKind::Namespace, flags, scope, self.b.container());
        if child(node, "visibility_modifier").is_some() {
            let from = self.b.facts.imports[id].from.clone();
            self.export(Some(name), ExportTarget::Namespace { from }, false);
        }
    }

    fn export(&mut self, name: Option<NameId>, target: ExportTarget, is_kept: bool) {
        if self.b.scope() == Builder::module_scope() {
            self.b.facts.exports.push(Export { name, target, type_only: false, is_kept });
        }
    }

    pub(super) fn imports(&mut self, node: Node) {
        let public = child(node, "visibility_modifier").is_some();
        if let Some(arg) = field(node, "argument").or_else(|| name(node)) {
            self.tree(arg, "", field(node, "alias"), public, 0);
            if node.kind() == "extern_crate_declaration" && field(node, "alias").is_some() {
                // The alias declares the new crate name, not the name of the dependency.
                self.b.facts.uses.as_mut_slice().last_mut().unwrap().place = Place::Unplaced;
            }
        }
    }

    fn tree(&mut self, node: Node, prefix: &str, alias: Option<Node>, public: bool, depth: u32) {
        if depth > 64 {
            return;
        }
        if node.kind() == "use_list" {
            for part in parts(node) {
                self.tree(part, prefix, None, public, depth + 1);
            }
            return;
        }
        if node.kind() == "use_as_clause" {
            if let Some(path) = field(node, "path") {
                self.tree(path, prefix, field(node, "alias"), public, depth + 1);
            }
            return;
        }
        let scope = self.b.scope();
        let wildcard = node.kind() == "use_wildcard";
        let mut path = prefix.to_owned();
        let mut head = if wildcard { first_part(node) } else { field(node, "path") };
        let mut words = Vec::new();
        while let Some(part) = head {
            words.push(name(part).unwrap_or(part));
            head = field(part, "path");
        }
        let mut head = None;
        for word in words.into_iter().rev() {
            self.extend(&mut path, word);
            let id = self.b.import(Import::new(path.as_str().into(), ImportKind::Around, scope));
            head = Some(self.b.add_use(word, Place::Import(id), Usage::Type));
        }
        if let Some(list) = field(node, "list") {
            self.tree(list, &path, None, public, depth + 1);
        } else if wildcard {
            if public {
                self.export(None, ExportTarget::Star { from: path.as_str().into() }, false);
            }
            if self.b.facts.scopes[scope].kind == ScopeKind::Block {
                // A block's glob outranks an outer item, not an explicit binding in this block.
                let current = self.b.facts.scopes[scope].opening;
                let opening = match (current, head) {
                    (None, Some(id)) => Opening::MembersOf(self.b.term(Term::Name(id))),
                    _ => Opening::Unsaid,
                };
                self.b.facts.scopes[scope].opening = Some(opening);
            } else {
                self.b.import(Import::new(path.into(), ImportKind::Star, scope));
            }
        } else {
            let word = name(node).unwrap_or(node);
            let (span, imported) = self.b.spelled(word);
            let same = word.kind() == "self" && !path.is_empty();
            let (local_span, mut local) = self.b.spelled(alias.unwrap_or(word));
            if same && alias.is_none() {
                local = self.b.name(path.rsplit("::").next().unwrap());
            }
            // A bare `use Name as Alias` also gives the reference index a second spelling.
            let kind = if path.is_empty() && alias.is_some() {
                ImportKind::Named(imported)
            } else if path.is_empty() {
                path.push_str(self.b.facts.text(imported));
                ImportKind::Namespace
            } else if same {
                ImportKind::Namespace
            } else {
                ImportKind::Named(imported)
            };
            // A type-only import does not shadow a value from an outer scope. Without
            // the imported namespace, a list for that value cannot be called complete.
            let text = self.b.facts.text(local);
            if let Some(outer) = self.b.declaring_scope(text).filter(|outer| *outer != scope) {
                let key = (outer, Name::new(text));
                for id in self.b.bindings[&key].decls() {
                    self.b.facts.decls[id].flags |= Flags::OPEN_USES;
                }
            }
            let id = self.b.import(Import {
                local: Some(local),
                local_span: Some(local_span),
                imported_span: Some(span),
                ..Import::new(path.into(), kind, scope)
            });
            self.b.add_use(word, Place::Import(id), Usage::Either);
            self.b.add_name(alias, Place::ImportAlias(id), Usage::Either);
            if public {
                if self.b.facts.scopes[scope].kind == ScopeKind::Namespace {
                    let path = path_of(self.b.container(), self.b.facts.name(local));
                    let loaded = self.b.term(Term::Loaded(id));
                    self.b.base(path, BaseKind::Forwards, loaded, None);
                    return;
                }
                let import = &self.b.facts.imports[id];
                let target = match kind {
                    ImportKind::Named(imported) => ExportTarget::From { from: import.from.clone(), imported },
                    _ => ExportTarget::Namespace { from: import.from.clone() },
                };
                self.export(Some(local), target, alias.is_some());
            }
        }
    }

    fn extend(&mut self, path: &mut String, word: Node) {
        let id = self.b.spelled(word).1;
        let text = self.b.facts.text(id);
        if text == "super" && path.starts_with("self::") {
            path.truncate(path.rfind("::").unwrap());
            return;
        }
        if path.is_empty() && !self.namespace.is_empty() && matches!(text, "self" | "super") {
            path.push_str("self::");
            path.push_str(self.namespace.trim_end_matches("::"));
            if text == "super" {
                path.truncate(path.rfind("::").unwrap());
            }
        } else {
            if !path.is_empty() {
                path.push_str("::");
            }
            path.push_str(text);
        }
    }
}
