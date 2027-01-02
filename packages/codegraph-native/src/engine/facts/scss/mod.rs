//! Sass variable slots, callable parameters and selectors, in the order of the source.

use super::flags::scss as marks;
use super::lowering::Lowering;
use super::*;
use tree_sitter::Node;

pub(crate) const VALUES: &[&str] = &[
    "number", "unit", "plain_value", "property_name", "tag_selector", "string_content", "operator", "boolean", "null",
    "flag", "raw_text", "at_keyword", "attribute_name", "pseudo_name", "type_name", "keyframe_selector", "color_value",
    "hex_color", "hash_value", "dotted_value", "keyword_query", "tag_name", "comment_content", "escape_sequence", "from",
    "keyframes_name",
];

// An unread lookup still keeps the corresponding kind of member open.
pub(crate) const LOOKUPS: &[(&str, bool, &[&str])] = &[
    ("()", false, &["get-function", "get_function", "function-exists", "function_exists", "call"]),
    ("()", true, &["module-functions", "module_functions"]),
    ("@", false, &["get-mixin", "get_mixin", "mixin-exists", "mixin_exists"]),
    ("@", true, &["module-mixins", "module_mixins"]),
    ("$", false, &["variable-exists", "variable_exists", "global-variable-exists", "global-variable_exists", "global_variable-exists", "global_variable_exists"]),
    ("$", true, &["module-variables", "module_variables"]),
];

pub(crate) fn module_sheet(path: &str) -> bool {
    matches!(path.rsplit_once('.'), Some((stem, "css" | "scss" | "less")) if stem.ends_with(".module"))
}

// A bundler can make card-title visible as cardTitle. Keep such keys apart from literal exports.
pub(crate) fn camel_key(name: Name) -> Name {
    Name(crate::engine::name::hash_of(("camel", name)))
}

fn camel(text: &str) -> Option<String> {
    let (head, tail) = text.split_once('-')?;
    let mut result = String::with_capacity(text.len());
    result.push_str(head);
    for part in tail.split('-') {
        let mut chars = part.chars();
        let letter = chars.next().filter(|c| c.is_ascii_lowercase())?;
        result.push(letter.to_ascii_uppercase());
        result.push_str(chars.as_str());
    }
    Some(result)
}

pub(crate) fn lower(root: Node, b: &mut Builder) {
    b.facts.is_module = true;
    let module = module_sheet(b.path);
    Sheet { b, flow: None, extends: false, module, global: false }.node(root);
    // A later assignment cannot supply the initial value of an earlier legacy import.
    let last = b.facts.imports.as_slice().iter().rev().find(|i| i.kind == ImportKind::Whole).map(|i| i.place);
    if let Some(last) = last {
        for decl in b.facts.decls.as_mut_slice().iter_mut().rev().take_while(|d| d.span.start > last) {
            if decl.scope == Builder::module_scope() { decl.flags |= marks::AFTER_IMPORTS; }
        }
    }
}

pub(crate) fn pattern(node: Node) -> bool {
    matches!(node.kind(), "class_selector" | "id_selector" | "placeholder_selector")
        && parts(node).any(|part| part.kind() == "interpolation")
}

/// The Sass grammar includes the punctuation, whereas the CSS grammar names a child of the selector.
pub(crate) fn selector_name(node: Node, _: &str) -> Option<std::ops::Range<usize>> {
    if node.kind() == "string_content" { return Some(node.byte_range()); }
    let named = matches!(node.kind(), "class_selector" | "id_selector" | "placeholder_selector")
        || node.kind() == "parent_selector" && node.byte_range().len() > 1;
    (named && (node.named_child_count() == 0 || pattern(node)) && !node.has_error())
        .then(|| node.start_byte() + 1..node.end_byte())
}

struct Sheet<'b, 's> {
    b: &'b mut Builder<'s>,
    flow: Option<ScopeId>,
    extends: bool,
    module: bool,
    global: bool,
}

