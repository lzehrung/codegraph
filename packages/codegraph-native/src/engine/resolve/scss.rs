//! A load names a file before it can name a member. A prefix changes public member names,
//! not their labels, the namespace in this file or the file that declared them.

use super::*;
use crate::engine::facts::flags::scss as marks;
use crate::engine::facts::{Forward, PublicApi};
use crate::engine::tables::{directory_of, join, Key, Row, Standing as Path};
use std::borrow::Cow;

#[derive(Default)]
pub(crate) struct Memory {
    inherited: OnceCell<(Vec<FileId>, bool)>,
    unread: OnceCell<HashSet<(ScopeId, Name)>>,
    unknown_slot: OnceCell<Option<u32>>,
    paths: RefCell<HashedMap<(FileId, Name, bool), ImportTarget>>,
}

// A configured search root is unknown. Index by the last component so that a unique
// matching suffix can still give a reader a likely answer, never a dependency or edit.
fn sheet_name(path: &str) -> (&str, &str) {
    let (stem, _) = path.rsplit_once('.').filter(|(_, ext)| matches!(*ext, "scss" | "css" | "sass" | "less"))
        .unwrap_or((path, ""));
    let stem = stem.strip_suffix(".import").unwrap_or(stem);
    let (dir, leaf) = stem.rsplit_once('/').unwrap_or(("", stem));
    let leaf = leaf.strip_prefix('_').unwrap_or(leaf);
    if leaf == "index" { return dir.rsplit_once('/').unwrap_or(("", dir)); }
    (dir, leaf)
}

pub(crate) fn published(path: &str) -> Name {
    Name(crate::engine::name::hash_of(("sheet", sheet_name(path).1)))
}

fn path(reader: &Reader, file: FileId, from: &str, legacy: bool) -> ImportTarget {
    if from.contains(':') || from.starts_with("//") { return ImportTarget::Outside; }
    let here = reader.path_of(file);
    let directory = directory_of(here).unwrap_or_default();
    let full = join(directory, from);
    let (base, ext) = match full.rsplit_once('.') {
        Some((stem, ext @ ("scss" | "css" | "sass" | "less"))) => (stem, ext),
        _ => (full.as_str(), ""),
    };
    let sass = here.ends_with(".scss");
    let tier = |base: &str, suffix: &str, suffixes: &[&str]| {
        let (dir, leaf) = base.rsplit_once('/').unwrap_or(("", base));
        let mut known = None;
        for extension in suffixes {
            for partial in ["", "_"] {
                if !sass && !partial.is_empty() { continue; }
                let candidate = format!("{dir}/{partial}{leaf}{suffix}.{extension}");
                match reader.standing(&candidate) {
                    Some(Path::File(id, Some(_))) if known.is_none() => known = Some(ImportTarget::File(id)),
                    Some(_) => return Some(ImportTarget::Missing),
                    None => {}
                }
            }
        }
        known
    };
    let regular = match (sass, ext) {
        (_, "") if here.ends_with(".less") => &["less"][..],
        (true, "") => &["scss", "sass"][..],
        (false, "") => &["css"][..],
        (_, _) => std::slice::from_ref(&ext),
    };
    let find = |stem: &str| {
        if sass && legacy && ext != "css" {
            if let Some(found) = tier(stem, ".import", regular) { return Some(found); }
        }
        tier(stem, "", regular).or_else(|| (sass && ext.is_empty()).then(|| tier(stem, "", &["css"])).flatten())
    };
    if let Some(found) = find(base) { return found; }
    if sass && ext.is_empty() {
        if let Some(found) = find(&format!("{base}/index")) { return found; }
    }
    ImportTarget::Missing
}

// The prefix follows '$' in a variable. A visibility list names a callable in both spaces.
fn unprefix<'s>(text: &'s str, prefix: &str) -> Option<Cow<'s, str>> {
    if prefix.is_empty() { return Some(text.into()); }
    if text.starts_with(['$', '@']) {
        Some(format!("{}{}", &text[..1], text[1..].strip_prefix(prefix)?).into())
    } else {
        text.strip_prefix(prefix).map(Cow::Borrowed)
    }
}

