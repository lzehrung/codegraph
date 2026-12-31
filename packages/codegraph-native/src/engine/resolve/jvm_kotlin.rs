//! Kotlin's file scope: one explicit binding, the package, then star and default
//! imports. Each step asks only for the spelling in question, even for a star.
use crate::engine::facts::flags::jvm as marks;
use super::calls::tagged;
use super::jvm::{HIDDEN, MANY, MISSING, OPEN, UNREAD};
use super::collections::Collections;
use super::overloads::Fit;
use super::*;
use crate::engine::facts::{jvm::package_path, path_of, Unnamed, ROOT_PATH};
mod dispatch;
mod platform;
mod renames;
use crate::engine::tables::Candidates;
use dispatch::Dispatch;
pub(crate) use renames::inherited;

pub(super) struct Star {
    path: TypePath,
    class: bool,
}


/// Conventional Gradle layout. A custom hierarchy cannot be recovered from a
/// build script without running it. In particular, two actuals are not rivals
/// in the common source set, nor is one an alternative for the other.
pub(crate) fn source_set(path: &str) -> Option<(&str, &str)> {
    let (root, path) = path.rsplit_once("/src/").or_else(|| path.strip_prefix("src/").map(|p| ("", p)))?;
    let set = path.split_once('/')?.0;
    Some((root, set))
}

// Read the nearest source set we can identify without evaluating a build.
// A platform test sees that platform's main sources, not tests of a sibling.
fn distance(from: &str, other: &str, expect: bool) -> Option<u8> {
    if from == other { return Some(0); }
    let folder = |path: &str| path.rfind('/').unwrap_or(0);
    let (a, b) = (&from[..folder(from)], &other[..folder(other)]);
    if a == b { return Some(1); }
    let (set, side) = match (source_set(from), source_set(other)) {
        (Some((root, set)), Some((module, side))) if root == module => (set, side),
        // A declaration imported from another module can describe a type
        // through its common contract. The build may select another library.
        (_, Some((_, "commonMain"))) if expect => return Some(7),
        (None, None) => {
            let (root, set) = a.rsplit_once('/')?;
            let (module, side) = b.rsplit_once('/')?;
            return (root == module && side == "common" && expect
                && matches!(set, "jvm" | "native" | "js" | "android")).then_some(6);
        }
        _ => return None,
    };
    if side == set { return Some(1); }
    if side.ends_with("Test") && !set.ends_with("Test") { return None; }
    fn platform(set: &str) -> Option<&str> {
        set.strip_suffix("Main").or_else(|| set.strip_suffix("Test"))
    }
    let (target, base) = (platform(set)?, platform(side)?);
    if target == base { return Some(2); }
    if expect { return (base == "common").then_some(6); }
    if target == "common" { return None; }
    let apple = ["ios", "macos", "watchos", "tvos"].iter().any(|s| target.starts_with(s));
    let native = apple || ["apple", "linux", "mingw", "androidNative"].iter().any(|s| target.starts_with(s));
    if apple && base == "apple" { return Some(3); }
    if native && base == "native" { return Some(4); }
    if !native && !matches!(target, "js" | "wasm" | "wasmJs" | "jvm" | "android") { return None; }
    let excluded = base.strip_prefix("non")?;
    let matches = target.get(..excluded.len()).is_some_and(|s| s.eq_ignore_ascii_case(excluded));
    (!matches && !(apple && excluded == "Apple") && !(native && excluded == "Native")).then_some(5)
}

fn owner(path: &str) -> TypePath {
    package_path(path.rsplit_once('.').map_or("", |p| p.0))
}

impl<'g> Resolver<'g> {
    fn kt_key(&self, path: TypePath) -> ThingKey {
        ThingKey::new(self.unit, self.file, path)
    }