impl<'s> Lowering<'s> for Sheet<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        let sass = self.b.facts.language == Language::Scss;
        match node.kind() {
            "rule_set" if self.module => {
                let saved = self.global;
                self.children(node);
                self.global = saved;
            }
            "selectors" if self.module => self.selectors(node),
            "pseudo_selector" | "pseudo_class_selector" if self.module => self.pseudo(node),
            "declaration" | "property_declaration" if self.module => self.composition(node),
            "class_selector" | "id_selector" if self.global && !sass => self.children(node),
            "class_selector" | "id_selector" | "placeholder_selector" => self.selector(node, sass),
            "import_statement" | "use_statement" | "forward_statement" => self.directive(node),
            "query_statement" if node.child(0).is_some_and(|n| self.b.text(n) == "@import") => self.directive(node),
            _ if !sass => self.children(node),
            // The rest of a class name: `&__title` inside `.card` is `.card__title`, which nobody writes as a whole here.
            "parent_selector" if !self.extends && selector_name(node, "").is_some() => {
                let text = self.b.text(node);
                let name = self.b.name_as(text, &text[1..]);
                self.declare(node, name, DeclKind::Class, Builder::module_scope(), Flags::INTERNAL);
            }
            // CSS and the syntax of Sass have these two. No function of the project can take their names.
            "url" | "conditional" => {
                for part in parts(node) {
                    if part.kind() != "function_name" { self.node(part); }
                    else { self.b.add_use(part, Place::Excluded(Exclusion::Description), Usage::Read); }
                }
            }
            "extend_statement" => {
                self.extends = true;
                self.children(node);
                self.extends = false;
            }
            "declaration_block" => self.block(node),
            "for_statement" | "each_statement" => self.repeated(node),
            "mixin_definition" | "function_definition" => self.callable(node),
            "variable_declaration" if node.child_by_field_name("module").is_none() => self.assign(node),
            "variable_name" => {
                let name = self.member(node, false);
                self.b.add_use_as(node, name, Place::Bare, Usage::Read);
            }
            // With whitespace before '(' this is a group, not selector(). Dart Sass
            // rejects it. Only interpolation still has an unambiguous expression role.
            "query_group" | "list" if node.prev_named_sibling().is_some_and(|n| self.b.text(n).eq_ignore_ascii_case("selector"))
                && node.parent().and_then(|p| p.child(0)).is_some_and(|n| self.b.text(n).eq_ignore_ascii_case("@supports")) => {
                self.selector_group(node);
            }
            // A selector() condition names CSS syntax. The same token in an expression can be a Sass call.
            "selector_query" => {
                let mut parent = node.parent();
                while let Some(group) = parent.filter(|p| p.kind() == "query_group") { parent = group.parent(); }
                let condition = parent.filter(|p| p.kind() == "query_statement").and_then(|p| p.child(0))
                    .is_some_and(|word| self.b.text(word).eq_ignore_ascii_case("@supports"));
                for part in parts(node) {
                    if part.kind() != "function_name" { self.node(part); }
                    else if condition { self.b.add_use(part, Place::Excluded(Exclusion::Description), Usage::Read); }
                    else { self.b.add_use(part, Place::Bare, Usage::Call(Some(1))); }
                }
            }
            "call_expression" | "include_statement" => self.call(node),
            "member_expression" | "variable_declaration" => self.member_access(node),
            _ => self.children(node),
        }
        Builder::unknown()
    }
}

impl Sheet<'_, '_> {
    // '$' is part of the variable name. A mixin and a function can have exactly the same spelling.
    fn member(&mut self, word: Node, mixin: bool) -> NameId {
        let text = self.b.text(word);
        let name = if text.contains('_') { &text.replace('_', "-") } else { text };
        if mixin {
            self.b.name_as(&format!("@{name}"), text)
        } else {
            self.b.name_as(name, text)
        }
    }

