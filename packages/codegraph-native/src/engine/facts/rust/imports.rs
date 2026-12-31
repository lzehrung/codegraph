//! Each path prefix has its own target. Only a leaf binds a name, even in a nested use tree.

use super::*;

impl Rust<'_, '_> {
    /// An import that other builds may lack.
    fn clause(&mut self, from: &str, kind: ImportKind, condition: Properties) -> Import {
        let standing = if condition.has(Flags::VARIANT) { Standing::Shared } else { Standing::Sole };
        Import { standing, ..Import::new(from.into(), kind, self.b.scope()) }
    }

    pub(super) fn module(&mut self, node: Node, word: Node, condition: Properties) {
        self.b.arrive(node);
        let (span, name) = self.b.spelled(word);
        let mut from = format!("{}{}", self.namespace, self.b.facts.text(name));
        let before = std::iter::successors(node.prev_named_sibling(), Node::prev_named_sibling);
        let attributes = before.take_while(|part| part.is_extra() || part.kind() == "attribute_item");
        for attr in attributes.filter_map(first_part).filter(|part| part.kind() == "attribute") {
            match first_part(attr).map_or("", |word| self.b.text(word)) {
                "macro_use" => {
                    self.b.import(Import::new(from.as_str().into(), ImportKind::Effect, self.b.scope()));
                }
                "path" => {
                    let Some(value) = field(attr, "value") else { return };
                    let Some(literal) = self.b.text(value).strip_prefix('"').and_then(|s| s.strip_suffix('"')) else { return };
                    if !literal.ends_with(".rs") || literal.contains(['\\', ':']) {
                        return;
                    }
                    from = format!("{}{literal}", self.namespace);
                }
                _ => {}
            }
        }
        let import = self.clause(&from, ImportKind::Whole, condition);
        let id = self.b.import(Import { local: Some(name), local_span: Some(span), imported_span: Some(span), ..import });
        self.b.add_use(word, Place::Import(id), Usage::Type);
        // The import leads to the file. The same token also declares the name
        // that an outline and a rename handle need. It is not a second binding.
        let scope = self.b.open(ScopeKind::Type, span);
        let flags = Flags::REPLACED | Flags::OPEN_USES;
        self.b.declare_in(word, DeclKind::Namespace, flags, scope, self.b.container());
        if !self.namespace.is_empty() {
            self.forward(name, id);
        }
        if child(node, "visibility_modifier").is_some() {
            let from = self.b.facts.imports[id].from.clone();
            self.export(Some(name), ExportTarget::Namespace { from }, false);
        }
    }

    /// Lets paths through the inline module around find what an import brings there: `mod kit { pub mod part; }`
    fn forward(&mut self, name: NameId, import: ImportId) {
        let path = path_of(self.b.container(), self.b.facts.name(name));
        let loaded = self.b.term(Term::Loaded(import));
        self.b.base(path, BaseKind::Forwards, loaded, None);
    }

    fn export(&mut self, name: Option<NameId>, target: ExportTarget, is_kept: bool) {
        if self.b.scope() == Builder::module_scope() {
            self.b.facts.exports.push(Export { name, target, type_only: false, is_kept });
        }
    }

    pub(super) fn imports(&mut self, node: Node) {
        self.b.arrive(node);
        let visibility = child(node, "visibility_modifier");
        let public = visibility.is_some();
        if let Some(visibility) = visibility {
            self.children(visibility);
        }
        let condition = std::mem::take(&mut self.condition);
        if let Some(arg) = field(node, "argument").or_else(|| name(node)) {
            if node.kind() == "extern_crate_declaration" {
                let before = std::iter::successors(node.prev_named_sibling(), Node::prev_named_sibling);
                let attrs = before.take_while(|part| part.is_extra() || part.kind() == "attribute_item");
                if attrs.filter_map(first_part).any(|attr| self.b.text(attr) == "macro_use") {
                    let from = format!("::{}", self.b.text(arg));
                    let effect = self.clause(&from, ImportKind::Effect, condition);
                    self.b.import(effect);
                }
            }
            self.tree(arg, "", field(node, "alias"), public, condition, 0);
            if node.kind() == "extern_crate_declaration" && field(node, "alias").is_some() {
                // The alias declares the new crate name, not the name of the dependency.
                self.b.facts.uses.as_mut_slice().last_mut().unwrap().place = Place::Unplaced;
            }
        }
    }

    fn tree(&mut self, node: Node, prefix: &str, alias: Option<Node>, public: bool, condition: Properties, depth: u32) {
        if depth > 64 {
            return;
        }
        if node.kind() == "use_list" {
            for part in parts(node) {
                self.tree(part, prefix, None, public, condition, depth + 1);
            }
            return;
        }
        if node.kind() == "use_as_clause" {
            if let Some(path) = field(node, "path") {
                self.tree(path, prefix, field(node, "alias"), public, condition, depth + 1);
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
        for word in words.into_iter().rev() {
            self.extend(&mut path, word);
            let prefix = Import::new(path.as_str().into(), ImportKind::Around, scope);
            let id = self.b.import(Import { imported_span: Some(self.b.span(word)), ..prefix });
            self.b.add_use(word, Place::Import(id), Usage::Type);
        }
        if let Some(list) = field(node, "list") {
            self.tree(list, &path, None, public, condition, depth + 1);
        } else if wildcard {
            if public {
                self.export(None, ExportTarget::Star { from: path.as_str().into() }, false);
            }
            let import = self.clause(&path, ImportKind::Star, condition);
            let id = self.b.import(import);
            match self.b.facts.scopes[scope].kind {
                ScopeKind::Block => {
                    self.b.facts.scopes[scope].opening.get_or_insert(Opening::Globs(id));
                }
                ScopeKind::Namespace if public => {
                    let loaded = self.b.term(Term::Loaded(id));
                    self.b.base(self.b.container(), BaseKind::Forwards, loaded, None);
                }
                _ => {}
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
            let import = self.clause(&path, kind, condition);
            let names = (Some(local), Some(local_span), Some(span));
            let id = self.b.import(Import { local: names.0, local_span: names.1, imported_span: names.2, ..import });
            self.b.add_use(word, Place::Import(id), Usage::Either);
            self.b.add_name(alias, Place::ImportAlias(id), Usage::Either);
            if public {
                if self.b.facts.scopes[scope].kind == ScopeKind::Namespace {
                    return self.forward(local, id);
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