    fn kt_named(&self, key: ThingKey, name: Name, usage: Usage, from: FileId) -> Resolution {
        self.kt_lookup(key, name, usage, from, false)
    }
    fn kt_lookup(&self, key: ThingKey, name: Name, usage: Usage, from: FileId, by_class: bool) -> Resolution {
        let typed = usage == Usage::Type;
        let all = matches!(usage, Usage::Either | Usage::ElementName);
        let mut hits = self.jvm_named(key, if typed { Meaning::TYPE } else { Meaning::VALUE }, name, from);
        let want_classifier = matches!(usage, Usage::Read | Usage::Qualifier)
            && hits.found.iter().any(|hit| hit.kind == DeclKind::Function);
        if !typed
            && (hits.found.is_empty()
                || all
                || want_classifier
                || hits.found.iter().any(|hit| hit.flags.has(Flags::CONDITIONAL)))
        {
            let types = self.jvm_named(key, Meaning::TYPE, name, from);
            hits.is_open |= types.is_open;
            for hit in types.found {
                let classifier = matches!(hit.kind, DeclKind::Type | DeclKind::Interface);
                let foreign = self.reader.language(hit.symbol.file) != Some(self.facts.language);
                if (classifier || foreign && is_type(hit.kind)) && !hits.found.contains(&hit) {
                    hits.found.push(hit);
                }
            }
        }
        if by_class {
            hits.found.retain(|hit| is_type(hit.kind) || hit.flags.has(Flags::STATIC));
        }
        if hits.found.is_empty() {
            return if hits.is_open { OPEN } else { MISSING };
        }
        self.kt_visible(&mut hits, usage, from);
        if hits.is_open {
            return OPEN;
        }
        if let [first, rest @ ..] = hits.found.as_slice() {
            if rest.iter().any(|other| {
                (self.rules.relation)(&self.reader, first.symbol.file, other.symbol.file) == Relation::Separate
            }) {
                return MANY;
            }
        }
        if !all {
            hits.found.retain(|hit| !hit.flags.has(Flags::EXTENSION));
            if let Usage::Call(Some(n)) = usage {
                hits.found.retain(|hit| {
                    if hit.kind != DeclKind::Function {
                        return true;
                    }
                    let Some(item) = self.item_of(hit.symbol) else {
                        return false;
                    };
                    item.signature.is_some_and(|sig| item.place.signature(sig).takes(n))
                });
            } else if matches!(usage, Usage::Read | Usage::Write) {
                hits.found.retain(|hit| hit.kind != DeclKind::Function);
            }
        }
        let overloads = hits.found.len() > 1 && hits.found.iter().any(|hit| hit.kind == DeclKind::Function);
        if overloads {
            // An import brings in a factory and its namesake classifier. Only
            // the factory is callable without construction or an invoke method.
            if matches!(usage, Usage::Call(_)) {
                hits.found.retain(|hit| {
                    if hit.kind == DeclKind::Interface {
                        return marks::generated(hit.flags);
                    }
                    if !marks::value_type(hit.flags) {
                        return true;
                    }
                    let key = self.item_of(hit.symbol)
                        .and_then(|item| self.class_key(hit.symbol.file, item.path)).unwrap_or(hit.ty);
                    let invoke = self.reader.members(key, Meaning::VALUE, Name::new("invoke"));
                    invoke.is_open || !invoke.found.is_empty() || !self.bases(key).is_empty()
                });
            } else if usage == Usage::Qualifier {
                hits.found.retain(|h| is_type(h.kind));
            } else if usage == Usage::ElementName {
                hits.found.retain(|hit| hit.kind == DeclKind::Function);
            }
        }
        match hits.found.as_slice() {
            [] => MISSING,
            [one] => self.found(one),
            several
                if (all || matches!(usage, Usage::Call(_)))
                    && overloads
                    && several.iter().all(|hit| hit.kind == DeclKind::Function || all && is_type(hit.kind)) =>
            {
                self.several(several.iter().map(|hit| Target::Declaration(hit.symbol)), None).unwrap_or(OPEN)
            }
            _ => MANY,
        }
    }