    fn declare(&mut self, word: Node, name: NameId, kind: DeclKind, scope: ScopeId, flags: Flags) -> DeclId {
        let private = self.b.facts.text(name).trim_start_matches('$').starts_with(['-', '_']);
        let flags = if flags.has(Flags::INTERNAL) { flags }
            // `@use` and `@forward` leave such a name out, so it is nothing that a sheet offers to others.
            else if private { flags | Flags::PRIVATE | Flags::IMPLICIT_PRIVATE }
            else { flags | Flags::EXPORTED };
        // A script can import the class of a CSS module. It is no part of what the project offers to others.
        let is_placeholder = self.b.facts.name(name) == Name::new(&format!("%{}", self.b.facts.text(name)));
        let is_class = kind == DeclKind::Class && !is_placeholder;
        let flags = if is_class { flags | Flags::IMPLICIT_PRIVATE } else { flags };
        self.b.declare_at(word, name, kind, flags, scope, self.b.container())
    }

    fn selector_group(&mut self, node: Node) {
        for part in parts(node) {
            if part.kind() == "interpolation" { self.node(part); }
            else if part.kind() == "function_name" { self.b.add_use(part, Place::Unplaced, Usage::Perhaps); }
            else if part.named_child_count() != 0 { self.selector_group(part); }
        }
    }

    fn selector(&mut self, node: Node, sass: bool) {
        if node.has_error() { return self.children(node); }
        // A compound can put the adjacent interpolation in a separate tag.
        let adjacent = |part: Node| part.kind() == "tag_selector" && parts(part).any(|p| p.kind() == "interpolation");
        let fragment = node.kind() == "placeholder_selector" && node.parent().is_some_and(|p| p.kind() == "compound_selector")
            && (node.prev_named_sibling().is_some_and(adjacent) || node.next_named_sibling().is_some_and(adjacent));
        if pattern(node) || fragment {
            let text = self.b.text(node);
            let name = self.b.name_as(text, &text[1..]);
            if text.starts_with('%') {
                // The expansion may be empty. Retain only the literal prefix, never a value.
                let head = text.split_once("#{").map_or(text, |(before, _)| before);
                let prefix = if head.contains('\\') { "%" } else { head };
                let dynamic = self.b.name_as("%", prefix);
                let span = self.b.span(node);
                self.b.facts.quotes.push((dynamic, span));
            }
            if self.extends || text.starts_with('%') {
                self.b.add_use_as(node, name, Place::Unplaced, Usage::Perhaps);
            } else {
                self.declare(node, name, DeclKind::Class, Builder::module_scope(), Flags::INTERNAL);
            }
            return self.children(node);
        }
        let word = if sass {
            node
        } else {
            // A CSS compound nests the selectors before this one under it.
            let mut last = None;
            for part in parts(node) {
                if matches!(part.kind(), "class_name" | "id_name") { last = Some(part); }
                else { self.node(part); }
            }
            let Some(word) = last else { return };
            word
        };
        let text = self.b.text(word);
        let name = if sass {
            let Some(bare) = text.get(1..).filter(|s| !s.is_empty()) else { return };
            // A global class of a module is none of its exports, and not the local class of the same name.
            if self.global { self.b.name_as(&format!(":global {text}"), bare) } else { self.b.name_as(text, bare) }
        } else {
            let marker = if node.kind() == "class_selector" { '.' } else { '#' };
            self.b.name_as(&format!("{marker}{text}"), text)
        };
        let class = self.module && !self.global && node.kind() == "class_selector" && !self.extends;
        if self.extends {
            self.b.add_use_as(word, name, Place::Key(Builder::unknown()), Usage::Read);
            return;
        }
        // Compiled sheets hold thousands of classes that nobody looks up. Only a CSS module hands its own to scripts.
        if !sass && !class {
            self.b.add_use_as(word, name, Place::Unplaced, Usage::Perhaps);
            return;
        }
        if (class || node.kind() == "placeholder_selector") && self.b.meant(Builder::module_scope(), name).0.is_some() {
            self.b.add_use_as(word, name, Place::Bare, Usage::Write);
            return;
        }
        let flags = if class || node.kind() == "placeholder_selector" { Flags::default() } else { Flags::INTERNAL };
        let id = self.declare(word, name, DeclKind::Class, Builder::module_scope(), flags);
        if !class { return; }
        let bare = if sass { &text[1..] } else { text };
        let expose = |name| Export { name: Some(name), target: ExportTarget::Own(id), type_only: false, is_kept: false };
        let literal = self.b.name(bare);
        self.b.facts.exports.push(expose(literal));
        if let Some(alias) = camel(bare) {
            let key = camel_key(Name::new(&alias));
            let name = Arc::get_mut(&mut self.b.facts.names).expect("still lowering").push(key, &alias);
            self.b.facts.exports.push(expose(name));
        }
    }

