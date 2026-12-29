//! Python imports. Each word of a dotted name is the name of a module, and `from module import name` can take a module too.

use super::*;

impl Python<'_, '_> {
    /// `a.b.c` or `a.b.c as name`
    pub(super) fn import(&mut self, node: Node) {
        let alias = node.child_by_field_name("alias");
        let Some(path) = alias.map_or(Some(node), |_| node.child_by_field_name("name")) else { return };
        let words: Vec<_> = parts(path).collect();
        let Some(last) = words.len().checked_sub(1) else { return };
        for (at, word) in words.iter().enumerate() {
            let from = self.path(&words[..=at], "");
            // Without another name, the first word stands for its own module and leads to the others.
            if alias.is_none() && at == 0 {
                let id = self.bind_import(&from, ImportKind::Namespace, *word, None);
                self.b.add_use(*word, Place::ImportAlias(id), Usage::Either);
                continue;
            }
            let id = match alias.filter(|_| at == last) {
                Some(alias) => self.bind_import(&from, ImportKind::Namespace, alias, None),
                None => self.load(&from, if at == last { ImportKind::Effect } else { ImportKind::Around }, *word),
            };
            self.b.add_use(*word, Place::Address(Some(id)), Usage::Read);
            if let Some(alias) = alias.filter(|_| at == last) {
                self.b.facts.imports[id].is_public = last == 0 && self.name_at(alias) == self.name_at(*word);
                self.b.add_use(alias, Place::ImportAlias(id), Usage::Either);
                self.beside_child(alias);
            }
        }
    }

    pub(super) fn import_from(&mut self, node: Node) {
        let module = node.child_by_field_name("module_name");
        let from = match module {
            Some(module) => self.module_of(module),
            None => {
                // The one module that has a form of its own.
                self.load("__future__", ImportKind::Effect, node);
                "__future__".into()
            }
        };
        for part in parts(node).filter(|part| Some(*part) != module) {
            if part.kind() == "wildcard_import" {
                let id = self.load(&from, ImportKind::Star, part);
                // Code can take the names of one module here and those of another one elsewhere.
                let is_certain = node.parent().is_none_or(|around| around.kind() == "module");
                self.b.facts.imports[id].standing = if is_certain { Standing::Sole } else { Standing::Shared };
                self.b.bring_along(id);
                continue;
            }
            let alias = part.child_by_field_name("alias");
            let Some(name) = alias.map_or(Some(part), |_| part.child_by_field_name("name")).and_then(first_part) else {
                continue;
            };
            let kind = ImportKind::Named(self.b.spelled(name).1);
            // `name as name` says that others may take it from here. That is no other name, so the two change together.
            let is_same = alias.is_some_and(|alias| self.b.text(alias) == self.b.text(name));
            let id = self.bind_import(&from, kind, alias.unwrap_or(name), if is_same { alias } else { Some(name) });
            self.b.facts.imports[id].is_public = is_same;
            self.b.add_use(name, Place::Import(id), Usage::Either);
            self.b.add_name(alias, if is_same { Place::Import(id) } else { Place::ImportAlias(id) }, Usage::Either);
            self.beside_child(alias.unwrap_or(name));
        }
    }

    /// Reads the module of a `from` clause, and says how other files know it: `package.module` or `..module`.
    fn module_of(&mut self, node: Node) -> Box<str> {
        let is_relative = node.kind() == "relative_import";
        let prefix = if is_relative { first_part(node) } else { None };
        let dots: String =
            prefix.map_or("", |prefix| self.b.text(prefix)).chars().filter(|each| *each == '.').collect();
        let name = if is_relative { parts(node).nth(1) } else { Some(node) };
        let words: Vec<_> = name.into_iter().flat_map(parts).collect();
        for at in 0..words.len() {
            let from = self.path(&words[..=at], &dots);
            let kind = if at + 1 == words.len() { ImportKind::Effect } else { ImportKind::Around };
            let id = self.load(&from, kind, words[at]);
            self.b.add_use(words[at], Place::Address(Some(id)), Usage::Read);
            if at == 0 && dots == "." {
                // In a package, `from .child import name` gives `child` a new value. Nobody here knows whether this is one.
                let name = self.b.spelled(words[at]).1;
                self.children.insert(name);
                if self.b.has_declared(path_of(ROOT_PATH, self.b.facts.name(name))) {
                    self.b.add_use(words[at], Place::Unplaced, Usage::Read);
                }
            }
        }
        if words.is_empty() {
            self.load(&dots, ImportKind::Effect, node);
        }
        self.path(&words, &dots).into()
    }

    fn path(&mut self, words: &[Node], dots: &str) -> String {
        let mut path = String::from(dots);
        for (at, word) in words.iter().enumerate() {
            let name = self.b.spelled(*word).1;
            path.extend((at > 0).then_some('.'));
            path.push_str(self.b.facts.text(name));
        }
        path
    }

    /// An import that gives no name a meaning by itself.
    fn load(&mut self, from: &str, kind: ImportKind, at: Node) -> ImportId {
        let imported_span = Some(self.b.span(at));
        let type_only = self.is_for_types;
        let import = Import::new(from.into(), kind, self.b.scope());
        self.b.import(Import { imported_span, type_only, ..import })
    }

    fn bind_import(&mut self, from: &str, kind: ImportKind, local: Node, imported: Option<Node>) -> ImportId {
        let (span, name) = self.b.spelled(local);
        let home = self.home(name);
        let scope = home.map_or(self.b.scope(), |home| home.scope);
        if KNOWN_MODULES.contains(&from) {
            let known = if let ImportKind::Named(name) = kind {
                let is_it = |each: &&str| **each == *self.b.facts.text(name);
                known_names().find(is_it).map(Some)
            } else {
                Some(None)
            };
            if let Some(known) = known {
                self.known.insert(name, known);
            }
        }
        self.b.import(Import {
            local: Some(name),
            local_span: Some(span),
            imported_span: imported.map(|name| self.b.span(name)),
            type_only: self.is_for_types,
            ..Import::new(from.into(), kind, scope)
        })
    }
}