    pub(crate) fn kotlin_imported(&self, at: Written<'g>, id: ImportId, usage: Usage) -> Resolution {
        let (path, kind, _) = at.import(id);
        let ImportKind::Named(name) = kind else {
            return OPEN;
        };
        let role = if usage == Usage::Listed { Usage::Either } else { usage };
        let holder = path.rsplit_once('.').map_or(ROOT_PATH, |(prefix, _)| {
            if at.is_own() {
                if let Some(local) = self.script_class(self.facts.imports[id].scope, Name::new(prefix)) {
                    return self.facts.decls[local].path;
                }
            }
            self.jvm_path(prefix)
        });
        let found = self.kt_named(self.kt_key(holder), name, role, at.file());
        // The explicit import also supplies a nominal JVM parameter type when
        // callers see only the signature, not that type's library.
        let signature = self.facts.language == crate::engine::facts::Language::Java && !at.is_own();
        if found == MISSING && role == Usage::Type && (signature || platform::imported(path, name)) {
            return Resolution::External;
        }
        if at.is_own()
            && matches!(usage, Usage::Call(_))
            && self.item_behind(found).is_some_and(|it| it.kind == DeclKind::Function)
        {
            // An unresolved explicit import is evidence of an incomplete
            // package. A missing file may contain another overload of a call.
            let incomplete = self.memory.jvm.incomplete.get_or_init(|| {
                self.facts
                    .imports
                    .iter()
                    .filter_map(|(_, import)| {
                        let ImportKind::Named(name) = import.kind else {
                            return None;
                        };
                        let package = owner(&import.from);
                        let found =
                            self.kt_named(self.kt_key(package), self.facts.name(name), Usage::Either, self.file);
                        (!found.is_found()).then_some(package)
                    })
                    .collect()
            });
            if incomplete.contains(&owner(path)) && !self.reader.is_trusting {
                return OPEN;
            }
        }
        // A function is not a value read or written without a call. If the import
        // is unread it could also supply a property, so keep the alternative.
        if found == MISSING && at.is_own() && matches!(usage, Usage::Read | Usage::Write) {
            if let Some(local) = self.facts.imports[id].local {
                let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
                let value = self.kt_named(self.kt_key(package), self.facts.name(local), usage, self.file);
                if value.is_found() {
                    let imported = self.kt_named(self.kt_key(holder), name, Usage::Either, self.file);
                    return if imported.is_found() { value } else { self.unless_hidden(value) };
                }
            }
        }
        let prefix = path.rsplit_once('.').map_or("", |(prefix, _)| prefix);
        if found == MISSING { self.answer(self.jvm_absent(prefix), MISSING) } else { found }
    }
    pub(crate) fn kotlin_import(&self, id: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        let missing = Lead::only(ImportTarget::Missing);
        let Some(id) = id else { return missing };
        if self.facts.imports[id].kind == ImportKind::Star {
            return self.jvm_package_files(from).unwrap_or_else(|| self.jvm_import(Some(id), from));
        }
        // File dependencies are read from the import list alone, including
        // for a closed file. Script-local bindings cannot supply another file.
        let ImportKind::Named(name) = self.facts.imports[id].kind else { return missing };
        let holder = from.rsplit_once('.').map_or(ROOT_PATH, |(prefix, _)| self.jvm_path(prefix));
        match self.kt_named(self.kt_key(holder), self.facts.name(name), Usage::Either, self.file) {
            Resolution::Target(symbol) => Lead::only(ImportTarget::File(symbol.file)),
            Resolution::Several(set) => {
                let sets = self.sets.borrow();
                let mut files = sets[set as usize].targets.iter().filter_map(|entry| match entry {
                    Target::Declaration(symbol) => Some(ImportTarget::File(symbol.file)),
                    Target::File(_) => None,
                });
                let Some(target) = files.next() else { return missing };
                let mut others = Vec::new();
                for file in files {
                    if file != target && !others.contains(&file) {
                        others.push(file);
                    }
                }
                Lead { others: (!others.is_empty()).then(|| others.into()), ..Lead::only(target) }
            }
            _ => missing,
        }
    }
    fn kt_visible(&self, hits: &mut Candidates, usage: Usage, from: FileId) {
        hits.found.retain(|hit| {
            let file = hit.symbol.file;
            if hit.flags.has(Flags::INTERNAL)
                && self.reader.language(file) == Some(crate::engine::facts::Language::Java)
                && self.reader.package_of(file) != self.reader.package_of(from)
            {
                return false;
            }
            if hit.flags.has(Flags::PRIVATE)
                && !hit.flags.has(Flags::CALLABLE)
                && file != from
                && usage != Usage::Either
            {
                return false;
            }
            if !hit.flags.has(Flags::CONDITIONAL) {
                // A reference in common code, including a KDoc link, cannot
                // name a platform-only declaration of the same module.
                if usage == Usage::ElementName && file != from {
                    if let Some((root, "commonMain")) = source_set(self.reader.path_of(from)) {
                        return source_set(self.reader.path_of(file))
                            .is_none_or(|(module, side)| module != root || side == "commonMain");
                    }
                }
                return true;
            }
            true
        });
        if !hits.found.iter().any(|hit| hit.flags.has(Flags::CONDITIONAL)) { return; }
        let path = |hit: &Found| self.reader.path_of(hit.symbol.file);
        let rank = |hit: &Found| distance(self.reader.path_of(from), path(hit), hit.flags.has(Flags::SIGNATURE));
        let mut best: Option<(u8, &str)> = None;
        let mut tied = false;
        for hit in hits.found.iter().filter(|hit| hit.flags.has(Flags::CONDITIONAL)) {
            let Some(n) = rank(hit) else { continue };
            if let Some((near, file)) = best {
                if n > near { continue; }
                if n == near {
                    tied |= source_set(file) != source_set(path(hit));
                    if file <= path(hit) { continue; }
                } else {
                    tied = false;
                }
            }
            best = Some((n, path(hit)));
        }
        // On a tie only the likely pass selects a path. References and rename
        // still have an open occurrence, independent of the input order.
        let foreign = best.is_some_and(|(rank, _)| rank == 7);
        hits.is_open |= (tied || foreign) && !self.reader.is_trusting;
        hits.found.retain(|hit| !hit.flags.has(Flags::CONDITIONAL) || best.is_some_and(|(near, file)| {
            rank(hit) == Some(near) && (!tied || source_set(file) == source_set(path(hit)))
        }));
        hits.is_open |= hits.found.is_empty();
    }
    // A class star exports nested classifiers and static members (including enum
    // entries). An object has no star import. Resolve the owner once per file,
    // since an enum's members live behind its name, not at the package path.
    fn kt_stars(&self, file: FileId) -> Vec<Star> {
        self.reader.imports(file).filter(|imp| imp.kind == ImportKind::Star).filter_map(|imp| {
            let (prefix, last) = imp.from.rsplit_once('.').map_or((ROOT_PATH, imp.from.as_ref()), |(p, n)| (self.jvm_path(p), n));
            let holder = self.kt_key(prefix);
            let owner = self.jvm_inside(holder, Name::new(last));
            match self.item_behind(owner) {
                Some(item) if marks::value_type(item.flags) => None,
                Some(item) => Some(Star { path: item.path, class: true }),
                None => Some(Star { path: package_path(&imp.from), class: false }),
            }
        }).collect()
    }