    // A rule whose selectors all end in a bare `:global` has that for its block too, once Sass or Less has unfolded it.
    fn selectors(&mut self, node: Node) {
        let saved = self.global;
        let mut all = true;
        let mut cursor = node.walk();
        for part in node.children(&mut cursor) {
            if part.kind() == "," { all &= std::mem::replace(&mut self.global, saved); }
            else if part.is_named() { self.node(part); }
        }
        let unfolds = self.b.facts.language != Language::Css && node.parent().is_some_and(|rule| rule.kind() == "rule_set");
        self.global = if unfolds { all && self.global } else { saved };
    }

    fn pseudo(&mut self, node: Node) {
        let mut names = parts(node);
        let Some(name) = names.find(|part| matches!(part.kind(), "class_name" | "pseudo_name")) else {
            return self.children(node);
        };
        let global = match self.b.text(name) {
            "global" => true,
            "local" => false,
            _ => return self.children(node),
        };
        for part in parts(node).take_while(|p| *p != name) { self.node(part); }
        let saved = std::mem::replace(&mut self.global, global);
        if let Some(args) = names.next() {
            self.node(args);
            self.global = saved;
        }
    }

    fn composition(&mut self, node: Node) {
        let mut words = parts(node);
        if !words.next().is_some_and(|n| n.kind() == "property_name" && self.b.text(n) == "composes") {
            return self.children(node);
        }
        let mut classes = Vec::new();
        let mut module = None;
        while let Some(word) = words.next() {
            if self.b.text(word) == "from" {
                let Some(path) = words.next().filter(|p| matches!(p.kind(), "string_value" | "string")) else {
                    return self.children(node);
                };
                let Some(segment) = first_part(path).filter(|n| n.kind() == "string_content" && path.named_child_count() == 1) else {
                    return self.children(node);
                };
                if words.next().is_some() { return self.children(node); }
                let from = self.b.text(segment);
                self.b.arrive(path);
                let id = self.b.import(Import::new(from.into(), ImportKind::Effect, self.b.scope()));
                module = Some((self.b.term(Term::Loaded(id)), id, segment));
                break;
            }
            if word.kind() != "plain_value" || word.named_child_count() != 0 { return self.children(node); }
            classes.push(word);
        }
        for word in classes {
            if let Some((term, ..)) = module {
                self.b.add_use(word, Place::Member(term), Usage::Read);
            } else {
                let bare = self.b.text(word);
                let name = self.b.name_as(&format!(".{bare}"), bare);
                self.b.add_use_as(word, name, Place::Bare, Usage::Read);
            }
        }
        if let Some((_, id, path)) = module {
            self.b.add_use(path, Place::Address(Some(id)), Usage::Read);
        }
    }

    fn block(&mut self, node: Node) {
        let parent = node.parent().map_or("", |n| n.kind());
        let flow = matches!(parent, "if_statement" | "else_clause" | "while_statement" | "for_statement" | "each_statement");
        let saved = self.flow;
        self.flow = flow.then(|| saved.unwrap_or_else(|| self.b.scope()));
        self.b.enter(ScopeKind::Block, self.b.span(node));
        self.children(node);
        self.b.leave();
        self.flow = saved;
    }