pub(crate) fn original<'s>(clause: &Forward, text: &'s str) -> Option<Cow<'s, str>> {
    let written = text.strip_prefix('@').unwrap_or(text);
    let listed = clause.names.iter().any(|name| name.as_ref() == written);
    if clause.only != listed { return None; }
    unprefix(text, &clause.prefix)
}

fn spelling(text: &str, key: Name) -> Cow<'_, str> {
    if Name::new(text) == key { return text.into(); }
    for marker in ['%', '.', '#'] {
        let selector = format!("{marker}{text}");
        if Name::new(&selector) == key { return selector.into(); }
    }
    let folded = text.replace('_', "-");
    if Name::new(&folded) == key { return folded.into(); }
    format!("@{folded}").into()
}

fn selector(text: &str) -> bool { text.starts_with(['%', '.', '#']) }

impl<'g> Resolver<'g> {
    fn sheet(&self, file: FileId, from: &str, legacy: bool) -> ImportTarget {
        let key = (file, Name::new(from), legacy);
        *self.memory.scss.paths.borrow_mut().entry(key).or_insert_with(|| path(&self.reader, file, from, legacy))
    }

    pub(crate) fn stylesheet(&self, id: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        let legacy = id.is_some_and(|id| self.facts.imports[id].kind == ImportKind::Whole);
        let relative = self.sheet(self.file, from, legacy);
        if relative != ImportTarget::Missing || !self.reader.is_trusting || from.starts_with(['.', '/']) {
            return Lead::only(relative);
        }
        let (directory, _) = sheet_name(from);
        let mut paths = self.reader.qualified_module(self.facts.language.family(), published(from)).filter(|file| {
            let path = self.reader.path_of(*file);
            let (dir, _) = sheet_name(path);
            let matches = directory.is_empty() || dir == directory || dir.strip_suffix(directory).is_some_and(|s| s.ends_with('/'));
            matches && (legacy || !path.ends_with(".import.scss"))
        });
        match (paths.next(), paths.next()) {
            (Some(file), None) => Lead::only(ImportTarget::File(file)),
            _ => Lead::only(relative),
        }
    }