    pub(crate) fn kotlin_member(&self, of: &Ty<'g>, name: Name, usage: Usage, from: FileId) -> Resolution {
        let runtime = matches!(usage, Usage::Read | Usage::Write | Usage::Call(_));
        if runtime && platform::owns(of, name, usage) {
            return Resolution::External;
        }
        if runtime && matches!(of, Ty::Pointer(_) | Ty::Unknown) {
            return MISSING;
        }
        if runtime && matches!(of, Ty::Plain | Ty::Outside(_) | Ty::Applied(..) | Ty::Function(..)) {
            return Dispatch(self, usage, from).members(of, name);
        }
        if let Ty::Parameter { constraint, .. } = of {
            return self.kotlin_member(constraint, name, usage, from);
        }
        let Some((key, symbol)) = of.clone().value().unapplied().thing() else {
            return if matches!(usage, Usage::Type | Usage::ElementName) { MISSING } else { HIDDEN };
        };
        if symbol.is_some() && runtime {
            return Dispatch(self, usage, from).members(of, name);
        }
        let own = self.kt_named(key, name, usage, from);
        if let Some(symbol) = symbol {
            if own == MISSING && matches!(usage, Usage::Type | Usage::ElementName) {
                if let Some(item) = self.item_of(symbol).filter(|it| it.flags.has(Flags::STATIC)) {
                    let nested = path_of(item.path, Name::new("Companion"));
                    return self.nested_key(item, nested).map_or(MISSING, |key| self.kt_named(key, name, usage, from));
                }
            }
            return own;
        }
        if own != MISSING {
            return own;
        }
        let mut found = MISSING;
        let foreign;
        let packages = if from == self.file {
            self.memory.jvm.stars.get_or_init(|| self.kt_stars(from))
        } else {
            foreign = self.kt_stars(from);
            &foreign
        };
        // Only stars of the same rank compete with one another.
        for rank in [packages.as_slice(), defaults()] {
            for star in rank {
                let candidate = self.kt_lookup(self.kt_key(star.path), name, usage, from, star.class);
                if candidate == MISSING {
                    continue;
                }
                if found != MISSING && found != candidate {
                    return MANY;
                }
                found = candidate;
            }
            if found != MISSING {
                return found;
            }
        }
        if usage == Usage::Type && platform::known(name) {
            return Resolution::External;
        }
        found
    }

    /// A documentation link or written type can name a nested declaration. An
    /// unresolved root is a possible package prefix, but a bound name ends it.
    pub(crate) fn kotlin_key(&self, id: UseId, name: Name, mut of: TermId) -> Resolution {
        if self.facts.uses[id].usage == Usage::Qualifier {
            // Implicit return@call and this@call labels share the callee's result.
            if let Term::Name(at) = self.facts.terms[of] {
                return self.resolve(at);
            }
            // `this@Box` and `return@close` name a class or a function around them.
            let written = self.facts.uses[id].name;
            let around = self.facts.scopes_from(self.facts.uses[id].scope).filter_map(|(_, scope)| scope.decl);
            let labelled = around.into_iter().find(|&decl| self.facts.decls[decl].name == written);
            return labelled.map_or(OPEN, |decl| self.declared(decl));
        }
        // Labels of a generated copy name the corresponding constructor property.
        if let Term::Call { callee, .. } = self.facts.terms[of] {
            if let Some(callee) = crate::engine::facts::name_in(self.facts, callee) {
                if self.resolve(callee).is_missing() {
                    if let Place::Member(receiver) = self.facts.uses[callee].place {
                        let ty = self.eval_value(self.own(receiver));
                        if let Some(key) = self.data_class(&ty) {
                            let result = self.kt_named(key, name, Usage::Read, self.file);
                            if self.item_behind(result).is_some_and(|item| item.flags.has(Flags::PARAMETER)) {
                                return result;
                            }
                        }
                    }
                }
            }
            return self.kt_label(callee, name).unwrap_or_else(|| self.parameter(of, name));
        }
        let usage = self.facts.uses[id].usage;
        if self.facts.terms[of] == Term::Space(ROOT_PATH) {
            if let Some(decl) = self.script_class(self.facts.uses[id].scope, name) {
                return self.declared(decl);
            }
        }
        let mut path = Vec::new();
        let key = loop {
            match self.facts.terms[of] {
                Term::Space(space) => break self.kt_key(path.into_iter().rev().fold(space, path_of)),
                Term::Applied { base: inner, .. } | Term::Cast(inner) => of = inner,
                Term::Name(prefix) => {
                    let found = self.resolve(prefix);
                    if !found.is_missing() {
                        let Some(item) = self.item_behind(found) else {
                            return if matches!(found, Resolution::External | UNREAD) { found } else { OPEN };
                        };
                        if !is_type(item.kind) {
                            return OPEN;
                        }
                        if name == Name::new("Companion") && item.flags.has(Flags::STATIC) {
                            return found;
                        }
                        if usage == Usage::ElementName && item.flags.has(Flags::STATIC) && path.is_empty() {
                            let key = self.class_key(item.symbol.file, item.path).unwrap_or_else(|| self.kt_key(item.path));
                            let own = self.kt_named(key, name, usage, self.file);
                            if own != MISSING {
                                return own;
                            }
                            let companion = path_of(item.path, Name::new("Companion"));
                            return self.nested_key(item, companion).map_or(MISSING, |key| self.kt_named(key, name, usage, self.file));
                        }
                        if self.name_of(prefix) == Name::new("Companion") && item.flags.has(Flags::STATIC) {
                            path.push(self.name_of(prefix));
                        }
                        let nested = path.into_iter().rev().fold(item.path, path_of);
                        let Some(key) = self.nested_key(item, nested) else { return OPEN };
                        break key;
                    }
                    path.push(self.name_of(prefix));
                    match self.facts.uses[prefix].place {
                        Place::Key(parent) | Place::Member(parent) => of = parent,
                        Place::Bare => break self.kt_key(path.into_iter().rev().fold(ROOT_PATH, path_of)),
                        _ => return OPEN,
                    }
                }
                _ => return OPEN,
            }
        };
        self.kt_named(key, name, usage, self.file)
    }