    fn repeated(&mut self, node: Node) {
        let scope = self.b.enter(ScopeKind::Block, self.b.span(node));
        let Some(body) = parts(node).find(|part| part.kind() == "declaration_block") else { return self.b.leave() };
        let saved = self.flow;
        self.flow = saved.or(self.b.facts.scopes[scope].parent);
        let mut header = true;
        let mut cursor = node.walk();
        for part in node.children(&mut cursor) {
            if matches!(part.kind(), "in" | "from") {
                header = false;
            } else if header && part.kind() == "variable_name" {
                let name = self.member(part, false);
                let id = self.declare(part, name, DeclKind::Variable, scope, Flags::OUTLINE_HIDDEN);
                self.b.facts.decls[id].visible_from = self.b.span(body).start;
            } else if part.is_named() {
                self.node(part);
            }
        }
        self.flow = saved;
        self.b.leave();
    }

    fn assign(&mut self, node: Node) {
        let Some(word) = node.child_by_field_name("name") else { return };
        let name = self.member(word, false);
        let flag = |name: &str| parts(node).any(|p| p.kind() == "flag" && self.b.text(p)[1..].trim() == name);
        let global = flag("global");
        let scope = if global { Builder::module_scope() } else { self.b.scope() };
        let (previous, local) = self.b.meant(scope, name);
        // Flow can update a global. Ordinary blocks update enclosing locals but shadow globals.
        if let Some(id) = previous.filter(|_| local || self.flow.is_some() || scope == Builder::module_scope()) {
            if flag("default") && scope == Builder::module_scope() { self.b.facts.decls[id].flags |= Flags::OPTIONAL; }
            let site = self.b.add_use_as(word, name, Place::Bare, Usage::Write);
            self.b.facts.uses[site].lexical = Lexical::Local(id);
        } else {
            let flags = if flag("default") { Flags::OPTIONAL } else { Flags::default() };
            let id = self.declare(word, name, DeclKind::Variable, scope, flags);
            if !global && self.flow == Some(Builder::module_scope()) { self.b.facts.decls[id].flags |= marks::FLOW; }
            self.b.facts.decls[id].visible_from = self.b.span(node).end;
        }
        for part in parts(node).filter(|p| *p != word) {
            self.node(part);
        }
    }

    fn callable(&mut self, node: Node) {
        let Some(word) = node.child_by_field_name("name") else { return };
        let name = self.member(word, node.kind() == "mixin_definition");
        let id = self.declare(word, name, DeclKind::Function, self.b.scope(), Flags::default());
        self.b.facts.decls[id].visible_from = self.b.span(word).end;
        let scope = self.b.enter(ScopeKind::Function, self.b.span(node));
        self.b.facts.scopes[scope].decl = Some(id);
        let params = self.parameters(node);
        let sig = self.b.facts.signatures.push(Signature { params, ..Signature::default() });
        self.b.facts.decls[id].signature = Some(sig);
        for body in parts(node).filter(|n| n.kind() == "declaration_block") {
            let saved = std::mem::take(&mut self.flow);
            self.children(body);
            self.flow = saved;
        }
        self.b.leave();
    }

    fn parameters(&mut self, node: Node) -> List {
        let mut params = Vec::new();
        for part in node.child_by_field_name("parameters").into_iter().flat_map(parts) {
            let Some(word) = part.child_by_field_name("name") else { continue };
            let name = self.member(word, false);
            let id = self.declare(word, name, DeclKind::Variable, self.b.scope(), Flags::PARAMETER | Flags::OUTLINE_HIDDEN);
            self.b.facts.decls[id].visible_from = self.b.span(part).end;
            let mut marks = Marks::default();
            for child in parts(part).filter(|p| *p != word) {
                if child.kind() == "spread" {
                    marks = Marks::MANY | Marks::ANY_NAME;
                } else {
                    marks = Marks::OPTIONAL;
                    self.node(child);
                }
            }
            params.push((Builder::unknown(), Tag { label: Some(name), parameter: Some(id), marks }));
        }
        self.b.tagged(&params)
    }

    // @use names a module, not a Sass member. Even an inferred name keeps its spelling.
    fn namespace(&mut self, word: &str) -> NameId {
        self.b.name_as(&format!(":{word}"), word)
    }

