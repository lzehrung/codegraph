//! Kotlin's file scope: one explicit binding, the package, then star and default
//! imports. Each step asks only for the spelling in question, even for a star.
use crate::engine::facts::flags::jvm as marks;
use super::calls::tagged;
use super::jvm::{HIDDEN, MANY, MISSING, OPEN, UNREAD};
use super::collections::Collections;
use super::overloads::Fit;
use super::search::{Ask, Said};
use super::*;
use crate::engine::facts::{jvm::package_path, path_of, Language, Unnamed, ROOT_PATH};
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
        let signature = self.facts.language == Language::Java && !at.is_own();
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
        if found == MISSING { self.answer(self.jvm_absent(path), MISSING) } else { found }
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
                && self.reader.language(file) == Some(Language::Java)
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
        // A file that nobody could read can have the `actual` of a nearer source set.
        let is_nearer = |(file, _): (&str, Language)| {
            distance(self.reader.path_of(from), file, false).is_some_and(|rank| best.is_none_or(|(near, _)| rank < near))
        };
        let is_open = tied || foreign || self.reader.unread(self.unit).any(is_nearer);
        hits.is_open |= is_open && !self.reader.is_trusting;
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

    /// What a receiver, a type or the file around a name has under it.
    pub(crate) fn kotlin_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        let is_value = matches!(ask.usage, Usage::Read | Usage::Write | Usage::Call(_));
        match (ask.id, ask.scope) {
            (Some(id), Some(kind)) if is_value && kind != ScopeKind::Namespace => self.kt_around(id, ask.name, kind, of),
            _ => self.kotlin_member(of, ask.name, ask.usage, ask.file).into(),
        }
    }
    /// What an implicit receiver has for a value or a call: a member, then an extension that is visible here, and in the
    /// body of a class what the companions of the classes above it have.
    fn kt_around(&self, id: UseId, name: Name, kind: ScopeKind, of: &Ty<'g>) -> Said {
        let each = &self.facts.uses[id];
        let dispatch = Dispatch(self, each.usage, self.file);
        // This says nothing about the receiver, so that nobody takes one of unknown type for a doubt.
        if self.kt_is_nearer(id, name) {
            return Said::Missed(Reason::UnknownName);
        }
        if let Ty::Parameter { symbol, constraint, .. } = of {
            // An unconstrained type parameter only supplies the members of Any.
            let is_free = matches!(**constraint, Ty::Unknown)
                && self.item_of(*symbol).is_some_and(|item| item.typing == Typing::Unknown);
            if is_free && !super::jvm_platform::among(name, "toString equals hashCode") {
                return Said::No;
            }
        }
        let ty = self.seen_from(each.scope, of.clone());
        // `is Closeable -> close()` has the members of a type that nobody has read.
        let is_foreign = kind == ScopeKind::Block && ty.clone().unapplied().thing().is_none();
        match ty {
            Ty::Unknown if !is_foreign => return Said::Unread(Reason::UnknownReceiver),
            Ty::Unknown => return Said::Outside(Some(Reason::MayBeHidden)),
            Ty::Plain => return Said::No,
            // A nested class sees no object of the class around it, only what stands behind its name.
            Ty::TypeName(_) => return self.kotlin_member(&ty, name, each.usage, self.file).into(),
            _ if platform::owns(&ty, name, each.usage) => return Said::Given,
            _ => {}
        }
        let member = || match dispatch.in_scope(&ty, id) {
            found if matches!(found, MISSING | OPEN | HIDDEN) => found.into(),
            found if kind != ScopeKind::Type && !self.kt_reaches(id, &dispatch, found) => Said::No,
            found if !dispatch.rejects(id, found) => Said::Here(found),
            found if dispatch.may_be_called(id, found) => Said::Unread(Reason::Unsupported),
            _ => Said::No,
        };
        // A smart cast adds members of a more specific receiver. When that type is
        // unread, a property from the original receiver is not a reliable substitute.
        let is_guess = self.reader.is_trusting && !matches!(each.usage, Usage::Call(_));
        self.nearest((0..4).map(|place| match place {
            0 => member(),
            1 if is_foreign && is_guess => Said::Here(OPEN),
            1 if is_foreign => Said::Outside(Some(Reason::MayBeHidden)),
            2 => dispatch.extension(id, &ty, name, Fit::Yes).into(),
            3 if kind == ScopeKind::Type => dispatch.above_companions(&ty, name),
            _ => Said::No,
        }))
    }
    /// Whether a name means what a function around it declares, whatever the receivers in between have. A variable that
    /// no call can run leaves a call to them. No receiver has a `this`.
    fn kt_is_nearer(&self, id: UseId, name: Name) -> bool {
        if name == Name::new("this") {
            return true;
        }
        let Use { lexical: Lexical::Local(decl), usage, .. } = self.facts.uses[id] else { return false };
        let local = &self.facts.decls[decl];
        let is_local = local.flags.has(Flags::LOCAL) && !local.flags.has(Flags::EXTENSION);
        let is_run = || local.kind != DeclKind::Variable || self.kt_is_reference(local) || self.kt_is_callable(decl);
        is_local && name != Name::new("it") && (!matches!(usage, Usage::Call(_)) || is_run())
    }
    /// Whether a variable holds a callable reference, which a call invokes directly. The
    /// member named by ::read need not itself return a function.
    fn kt_is_reference(&self, local: &Decl) -> bool {
        let Typing::Value(value) = local.typing else { return false };
        matches!(self.facts.terms[value], Term::Name(at) if self.facts.uses[at].usage == Usage::ElementName)
    }
    fn kt_is_callable(&self, local: DeclId) -> bool {
        let ty = self.type_of(self.declared(local));
        let runs = |ty| Dispatch(self, Usage::Call(None), self.file).members(ty, Name::new("invoke")).is_found();
        matches!(ty, Ty::Function(..)) || runs(&ty)
    }
    /// What a file calls something: its own package first, then every `import *`, then what each file gets.
    fn kt_in_file(&self, key: ThingKey, name: Name, usage: Usage, from: FileId) -> Said {
        // Functions of several packages overload each other, so an unread one leaves open which of them runs.
        let is_function = matches!(usage, Usage::Call(_) | Usage::ElementName) && !self.reader.is_trusting;
        let brought = |stars: &[Star]| {
            let found = |star: &Star| self.kt_lookup(self.kt_key(star.path), name, usage, from, star.class);
            let mut unread = None;
            let all = self.equals(stars.iter().map(|star| match Said::from(found(star)) {
                Said::Unread(why) if is_function => Said::Unread(*unread.get_or_insert(why)),
                said => said,
            }));
            unread.map_or(all, Said::Unread)
        };
        self.nearest((0..4).map(|place| match place {
            0 => self.kt_named(key, name, usage, from).into(),
            1 if from == self.file => brought(self.memory.jvm.stars.get_or_init(|| self.kt_stars(from))),
            1 => brought(&self.kt_stars(from)),
            2 => brought(defaults()),
            _ if usage == Usage::Type && platform::known(name) => Said::Given,
            _ => Said::No,
        }))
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
        let Some(symbol) = symbol else { return self.answer(self.kt_in_file(key, name, usage, from), MISSING) };
        let own = self.kt_named(key, name, usage, from);
        if own == MISSING && matches!(usage, Usage::Type | Usage::ElementName) {
            if let Some(item) = self.item_of(symbol).filter(|it| it.flags.has(Flags::STATIC)) {
                let nested = path_of(item.path, Name::new("Companion"));
                return self.nested_key(item, nested).map_or(MISSING, |key| self.kt_named(key, name, usage, from));
            }
        }
        own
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

    /// The extension that a name can mean in a lambda whose receiver nobody knows, if it has no other receiver.
    fn kt_unknown_receiver(&self, id: UseId, dispatch: &Dispatch<'_, 'g>) -> Option<Resolution> {
        let around = self.facts.openings(id).take_while(|(kind, _)| *kind != ScopeKind::Namespace);
        // Of a type with arguments, or of one from outside, it is at least known that it is no type of ours.
        let is_unknown = |ty: Ty| match ty {
            Ty::Unknown => self.reader.is_trusting,
            ty => matches!(ty.unapplied(), Ty::Unknown | Ty::Outside(Origin::Unread)),
        };
        let mut types = around.filter_map(|(_, opening)| match opening {
            Opening::MembersOf(term) => Some(self.seen_from(self.facts.uses[id].scope, self.eval(self.own(term)))),
            _ => None,
        });
        types.any(is_unknown).then(|| dispatch.extension(id, &Ty::Unknown, self.name_of(id), Fit::Unknown))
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
        if value && matches!(found, Resolution::Unresolved(_)) {
            let extended = self.kt_unknown_receiver(id, &dispatch).filter(|found| found.is_found());
            // What the search has met on its way stays in doubt.
            found = match (found, extended) {
                (HIDDEN, Some(extended)) => self.unless_hidden(extended),
                (Resolution::Unresolved(Reason::UnknownReceiver), Some(_)) if !self.reader.is_trusting => found,
                (_, extended) => extended.unwrap_or(found),
            };
        }
        // Where nothing that an import names takes the arguments, a function of the package can.
        if matches!(found, Resolution::External | UNREAD)
            && matches!((each.usage, each.lexical), (Usage::Call(_), Lexical::Import(_)))
        {
            let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
            let own = self.kt_named(self.kt_key(package), name, each.usage, self.file);
            let is_function = self.item_behind(own).is_none_or(|item| item.kind == DeclKind::Function);
            if own.is_found() && is_function {
                return dispatch.behind_import(id, own, found);
            }
        }
        if let (Usage::Call(_), Resolution::Local(local)) = (each.usage, found) {
            let decl = &self.facts.decls[local];
            if self.kt_is_reference(decl) {
                return found;
            }
            // No call runs this variable, so the receivers around its function count as well.
            if decl.kind == DeclKind::Variable && !self.kt_is_callable(local) {
                let around = self.facts.scopes_from(decl.scope);
                let around = around.filter_map(|(_, scope)| Some((scope.kind, scope.opening?)));
                let around = around.take_while(|(kind, _)| *kind != ScopeKind::Namespace);
                let said = self.nearest(around.map(|(kind, opening)| match opening {
                    Opening::MembersOf(term) => self.kt_around(id, name, kind, &self.eval(self.own(term))),
                    _ => Said::No,
                }));
                let member = self.answer(said, MISSING);
                found = if member.is_found() { member } else { found };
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
                if !self.kt_is_callable(id) {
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