    // A script can import entries of a class it declares itself. Use its
    // file-local identity, never a same-named class from another script.
    fn script_class(&self, scope: ScopeId, name: Name) -> Option<DeclId> {
        if !self.reader.path_of(self.file).ends_with(".kts") { return None; }
        if self.facts.scopes[scope].kind != ScopeKind::Block { return None; }
        let parent = self.facts.scopes[scope].parent?;
        if self.facts.scopes[parent].kind != ScopeKind::Namespace { return None; }
        self.kt_inner(name).iter().copied().find(|&id| {
            let decl = &self.facts.decls[id];
            decl.scope == scope && is_type(decl.kind)
        })
    }
    fn kt_inner(&self, name: Name) -> &[DeclId] {
        let inner = self.memory.jvm.inner.get_or_init(|| {
            let mut by_name = HashedMap::<_, Vec<_>>::default();
            let is_inner = |decl: &Decl| decl.flags.has(Flags::LOCAL | Flags::PARAMETER)
                && (decl.kind == DeclKind::Variable || is_type(decl.kind));
            for (id, decl) in self.facts.decls.iter().filter(|(_, decl)| is_inner(decl)) {
                by_name.entry(self.facts.name(decl.name)).or_default().push(id);
            }
            by_name
        });
        inner.get(&name).map_or(&[], Vec::as_slice)
    }
    /// `Page().build()` can run a value of this function that takes a receiver: `build: Page.() -> Unit`.
    fn kt_handed(&self, id: UseId, name: Name) -> Option<Resolution> {
        let each = &self.facts.uses[id];
        let around = |id: &&DeclId| {
            let scope = self.facts.decls[**id].scope;
            self.facts.scopes_from(each.scope).position(|(around, _)| around == scope)
        };
        let is_bound = |id: &&DeclId| {
            let decl = &self.facts.decls[**id];
            decl.kind == DeclKind::Variable && decl.visible_from <= each.span.start && around(id).is_some()
        };
        let own = self.kt_inner(name).iter().filter(is_bound);
        let found = self.declared(*own.min_by_key(around)?);
        match self.type_of(found).value().unapplied() {
            Ty::Function(place, signature, _) => place.signature(signature).receiver.map(|_| found),
            Ty::Unknown => Some(OPEN),
            _ => None,
        }
    }
    /// What a label means in a call that no signature decides: a property of the class whose `copy` runs, or a parameter
    /// of a secondary constructor here, if no other one has the name.
    fn kt_label(&self, callee: TermId, name: Name) -> Option<Resolution> {
        // With several supertypes only the class can have a constructor. A missing
        // base is not evidence for one particular parameter.
        if let Term::Union(bases) = self.facts.terms[callee] {
            let mut parent = None;
            for &base in self.facts.list(bases) {
                let (_, symbol) = self.eval_value(self.own(base)).unapplied().thing()?;
                let item = self.item_of(symbol?)?;
                if item.kind == DeclKind::Class && parent.replace(item).is_some() {
                    return None;
                }
            }
            let item = parent?;
            let params = item.place.signature(item.signature?).params;
            let stable = tagged(item.place, params).into_iter().find(|tag| tag.label == Some(name))?.parameter?;
            return Some(Resolution::Target(Symbol { file: item.symbol.file, stable }));
        }
        // `constructor() : this(size = 1)`
        if matches!(self.facts.terms[callee], Term::This { .. }) {
            let class = self.eval_value(self.own(callee)).thing().and_then(|(_, symbol)| self.item_of(symbol?))?;
            let params = class.signature.map(|signature| tagged(class.place, class.place.signature(signature).params));
            let main = params.into_iter().flatten().find(|tag| tag.label == Some(name)).and_then(|tag| tag.parameter);
            let main = main.map(|stable| Resolution::Target(Symbol { file: class.symbol.file, stable }));
            return main.or_else(|| self.kt_secondary(class.symbol, name));
        }
        let id = crate::engine::facts::name_in(self.facts, callee)?;
        let each = &self.facts.uses[id];
        if each.place == Place::Bare && self.facts.text(each.name) == "copy" {
            let mut around = self.facts.openings(id).filter_map(|(_, opening)| match opening {
                Opening::MembersOf(term) => Some(self.seen_from(each.scope, self.eval(self.own(term)))),
                _ => None,
            });
            let key = around.find_map(|ty| self.data_class(&ty))?;
            return Some(self.kt_named(key, name, Usage::Read, self.file));
        }
        let found = self.resolve(id);
        let item = self.item_behind(found)?;
        if is_type(item.kind) && !marks::value_type(item.flags) {
            return self.kt_secondary(item.symbol, name);
        }
        Dispatch(self, each.usage, self.file).label(id, found, name)
    }
    /// The parameter of a constructor in the body of a class here, if no other one there has the name.
    fn kt_secondary(&self, class: Symbol, name: Name) -> Option<Resolution> {
        let key = self.class_key(class.file, self.item_of(class)?.path)?;
        let constructors = self.reader.members(key, Meaning::VALUE, Name::new(crate::engine::facts::jvm::CONSTRUCTOR));
        let mut matches = constructors.found.iter().filter_map(|hit| {
            let item = self.item_of(hit.symbol)?;
            let params = item.place.signature(item.signature?).params;
            item.place.tags(params).into_iter().find(|(_, tag)| tag.label == Some(name))?.1.parameter
        });
        let stable = matches.next().filter(|_| matches.next().is_none())?;
        Some(Resolution::Target(Symbol { file: class.file, stable }))
    }