    fn qualified(&mut self, node: Node) -> Place {
        let Some(module) = node.child_by_field_name("module") else { return Place::Bare };
        let name = self.namespace(self.b.text(module));
        let at = self.b.add_use_as(module, name, Place::Bare, Usage::Qualifier);
        Place::Member(self.b.term(Term::Name(at)))
    }

    fn member_access(&mut self, node: Node) {
        let Some(word) = node.child_by_field_name("name") else { return };
        let place = self.qualified(node);
        let name = self.member(word, false);
        let write = node.kind() == "variable_declaration";
        self.b.add_use_as(word, name, place, if write { Usage::Write } else { Usage::Read });
        if write {
            for value in parts(node).filter(|n| n.start_byte() > word.end_byte()) { self.node(value); }
        }
    }

    // A direct quoted CSS import is literal, unlike url(...) and media conditions.
    fn literal_url(&mut self, node: Node) {
        for child in parts(node) {
            if child.named_child_count() != 0 { self.literal_url(child); }
            else if child.kind() != "string_content" {
                self.b.add_use(child, Place::Excluded(Exclusion::LoaderOption), Usage::Read);
            }
        }
    }

    fn directive(&mut self, node: Node) {
        let is_use = node.kind() == "use_statement";
        let forward = node.kind() == "forward_statement";
        let alias = node.child_by_field_name("alias");
        let star = alias.is_some_and(|n| n.kind() == "*");
        let mut kind = ImportKind::Whole;
        if forward || is_use { kind = if star { ImportKind::Star } else { ImportKind::Effect }; }
        for path in parts(node) {
            if !matches!(path.kind(), "string" | "string_value") {
                if node.kind() == "query_statement" { self.node(path); }
                continue;
            }
            let word = if path.kind() == "string" {
                let Some(word) = first_part(path).filter(|w| w.kind() == "string_content" && path.named_child_count() == 1) else {
                    if node.kind() == "query_statement" { self.literal_url(path); }
                    else { self.children(path); }
                    continue;
                };
                word
            } else { path };
            let from = self.b.text(word).trim_matches(['\'', '"']);
            // CSS imports leave an edge, not a shared Sass scope. A media condition after
            // a path also makes the import CSS, even without a .css suffix.
            let media = path.next_sibling().is_some_and(|next| !matches!(next.kind(), "," | ";" | "comment"));
            let css = node.kind() == "query_statement" && (media || from.ends_with(".css"));
            let kind = if css { ImportKind::Effect } else { kind };
            self.b.arrive(path);
            let id = self.b.import(Import::new(from.into(), kind, self.b.scope()));
            let name = self.b.name(from);
            self.b.add_use_as(word, name, Place::Address(Some(id)), Usage::Read);
            if !is_use && !forward { continue; }
            let term = self.b.term(Term::Loaded(id));
            if forward {
                self.forward(node, from, id, term);
            } else if !star {
                let leaf = from.rsplit(['/', ':']).next().unwrap_or(from);
                let inferred = leaf.rsplit_once('.').map_or(leaf, |(base, _)| base);
                let inferred = inferred.strip_prefix('_').unwrap_or(inferred);
                let text = alias.map_or(inferred, |n| self.b.text(n));
                let name = self.namespace(text);
                // No other file can use it, so nobody searches for it.
                let flags = Flags::PRIVATE | Flags::IMPLICIT_PRIVATE | Flags::ALIAS | Flags::UNLISTED | Flags::OUTLINE_HIDDEN;
                let decl = self.b.declare_at(alias.unwrap_or(word), name, DeclKind::Namespace, flags, self.b.scope(), self.b.container());
                if alias.is_none() { self.b.facts.decls[decl].flags |= marks::INFERRED; }
                self.b.facts.decls[decl].typing = Typing::Value(term);
                self.b.facts.decls[decl].visible_from = self.b.span(node).end;
            }
            for arg in parts(node).filter(|n| n.kind() == "configuration").flat_map(parts) {
                let Some(label) = arg.child_by_field_name("name") else { continue };
                let name = self.member(label, false);
                self.b.add_use_as(label, name, Place::Member(term), Usage::Write);
                for value in parts(arg).filter(|p| *p != label) { self.node(value); }
            }
        }
    }