    pub(crate) fn sass_module(&self, at: Written<'g>, id: ImportId) -> Ty<'g> {
        let (from, _, _) = at.import(id);
        match self.sheet(at.file(), from, false) {
            ImportTarget::File(file) => Ty::Module(Module::File(file)),
            // Sass itself brings these modules, so a name in them is never one of the project.
            _ if from.starts_with("sass:") => Ty::Outside(Origin::Closed),
            _ => Ty::Unknown,
        }
    }

    pub(crate) fn sass_member(&self, ask: &Ask, ty: &Ty<'g>) -> Said {
        let ty = if let Ty::TypeName(inner) = ty { inner.as_ref() } else { ty };
        if matches!(ty, Ty::Outside(_)) { return Said::Given; }
        let (Some(id), Ty::Module(Module::File(file))) = (ask.id, ty) else { return Said::No };
        let site = &self.facts.uses[id];
        // A composition reads a class directly from a loaded sheet. A Sass member goes through a namespace.
        if let Place::Member(term) = site.place {
            if ask.usage == Usage::Read && matches!(self.facts.terms[term], Term::Loaded(_)) {
                return Said::Here(self.ecma_member(ty, ask.name, Usage::Read));
            }
        }
        let text = spelling(self.facts.text(site.name), ask.name);
        let see = |text: &str| self.surface(*file, text, false, &mut Vec::new());
        if ask.usage == Usage::Write {
            if let Place::Member(term) = site.place {
                if matches!(self.facts.terms[term], Term::Loaded(_)) {
                    // An eligible slot can have a !default after its first assignment.
                    // A private default may be configured but not read through a namespace.
                    let result = self.surface(*file, &text, true, &mut Vec::new());
                    if let Said::Here(Resolution::Target(symbol)) = result {
                        if !self.reader.item(symbol).is_some_and(|item| item.flags.has(Flags::OPTIONAL)) {
                            return Said::Here(Resolution::NotAReference);
                        }
                    }
                    return result;
                }
            }
        }
        if ask.usage != Usage::Either {
            // Once the namespace and its entire export surface are known, a missing
            // member cannot refer to the same spelling in an unrelated sheet.
            return match see(&text) {
                Said::No => Said::Here(Resolution::NotAReference),
                found => found,
            };
        }
        let PublicApi::Forwards(all) = &self.facts.public_api else { return Said::No };
        let Place::Member(term) = site.place else { return Said::No };
        let Term::Loaded(import) = self.facts.terms[term] else { return Said::No };
        let Some(clause) = all.iter().find(|c| c.import == import) else { return Said::No };
        let Some(name) = unprefix(&text, &clause.prefix) else { return Said::No };
        if name.starts_with('$') { return see(&name); }
        self.equals([see(&name), see(&format!("@{name}"))].into_iter())
    }

    fn surface(&self, file: FileId, text: &str, legacy: bool, stack: &mut Vec<FileId>) -> Said {
        if stack.len() >= 32 || stack.contains(&file) { return Said::Unread(Reason::TooFar); }
        let mut own = self.reader.names(UnitId::file(file), Meaning::VALUE, Name::new(text));
        if !legacy { own.found.retain(|found| !found.flags.has(Flags::PRIVATE)); }
        if !own.found.is_empty() || own.is_open { return self.said(&own); }
        stack.push(file);
        let suppliers = self.reader.rows(Key::Imports(file)).filter_map(|(_, row)| {
            let (from, member, old) = match row {
                Row::Forward(clause) if !selector(text) => (&clause.from, original(clause, text)?, false),
                Row::Import(import) if import.file_scope && (import.kind == ImportKind::Whole || selector(text)) => {
                    (&import.from, Cow::Borrowed(text), import.kind == ImportKind::Whole)
                }
                _ => return None,
            };
            Some(match self.sheet(file, from, old) {
                ImportTarget::File(other) => self.surface(other, &member, legacy && old, stack),
                ImportTarget::Missing => Said::Unread(Reason::MissingModule),
                // A forwarded built-in has no indexed list of members.
                ImportTarget::Outside if matches!(row, Row::Forward(_)) => Said::Unread(Reason::Unsupported),
                _ => Said::No,
            })
        });
        let found = self.equals(suppliers);
        stack.pop();
        found
    }

    // An old-style partial executes in its caller's scope. Only earlier loads can contribute.
    // A configured load path is evidence only for a likely answer.
    fn inherited_sheets(&self) -> &(Vec<FileId>, bool) {
        self.memory.scss.inherited.get_or_init(|| {
            let mut uncertain = false;
            let mut visible = Vec::new();
            let mut prior = Vec::new();
            let mut visited = HashSet::new();
            let mut pending = vec![self.file];
            while let Some(child) = pending.pop() {
                if !visited.insert(child) { continue; }
                let path = self.reader.path_of(child);
                let Some((directory, leaf)) = path.rsplit_once('/') else { continue };
                let Some(stem) = leaf.strip_suffix(".scss") else { continue };
                let base = stem.strip_suffix(".import").unwrap_or(stem);
                let simple = base.strip_prefix('_').unwrap_or(base);
                let rules = self.reader.rules();
                let mut look = |dir: &str, name: &str| {
                    let loads = self.reader.sources(self.facts.language.family(), rules.key(dir), rules.key(name));
                    for (parent, import) in loads {
                        // A missing relative URL can still find this sheet through a search
                        // root. An existing file beside the caller always wins.
                        let loaded = self.sheet(parent, &import.from, true);
                        if loaded != ImportTarget::File(child) && loaded != ImportTarget::Missing { continue; }
                        uncertain |= loaded == ImportTarget::Missing;
                        pending.push(parent);
                        visible.push(parent);
                        for earlier in self.reader.imports(parent).filter(|i| i.file_scope && i.kind == ImportKind::Whole) {
                            if earlier.from == import.from { break; }
                            if let ImportTarget::File(other) = self.sheet(parent, &earlier.from, true) { prior.push(other); }
                        }
                    }
                };
                look(directory, simple);
                if base != simple { look(directory, base); }
                look(directory, leaf);
                if base != simple { look(directory, &format!("{simple}.scss")); }
                if simple == "index" {
                    if let Some((up, folder)) = directory.rsplit_once('/') { look(up, folder); }
                }
            }
            // A previously imported file can in turn import other partials. Expand that
            // frontier once per reader, not once for each use in the following file.
            let mut unique = HashSet::from([self.file]);
            let mut loaded = Vec::new();
            while let Some(file) = prior.pop() {
                if !unique.insert(file) { continue; }
                loaded.push(file);
                for import in self.reader.imports(file).filter(|i| i.file_scope && i.kind == ImportKind::Whole) {
                    if let ImportTarget::File(other) = self.sheet(file, &import.from, true) { prior.push(other); }
                }
            }
            visible.retain(|file| unique.insert(*file));
            visible.extend(loaded);
            (visible, uncertain)
        })
    }

    fn from_importers(&self, text: &str, assigning: bool) -> Said {
        let (sources, uncertain) = self.inherited_sheets();
        let name = Name::new(text);
        let choices = sources.iter().filter_map(|file| {
            let mut known = self.reader.names(UnitId::file(*file), Meaning::VALUE, name);
            known.found.retain(|item| !marks::after_imports(item.flags));
            (!known.found.is_empty()).then(|| self.said(&known))
        });
        match self.equals(choices) {
            Said::Here(found) if assigning || *uncertain || !text.starts_with(['$', ':']) => Said::Here(self.unless_hidden(found)),
            other => other,
        }
    }

    // An unread token has its written spelling, not the separate mixin key or the folded
    // spelling of a variable. Neither difference lets a lookup skip a possible inner binding.
    fn sass_shadow(&self, scope: ScopeId, outer: ScopeId, name: Name) -> bool {
        if scope == outer { return false; }
        let unread = self.memory.scss.unread.get_or_init(|| {
            let mut keys = HashSet::new();
            for (_, site) in self.facts.uses.iter().filter(|(_, site)| site.can_declare()) {
                let word = self.facts.text(site.name);
                let folded = if word.contains('_') { &word.replace('_', "-") } else { word };
                // A callable's own scope spans its declaration token, but its name binds outside it.
                let member = Name::new(folded);
                let mixin = (!folded.starts_with('$')).then(|| Name::new(&format!("@{folded}")));
                for (scope, _) in self.facts.scopes_from(site.scope) {
                    if !keys.insert((scope, member)) { break; }
                    if let Some(key) = mixin { keys.insert((scope, key)); }
                }
            }
            keys
        });
        !unread.is_empty() && self.facts.scopes_from(scope)
            .take_while(|(id, _)| *id != outer).any(|(id, _)| unread.contains(&(id, name)))
    }

    // Unlike a member lookup, an extension applies to every matching rule in this sheet
    // and its upstream sheets, including rules brought along by a forward or nested import.
    pub(crate) fn sass_extension(&self, name: Name) -> Resolution {
        let mut pending = vec![(self.file, true)];
        let mut visited = HashSet::new();
        let mut targets = Vec::new();
        let mut rest = None;
        while let Some((file, private)) = pending.pop() {
            if !visited.insert((file, private)) { continue; }
            let here = self.reader.names(UnitId::file(file), Meaning::VALUE, name);
            for item in here.found {
                if private || !item.flags.has(Flags::PRIVATE) { targets.push(item.symbol); }
            }
            for import in self.reader.imports(file) {
                let old = import.kind == ImportKind::Whole;
                match self.sheet(file, &import.from, old) {
                    ImportTarget::File(other) => pending.push((other, private && old)),
                    ImportTarget::Missing => rest = Some(Resolution::Unresolved(Reason::MayBeHidden)),
                    _ => {}
                }
            }
        }
        let (earlier, uncertain) = self.inherited_sheets();
        for &file in earlier {
            if !visited.insert((file, true)) { continue; }
            let here = self.reader.names(UnitId::file(file), Meaning::VALUE, name);
            targets.extend(here.found.into_iter().map(|item| item.symbol));
        }
        if *uncertain && !earlier.is_empty() { rest = Some(Resolution::Unresolved(Reason::MayBeHidden)); }
        // A local rule is a useful landing place. Without it no upstream rule takes precedence.
        if targets.len() > 1 && targets[0].file != self.file {
            return self.at_most(targets.into_iter(), Reason::SeveralMembers);
        }
        self.several(targets.into_iter().map(Target::Declaration), rest).or(rest).unwrap_or(Resolution::Unresolved(Reason::UnknownName))
    }

    // A file-level assignment can be a write to a slot declared by a partial. This includes a
    // guarded default: it never replaces the original slot. A possible caller isn't proof.
    pub(crate) fn sass_slot(&self, id: UseId, found: Resolution) -> Resolution {
        let site = &self.facts.uses[id];
        let decl = match (site.place, site.lexical) {
            (Place::Declaration(decl), _) | (Place::Bare, Lexical::Local(decl)) => &self.facts.decls[decl],
            _ => return found,
        };
        // The default namespace is inferred from a URL. A click on that URL must never
        // fall back to its own implicit declaration when loading it failed.
        if marks::inferred(decl.flags) && matches!(site.place, Place::Declaration(_)) {
            return Resolution::Unresolved(Reason::MissingModule);
        }
        if site.place == Place::Bare && self.sass_shadow(site.scope, decl.scope, self.facts.name(site.name)) {
            return Resolution::Unresolved(Reason::MayBeHidden);
        }
        let flow = marks::flow(decl.flags);
        if decl.kind != DeclKind::Variable || !flow && self.facts.scopes[decl.scope].kind != ScopeKind::Module { return found; }
        // A lost load before the first assignment can own the slot, even in a flow block.
        let unknown = self.memory.scss.unknown_slot.get_or_init(|| self.facts.uses.iter()
            .find(|(_, site)| site.can_declare() && site.is_spaced && self.facts.scopes[site.scope].kind == ScopeKind::Module)
            .map(|(_, site)| site.span.start));
        if unknown.is_some_and(|start| start < decl.span.start) { return Resolution::Unresolved(Reason::MayBeHidden); }
        let text = spelling(self.facts.text(decl.name), self.facts.name(decl.name));
        let from = self.before(&text, decl.scope, decl.span.start, Some(flow));
        // A guarded write can create its own slot in one build and use the caller's in another.
        if matches!(site.place, Place::Declaration(_)) || decl.flags.has(Flags::OPTIONAL) {
            if let Said::Here(other @ Resolution::OneOf(_)) = from {
                return self.one_of_these(&[found, other], Reason::MayBeHidden);
            }
        }
        self.answer(from, found)
    }

    pub(crate) fn sass_bare(&self, ask: &Ask) -> Said {
        let Some(id) = ask.id else { return Said::No };
        let site = &self.facts.uses[id];
        if site.usage == Usage::Qualifier {
            return self.from_importers(&format!(":{}", self.facts.text(site.name)), false);
        }
        let text = spelling(self.facts.text(site.name), ask.name);
        let found = self.before(&text, site.scope, site.span.start, None);
        // A plain eager call with no function in scope emits CSS. A mixin can run later,
        // and a partial can be given another function by a caller.
        if matches!(found, Said::No) && matches!(ask.usage, Usage::Call(_)) && !text.starts_with('@')
            && self.facts.enclosing_function(site.scope, true).is_none() && self.inherited_sheets().0.is_empty()
        {
            return Said::Given;
        }
        found
    }

    fn before(&self, text: &str, scope: ScopeId, at: u32, slot: Option<bool>) -> Said {
        let before = self.facts.imports.iter().filter(|(_, import)| {
            import.place < at && (import.scope == crate::engine::facts::Builder::module_scope()
                || self.facts.scopes_from(scope).any(|(scope, _)| scope == import.scope))
        });
        let choices = before.filter_map(|(_, import)| {
            let old = import.kind == ImportKind::Whole;
            // Only legacy imports install variables in the global scope that a flow block can modify.
            if !old && (slot == Some(true) || import.kind != ImportKind::Star && !selector(text)) { return None; }
            Some(match self.sheet(self.file, &import.from, old) {
                ImportTarget::File(other) => self.surface(other, text, old, &mut vec![self.file]),
                ImportTarget::Missing => Said::Unread(Reason::MissingModule),
                _ => Said::No,
            })
        });
        match self.equals(choices) {
            // In a partial even the first declaration can update the caller's existing variable.
            Said::No => self.from_importers(text, slot.is_some()),
            other => other,
        }
    }
}