    /// Local callables precede the implicit receivers. For each receiver, try
    /// the same candidate sets as for a dotted call before moving outwards.
    fn implicit(&self, id: UseId, dispatch: &Dispatch<'_, 'g>, name: Name, fallback: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        if let Lexical::Local(decl) = each.lexical {
            let flags = self.facts.decls[decl].flags;
            if name != Name::new("it") && flags.has(Flags::LOCAL) && !flags.has(Flags::EXTENSION) {
                return self.declared(decl);
            }
        }
        // What nobody has read never ends the search. It leaves a doubt about what stands further out.
        let (mut doubt, mut receivers) = (MISSING, Vec::new());
        for (kind, opening) in self.facts.openings(id) {
            let Opening::MembersOf(term) = opening else { continue };
            if kind == ScopeKind::Namespace {
                break;
            }
            let receiver = self.eval(self.own(term));
            if let Ty::Parameter { symbol, constraint, .. } = &receiver {
                // An unconstrained type parameter only supplies the members of Any.
                if matches!(**constraint, Ty::Unknown)
                    && self.item_of(*symbol).is_some_and(|item| item.typing == Typing::Unknown)
                    && !super::jvm_platform::among(name, "toString equals hashCode")
                {
                    continue;
                }
            }
            let ty = self.seen_from(each.scope, receiver);
            receivers.extend((!matches!(ty, Ty::TypeName(_))).then(|| ty.clone()));
            // `is Closeable -> close()` has the members of a type that nobody has read.
            // So has a lambda for a function of ours of which nobody can say which one runs.
            let is_ours = kind == ScopeKind::Function && matches!(ty, Ty::Unknown);
            let is_foreign = kind == ScopeKind::Block && ty.clone().unapplied().thing().is_none();
            if is_ours {
                doubt = OPEN;
            } else if is_foreign && doubt == MISSING {
                doubt = HIDDEN;
            }
            if matches!(ty, Ty::Plain | Ty::Unknown | Ty::TypeName(_)) {
                continue;
            }
            if platform::owns(&ty, name, each.usage) {
                return Resolution::External;
            }
            let member = dispatch.in_scope(&ty, id);
            if member == OPEN || member == HIDDEN && doubt == MISSING {
                doubt = member;
            }
            let is_seen = kind == ScopeKind::Type || self.kt_reaches(id, &dispatch, member);
            if !matches!(member, MISSING | OPEN | HIDDEN) && is_seen && !dispatch.rejects(id, member) {
                return self.unless(doubt, member);
            }
            if is_seen && dispatch.may_be_called(id, member) {
                doubt = OPEN;
            }
            // A smart cast adds members of a more specific receiver. When that type is
            // unread, a property from the original receiver is not a reliable substitute.
            if is_foreign && matches!(each.usage, Usage::Read | Usage::Write) && self.reader.is_trusting {
                return OPEN;
            }
            let extension = dispatch.extension(id, &ty, name, Fit::Yes);
            if extension == OPEN {
                doubt = OPEN;
            }
            if !matches!(extension, MISSING | OPEN) {
                return self.unless(doubt, extension);
            }
            // The body of a class also sees the companions of the classes above it.
            let above = if kind == ScopeKind::Type { dispatch.further_above(&ty) } else { Vec::new() };
            let has_companion = |ty: &Ty<'g>| {
                let item = ty.clone().unapplied().thing().and_then(|(_, symbol)| self.item_of(symbol?));
                item.is_some_and(|item| item.flags.has(Flags::STATIC))
            };
            let inherited = above.into_iter().filter(has_companion).map(|ty| dispatch.members(&ty.type_name(), name));
            if let Some(found) = inherited.into_iter().find(|found| !matches!(*found, MISSING | OPEN | HIDDEN)) {
                return self.unless(doubt, found);
            }
        }
        let mut found = fallback;
        // The first lexical lookup can only see the property. After ruling it out as
        // a callable, continue at file scope instead of returning it to pick_call.
        let property = self.item_behind(fallback).is_some_and(|item| {
            item.kind == DeclKind::Variable && item.flags.has(Flags::MEMBER)
        });
        if property && dispatch.rejects(id, fallback) {
            let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
            found = self.kotlin_member(&Ty::Inline(self.kt_key(package), None), name, each.usage, self.file);
        }
        // An import finds no extension, because that depends on the receiver.
        if matches!(fallback, MISSING | OPEN | UNREAD) {
            // A lambda for a library has a receiver that nobody knows. An extension with no other receiver is for that.
            let is_unknown = |ty: &&Ty| matches!((*ty).clone().unapplied(), Ty::Unknown | Ty::Outside(Origin::Unread));
            let unknown = receivers.iter().filter(is_unknown);
            let each = unknown.map(|_| dispatch.extension(id, &Ty::Unknown, name, Fit::Unknown));
            found = each.into_iter().find(|found| !matches!(*found, MISSING | OPEN)).unwrap_or(fallback);
        }
        if doubt != MISSING && found == MISSING { OPEN } else { self.unless(doubt, found) }
    }
    /// What stands further out, although something nearer is in doubt: a type from a package can only have another
    /// member there, and a type that nobody understood can have any of ours.
    pub(super) fn unless(&self, doubt: Resolution, found: Resolution) -> Resolution {
        match doubt {
            HIDDEN => self.unless_hidden(found),
            OPEN if !self.reader.is_trusting => OPEN,
            _ => found,
        }
    }
    /// Whether code can use a member of a receiver that is no class around it. A private one belongs to the class that it
    /// stands in, and a protected one also to those below.
    fn kt_reaches(&self, id: UseId, dispatch: &Dispatch<'_, 'g>, member: Resolution) -> bool {
        let Some(item) = self.item_behind(member) else { return true };
        if !item.flags.has(Flags::PRIVATE | Flags::GUARDED) {
            return true;
        }
        let mut around = self.facts.scopes_from(self.facts.uses[id].scope).filter(|(_, s)| s.kind == ScopeKind::Type);
        if item.flags.has(Flags::PRIVATE) {
            let own = self.facts.decl_with_stable(item.symbol.stable).filter(|_| item.symbol.file == self.file);
            return own.is_some_and(|own| around.any(|(_, s)| s.span.contains(self.facts.decls[own].span)));
        }
        let name = self.name_of(id);
        around.any(|(_, s)| {
            self.type_at(self.file, s.container).is_some_and(|ty| dispatch.members(&ty, name) == member)
        })
    }
    /// The package that words before a dot spell, if nothing here has the name of one of them.
    fn kt_space(&self, of: TermId) -> Option<TypePath> {
        let Term::Name(id) = self.facts.terms[of] else { return None };
        let around = match self.facts.uses[id].place {
            Place::Bare => ROOT_PATH,
            Place::Member(of) => self.kt_space(of)?,
            _ => return None,
        };
        (!self.resolve(id).is_found()).then(|| path_of(around, self.name_of(id)))
    }
    pub(crate) fn kotlin_pick(&self, id: UseId, found: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        let dispatch = Dispatch(self, each.usage, self.file);
        if let (Place::Member(of), Usage::Type) = (each.place, each.usage) {
            return self.kotlin_key(id, self.name_of(id), of);
        }
        if let (Place::Argument(call), false) = (each.place, found.is_found()) {
            let Term::Call { callee, .. } = self.facts.terms[call] else { return found };
            return self.kt_label(callee, self.name_of(id)).unwrap_or(found);
        }
        if let Place::Member(of) = each.place {
            let found = if found.is_missing() || dispatch.rejects(id, found) {
                let receiver = self.eval(self.own(of));
                let name = self.name_of(id);
                let mut extended = dispatch.extension(id, &receiver, name, Fit::Yes);
                if extended == MISSING && matches!(receiver, Ty::Pointer(_)) {
                    extended = dispatch.members(&receiver.clone().dereferenced(), name);
                }
                if matches!(extended, MISSING | OPEN) {
                    let space = self.kt_space(of).map(|space| self.kt_named(self.kt_key(space), name, each.usage, self.file));
                    extended = space.filter(|found| *found != MISSING).unwrap_or(extended);
                }
                if matches!(extended, MISSING | OPEN) && matches!(each.usage, Usage::Call(_)) {
                    extended = self.kt_handed(id, name).unwrap_or(extended);
                }
                extended
            } else {
                found
            };
            return dispatch.pick_call(id, found);
        }
        if each.place != Place::Bare {
            return found;
        }
        if matches!(each.lexical, Lexical::Unsure) {
            return OPEN;
        }
        let name = self.name_of(id);
        let mut found = found;
        // A platform overlay can repeat a classifier. Only inside its own body
        // is the name unambiguous, and a method or factory can still win a call.
        if found == MANY && matches!(each.usage, Usage::Type | Usage::Call(_)) {
            let enclosing = self.facts.scopes_from(each.scope).filter_map(|(_, scope)| scope.decl);
            if let Some(class) = enclosing.into_iter().find(|&id| {
                let decl = &self.facts.decls[id];
                decl.kind == DeclKind::Class && self.facts.name(decl.name) == name
            }) {
                let key = self.kt_key(self.facts.decls[class].container);
                let rivals = self.jvm_named(key, each.usage.meaning(self.rules), name, self.file);
                if !rivals.is_open && rivals.found.len() > 1 && rivals.found.iter().all(|hit| hit.kind == DeclKind::Class) {
                    found = self.declared(class);
                }
            }
        }
        let value = matches!(each.usage, Usage::Read | Usage::Write | Usage::Call(_));
        if value {
            found = self.implicit(id, &dispatch, name, found);
        }
        // Where nothing that an import names takes the arguments, a function of the package can.
        if matches!(found, Resolution::External | UNREAD)
            && matches!((each.usage, each.lexical), (Usage::Call(_), Lexical::Import(_)))
        {
            let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
            let own = self.kt_named(self.kt_key(package), name, each.usage, self.file);
            let is_function = self.item_behind(own).is_none_or(|item| item.kind == DeclKind::Function);
            if own.is_found() && is_function {
                return dispatch.behind_import(id, own);
            }
        }
        // A variable holding a callable reference invokes it directly. The
        // member named by ::read need not itself return a function.
        if let (Usage::Call(_), Resolution::Local(local)) = (each.usage, found) {
            if let Typing::Value(value) = self.facts.decls[local].typing {
                if let Term::Name(at) = self.facts.terms[value] {
                    if self.facts.uses[at].usage == Usage::ElementName {
                        return found;
                    }
                }
            }
            let ty = self.type_of(found);
            if !matches!(ty, Ty::Function(..)) && !dispatch.members(&ty, Name::new("invoke")).is_found() {
                let mut doubt = MISSING;
                for (_, scope) in self.facts.scopes_from(each.scope) {
                    let Some(Opening::MembersOf(term)) = scope.opening else { continue };
                    if scope.kind == ScopeKind::Namespace {
                        break;
                    }
                    let member = dispatch.in_scope(&self.eval(self.own(term)), id);
                    if member == OPEN || member == HIDDEN && doubt == MISSING {
                        doubt = member;
                    }
                    if member.is_found() {
                        found = self.unless(doubt, member);
                        break;
                    }
                }
            }
        }
        let found = dispatch.pick_call(id, found);
        if each.usage == Usage::ElementName && self.facts.scopes[each.scope].is_discarded {
            if matches!(found, Resolution::Local(_)) {
                return found;
            }
            let owner = self.facts.scopes_from(each.scope).find_map(|(_, scope)| scope.decl);
            if let Some(owner) = owner.filter(|&d| self.facts.name(self.facts.decls[d].name) == name) {
                return self.declared(owner);
            }
            // With no visible source declaration, [Facade.method] can name
            // this file's generated class. Its explicit JVM name stays fixed.
            if found.is_missing() && self.facts.exports.iter().any(|(_, export)| export.name == Some(each.name)) {
                return Resolution::External;
            }
        }
        // A lambda can hide a nonlocal with an implicit receiver. An ordinary
        // captured local remains in lexical scope. Implicit `it` is different.
        let found = match each.lexical {
            Lexical::Local(local)
                if found == OPEN && name != Name::new("it") && self.facts.decls[local].flags.has(Flags::LOCAL) =>
            {
                self.declared(local)
            }
            _ => found,
        };
        if let Resolution::Local(id) = found {
            let local = &self.facts.decls[id];
            if matches!(each.usage, Usage::Call(_)) && local.kind == DeclKind::Variable {
                let ty = self.type_of(found);
                let callable = matches!(ty, Ty::Function(..)) || dispatch.members(&ty, Name::new("invoke")).is_found();
                if !callable {
                    // The imported parameter type may implement invoke in a library.
                    if self.reader.is_trusting && local.flags.has(Flags::PARAMETER) && dispatch.kind(&ty).is_none() {
                        if let Typing::Written(term) = local.typing {
                            if let Term::Name(at) = self.facts.terms[term] {
                                if matches!(self.facts.uses[at].lexical, Lexical::Import(_)) && self.resolve(at) == Resolution::External {
                                    return found;
                                }
                            }
                        }
                    }
                    return OPEN;
                }
            }
        }
        let text = self.facts.text(each.name);
        if text == "this" {
            for (_, scope) in self.facts.scopes_from(each.scope) {
                if scope.kind == ScopeKind::Type {
                    return scope.decl.map_or(OPEN, |id| self.declared(id));
                }
                if scope.kind == ScopeKind::Function && scope.unnamed == Unnamed::Lambda {
                    let Some(Opening::MembersOf(receiver)) = scope.opening else {
                        return OPEN;
                    };
                    if matches!(self.eval(self.own(receiver)), Ty::Plain) {
                        continue;
                    }
                    return OPEN;
                }
                if scope.kind == ScopeKind::Function
                    && scope.decl.is_some_and(|id| self.facts.decls[id].flags.has(Flags::EXTENSION))
                {
                    return OPEN;
                }
            }
            return OPEN;
        }
        if text == "it" && !matches!(found, Resolution::Local(_)) {
            return OPEN;
        }
        found
    }
}

fn defaults() -> &'static [Star] {
    static DEFAULTS: std::sync::LazyLock<[Star; 10]> = std::sync::LazyLock::new(|| {
        [
            "kotlin",
            "kotlin.annotation",
            "kotlin.collections",
            "kotlin.comparisons",
            "kotlin.io",
            "kotlin.ranges",
            "kotlin.sequences",
            "kotlin.text",
            "java.lang",
            "kotlin.jvm",
        ]
        .map(|package| Star { path: package_path(package), class: false })
    });
    DEFAULTS.as_slice()
}