    fn forward(&mut self, node: Node, from: &str, import: ImportId, term: TermId) {
        let mut clause = Forward { import, from: from.into(), prefix: "".into(), only: false, names: Vec::new() };
        let mut cursor = node.walk();
        for word in node.children(&mut cursor) {
            match word.kind() {
                "module_name" => clause.prefix = self.b.text(word).replace('_', "-").into(),
                "show" => clause.only = true,
                "function_name" | "variable_name" => {
                    let name = self.member(word, false);
                    self.b.add_use_as(word, name, Place::Member(term), Usage::Either);
                    clause.names.push(self.b.text(word).replace('_', "-").into());
                }
                _ => {}
            }
        }
        let api = &mut self.b.facts.public_api;
        if matches!(api, PublicApi::Implicit) { *api = PublicApi::Forwards(Vec::new()); }
        if let PublicApi::Forwards(all) = api { all.push(Arc::new(clause)); }
    }

    // Reflection takes a member name, not a map key. Keep the call site so resolution can
    // distinguish a user function with the same spelling from a built-in lookup.
    fn lookup(&mut self, node: Node, function: Node) {
        let text = self.b.text(function);
        let Some(&(kind, all, _)) = LOOKUPS.iter().find(|(_, _, words)| words.contains(&text)) else { return };
        let first = node.child_by_field_name("arguments").and_then(first_part);
        let literal = first.filter(|_| !all).and_then(|arg| match arg.kind() {
            "string" if arg.named_child_count() == 1 => first_part(arg).filter(|p| p.kind() == "string_content"),
            "plain_value" => Some(arg),
            _ => None,
        });
        let name = if let Some(word) = literal {
            let prefix = if kind == "()" { "" } else { kind };
            self.b.name(&format!("{prefix}{}", self.b.text(word).replace('_', "-")))
        } else {
            self.b.name(kind)
        };
        let span = self.b.span(function);
        self.b.facts.quotes.push((name, span));
    }

    fn call(&mut self, node: Node) {
        let Some(word) = node.child_by_field_name("name") else { return };
        if node.kind() == "call_expression" { self.lookup(node, word); }
        let name = self.member(word, node.kind() == "include_statement");
        let place = self.qualified(node);
        let called = self.b.add_use_as(word, name, place, Usage::Call(None));
        let mut args: Vec<(TermId, Tag)> = Vec::new();
        let mut labels = Vec::new();
        for arg in node.child_by_field_name("arguments").into_iter().flat_map(parts) {
            let mut tag = Tag::default();
            if arg.kind() == "argument" && parts(arg).any(|child| child.kind() == "spread") {
                tag.marks = Marks::MANY;
            }
            if let Some(label) = arg.child_by_field_name("name").filter(|_| arg.kind() == "named_argument") {
                let name = self.member(label, false);
                tag.label = Some(name);
                labels.push(self.b.add_use_as(label, name, Place::Argument(Builder::unknown()), Usage::Read));
                for value in parts(arg).filter(|p| *p != label) { self.node(value); }
            } else {
                self.node(arg);
            }
            args.push((Builder::unknown(), tag));
        }
        if !args.iter().any(|(_, tag)| tag.marks.has(Marks::MANY)) {
            self.b.facts.uses[called].usage = Usage::Call(args.len().try_into().ok());
        }
        if !labels.is_empty() {
            let callee = self.b.term(Term::Name(called));
            let args = self.b.tagged(&args);
            let call = self.b.term(Term::Call { callee, args });
            for site in labels { self.b.facts.uses[site].place = Place::Argument(call); }
        }
        for body in parts(node).filter(|n| n.kind() == "declaration_block") {
            self.b.enter(ScopeKind::Block, self.b.span(node));
            self.parameters(node);
            self.children(body);
            self.b.leave();
        }
    }
}
