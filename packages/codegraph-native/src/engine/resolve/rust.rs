//! Import paths are resolved from the importing file, including each step through a re-export.
//! The same table reads (even a miss) make adding or losing a module invalidate the answer.

mod holders;

use std::cell::LazyCell;

use super::*;
use crate::engine::facts::{Builder, Decl, DeclKind, Language, ROOT_PATH};
use crate::engine::name::HashedSet;
use crate::engine::rules::ModuleName;
use crate::engine::tables::{directory_of, join, Clause, Key, Manifest, Stars};

/// Read the target rows prepared by the manifest resolver, not the TOML again.
pub(crate) fn targets(directory: &str, text: &str) -> Manifest {
    let rows = text.lines().filter_map(|line| {
        let (name, relative) = line.split_once('\t')?;
        Some((Name::new(name), join(directory, relative).into()))
    });
    Manifest::Targets(rows.collect())
}

const MISSING: Resolution = Resolution::Unresolved(Reason::MissingModule);
const UNKNOWN: Resolution = Resolution::Unresolved(Reason::UnknownName);
const CYCLE: Resolution = Resolution::Unresolved(Reason::TooFar);

#[derive(Default)]
pub(crate) struct Memory {
    names: RefCell<HashedMap<(FileId, Name, Meaning), Resolution>>,
    roots: RefCell<HashedMap<FileId, Option<FileId>>>,
    stars: OnceCell<HashedMap<ScopeId, Vec<ImportId>>>,
    imported_traits: OnceCell<HashedSet<(ScopeId, Symbol)>>,
    implementations: RefCell<HashedMap<ThingKey, Rc<[ThingKey]>>>,
}

pub(crate) fn module_name(path: &str) -> Option<ModuleName<'_>> {
    let (directory, stem) = path.strip_suffix(".rs")?.rsplit_once('/')?;
    let (directory, name) = if stem == "mod" { directory.rsplit_once('/')? } else { (directory, stem) };
    Some(ModuleName { directory, name, rank: 0, relative: true })
}

fn relative(name: Name) -> bool {
    name == Name::new("self") || name == Name::new("super") || name == Name::new("crate")
}

fn module(file: FileId) -> Resolution {
    Resolution::Module(Module::File(file))
}

fn unique(mut entries: impl Iterator<Item = Resolution>) -> Resolution {
    let Some(first) = entries.next() else { return UNKNOWN };
    if entries.all(|other| other == first) { first } else { Resolution::Ambiguous(Reason::SeveralMembers) }
}

/// A binding cannot take the name of a visible constant, static or constructor.
/// Read the current generation at preview time: the new spelling need never
/// have appeared in the file whose binding is being renamed.
pub(crate) fn pattern_taken<'g>(
    file: FileId,
    scope: ScopeId,
    name: Name,
    capital: bool,
    reader: Reader<'g>,
    load: impl Fn(FileId) -> Option<&'g FileFacts>,
) -> bool {
    let Some(facts) = load(file) else { return true };
    let r = LazyCell::new(|| Resolver::new(file, facts, reader));
    let mut pending = Vec::new();
    for (id, each) in facts.scopes_from(scope) {
        if matches!(each.opening, Some(Opening::Unsaid)) { return true; }
        if let Some(stars) = r.stars().get(&id) {
            pending.extend(stars.iter().map(|&star| r.rust_path(file, &facts.imports[star].from)));
        }
        if matches!(each.kind, ScopeKind::Module | ScopeKind::Namespace) {
            break;
        }
    }
    let mut seen = HashedSet::default();
    let blocks = |decl: &Decl| {
        decl.flags.has(Flags::STATIC) || decl.kind == DeclKind::Class && decl.meaning.overlaps(Meaning::VALUE)
    };
    while let Some(owner) = pending.pop() {
        if !seen.insert(owner) { continue; }
        let (source, parent) = match owner {
            Resolution::Module(Module::File(source)) => (source, None),
            Resolution::Target(symbol) => (symbol.file, Some(symbol.stable)),
            Resolution::Local(id) => (file, Some(facts.decls[id].stable)),
            Resolution::Unresolved(Reason::UnknownName | Reason::MissingModule) | Resolution::External => {
                if capital { return true; }
                continue;
            }
            _ => return true,
        };
        let Some(other) = load(source) else { return true };
        let parent = parent.and_then(|stable| other.decl_with_stable(stable));
        let path = parent.map_or(ROOT_PATH, |id| other.decls[id].path);
        if other.declared_in(path, name).any(|id| blocks(&other.decls[id])) { return true; }
        for (_, import) in other.imports.iter() {
            let here = match parent {
                Some(id) => other.scopes[import.scope].decl == Some(id),
                None => import.scope == Builder::module_scope(),
            };
            if !here { continue; }
            if import.kind == ImportKind::Star {
                pending.push(r.rust_path(source, &import.from));
            } else if import.local.is_some_and(|id| other.name(id) == name) {
                let found = r.rust_taken(source, &import.from, import.kind.shared(other));
                if matches!(found, Resolution::Module(_)) { continue; }
                let Some(item) = r.item_behind(found) else { return true };
                let Some(imported) = load(item.symbol.file) else { return true };
                let Some(id) = imported.decl_with_stable(item.symbol.stable) else { return true };
                if blocks(&imported.decls[id]) { return true; }
            }
        }
    }
    false
}

impl<'g> Resolver<'g> {
    fn rust_file(&self, path: &str) -> Option<FileId> {
        let (file, language) = self.reader.file_at(path)?;
        // A case-folded disk key alone cannot prove the spelling used by a mod item.
        (language == Some(Language::Rust) && self.reader.path_of(file) == path).then_some(file)
    }

    fn cargo(&self, file: FileId) -> Option<&'g [(Name, Box<str>)]> {
        let dir = directory_of(self.reader.path_of(file))?;
        let dirs = self.reader.rules().upwards(dir);
        match dirs.filter_map(|dir| self.reader.manifest(&format!("{dir}/Cargo.toml"))).next()? {
            Manifest::Targets(items) => Some(items),
            _ => None,
        }
    }

    fn sources(&self, dir: &str, source: &str) -> impl Iterator<Item = FileId> + use<'g> {
        let key = Key::Source(self.reader.rules().key(dir), Name::new(source));
        self.reader.rows(key).map(|(file, _)| file)
    }

    // A path attribute is relative to the declaring file's directory, not
    // necessarily the directory containing the child. Every miss is a read.
    fn path_owners<'a>(&'a self, path: &'a str) -> impl Iterator<Item = FileId> + use<'a, 'g> {
        let dir = directory_of(path).unwrap_or_default();
        self.reader.rules().upwards(dir).flat_map(move |dir| self.sources(dir, &path[dir.len() + 1..]))
    }

    fn rust_root(&self, file: FileId) -> Option<FileId> {
        let roots = &self.memory.rust.roots;
        if let Some(known) = roots.borrow().get(&file) {
            return *known;
        }
        roots.borrow_mut().insert(file, None);
        let path = self.reader.path_of(file);
        let (dir, stem) = path.rsplit_once('/')?;
        let items = self.cargo(file).unwrap_or_default();
        let targets = items.iter().filter(|(name, _)| *name == Name::new(""));
        let target = targets.clone().any(|(_, target)| target.as_ref() == path);
        let standalone = ["/tests", "/benches", "/examples", "/src/bin"].iter().any(|group| dir.ends_with(group));
        let found = if target || matches!(stem, "lib.rs" | "main.rs" | "build.rs") {
            Some(file)
        } else if let Some(parent) = self.path_owners(path).next() {
            let common = self.bounded(None, || self.rust_root(parent));
            common.filter(|&root| {
                let Some(module) = module_name(path) else { return false };
                let conflicting = self.sources(module.directory, module.name).any(|file| {
                    let source = self.reader.path_of(file);
                    file != root && (source.ends_with("/main.rs") || source.ends_with("/lib.rs"))
                });
                !conflicting && self.path_owners(path).all(|other| {
                    other == parent || self.bounded(None, || self.rust_root(other)) == common
                })
            })
        } else if standalone {
            let automatic = items.iter().any(|(name, target)| *name == Name::new("*") && target.as_ref() == dir);
            let attached = || self.sources(dir, stem.trim_end_matches(".rs")).any(|owner| owner != file);
            if automatic && !attached() {
                Some(file)
            } else {
                let mut same_dir = targets.filter(|(_, target)| directory_of(target) == Some(dir));
                let first = same_dir.next().and_then(|(_, path)| self.rust_file(path));
                first.filter(|_| same_dir.next().is_none())
            }
        } else {
            // A library and a binary can live in one directory. Only the
            // target declaring this subtree can supply its crate and super.
            self.reader.rules().upwards(dir).find_map(|each| {
                let declared = targets.clone().filter(|(_, path)| directory_of(path) == Some(each));
                let mut roots: Vec<_> = declared.filter_map(|(_, path)| self.rust_file(path)).collect();
                // A declared root missing from the index can still exist on disk.
                // Only an unconfigured project can infer a library from the directory.
                if roots.is_empty() && items.is_empty() {
                    roots.extend(self.rust_file(&format!("{each}/lib.rs")));
                }
                if let Some(main) = self.rust_file(&format!("{each}/main.rs")) {
                    if !roots.contains(&main) { roots.push(main); }
                }
                if roots.len() < 2 { return roots.first().copied(); }
                let relative = &path[each.len() + 1..];
                let first = relative.split('/').next()?.trim_end_matches(".rs");
                let includes = |root, source| self.sources(each, source).any(|file| file == root);
                roots.retain(|&root| includes(root, first) || includes(root, relative));
                (roots.len() == 1).then(|| roots[0])
            })
        };
        roots.borrow_mut().insert(file, found);
        found
    }

    fn rust_parent(&self, file: FileId) -> Option<FileId> {
        let path = self.reader.path_of(file);
        let root = self.rust_root(file)?;
        let dir = module_name(path)?.directory;
        let conventional = || {
            if directory_of(self.reader.path_of(root)) == Some(dir) {
                return (file != root).then_some(root);
            }
            match (self.rust_file(&format!("{dir}.rs")), self.rust_file(&format!("{dir}/mod.rs"))) {
                (Some(parent), None) | (None, Some(parent)) => Some(parent),
                _ => None,
            }
        };
        let mut owners = self.path_owners(path);
        let Some(parent) = owners.next() else { return conventional() };
        if owners.any(|other| other != parent) { return None; }
        if let Some(other) = conventional().filter(|other| *other != parent) {
            let source = module_name(path)?.name;
            let directory = directory_of(self.reader.path_of(other))?;
            if self.sources(directory, source).any(|f| f == other) { return None; }
        }
        Some(parent)
    }

    fn rust_child(&self, file: FileId, child: &str) -> Resolution {
        let path = self.reader.path_of(file);
        if child.ends_with(".rs") {
            let Some(dir) = directory_of(path) else { return MISSING };
            if child.split('/').any(|part| matches!(part, "" | "." | "..")) { return MISSING; }
            return self.rust_file(&format!("{dir}/{child}")).map_or(MISSING, module);
        }
        let root = self.rust_root(file);
        // A detached sibling does not own the crate's modules. Otherwise
        // its reads would appear in their complete reference lists.
        let standalone = root.is_none() && self.cargo(file).is_none();
        let mut dir = if path.ends_with("/mod.rs") || root == Some(file) || standalone {
            directory_of(path).unwrap_or_default().to_owned()
        } else {
            path.trim_end_matches(".rs").to_owned()
        };
        let (prefix, last) = child.rsplit_once("::").unwrap_or(("", child));
        for word in prefix.split("::").filter(|word| !word.is_empty()) {
            dir.push('/');
            dir.push_str(word);
        }
        let flat = self.rust_file(&format!("{dir}/{last}.rs"));
        let nested = self.rust_file(&format!("{dir}/{last}/mod.rs"));
        match (flat, nested) {
            (Some(only), None) | (None, Some(only)) => module(only),
            _ => MISSING,
        }
    }

    fn crate_name(&self, file: FileId, name: Name) -> Resolution {
        if name == Name::new("self") {
            return module(file);
        }
        if name == Name::new("crate") {
            return self.rust_root(file).map_or(MISSING, module);
        }
        if name == Name::new("super") {
            return self.rust_parent(file).map_or(MISSING, module);
        }
        let items = self.cargo(file).unwrap_or_default();
        let paths = items.iter().filter(|(each, _)| *each == name);
        let roots = paths.filter_map(|(_, path)| {
            let own = items.iter().any(|(name, root)| *name == Name::new("") && root == path);
            if own {
                let source = self.reader.path_of(file);
                let standalone = source.ends_with("/main.rs") || source.contains("/src/bin/")
                    || source.contains("/tests/") || source.contains("/examples/") || source.contains("/benches/");
                let binary = items.iter().any(|(name, target)| *name == Name::new("") && target.as_ref() == source);
                if !standalone && !binary { return None; }
            }
            Some(self.rust_file(path).map_or(MISSING, module))
        });
        unique(roots.filter(|root| *root != module(file)))
    }

    fn rust_path(&self, file: FileId, from: &str) -> Resolution {
        let mut words = from.split("::");
        let first = Name::new(words.next().unwrap());
        let mut at = self.crate_name(file, first);
        if at == UNKNOWN {
            at = self.rust_outer(file, first, Usage::Type);
        }
        for word in words {
            at = self.rust_in(at, Name::new(word), Usage::Type);
        }
        at
    }

    fn rust_in(&self, owner: Resolution, name: Name, usage: Usage) -> Resolution {
        match owner {
            Resolution::Module(Module::File(file)) => self.rust_outer(file, name, usage),
            Resolution::Target(_) => self.rust_member(&self.type_of(owner), name, usage, None),
            _ => MISSING,
        }
    }

    fn rust_taken(&self, file: FileId, from: &str, kind: ImportKind<Name>) -> Resolution {
        if matches!(kind, ImportKind::Whole | ImportKind::Effect) {
            return self.rust_child(file, from);
        }
        if let ImportKind::Named(name) = kind {
            if self.rust_standard(file, from, name) {
                return Resolution::External;
            }
            if from.is_empty() {
                let root = self.crate_name(file, name);
                return if root == UNKNOWN { self.rust_outer(file, name, Usage::Either) } else { root };
            }
            let owner = self.rust_path(file, from);
            if let Resolution::Module(Module::File(other)) = owner {
                // A private `use` can be imported by a descendant, not through a sibling facade.
                let private = || {
                    let unit = UnitId::file(other);
                    let imported = self.reader.bindings(unit, name).any(|i| matches!(i.kind, ImportKind::Named(_)));
                    let restricted = || Meaning::ANY.each().flat_map(|part| self.reader.names(unit, part, name).found)
                        .any(|d| d.flags.has(Flags::IMPLICIT_PRIVATE));
                    (imported || restricted()) && self.reader.export(other, name).next().is_none()
                };
                if other != file && private() && !self.descends_from(file, other) {
                    return MISSING;
                }
            }
            return self.rust_in(owner, name, Usage::Either);
        }
        self.rust_path(file, from)
    }

    fn descends_from(&self, mut file: FileId, ancestor: FileId) -> bool {
        let mut seen = HashedSet::default();
        while seen.len() < 64 && seen.insert(file) {
            let Some(parent) = self.rust_parent(file) else { return false };
            if parent == ancestor { return true; }
            file = parent;
        }
        false
    }

    pub(crate) fn rust_outer(&self, file: FileId, name: Name, usage: Usage) -> Resolution {
        if relative(name) {
            return self.crate_name(file, name);
        }
        let meaning = usage.meaning(self.rules);
        let cache = &self.memory.rust.names;
        if let Some(known) = cache.borrow().get(&(file, name, meaning)) {
            return *known;
        }
        cache.borrow_mut().insert((file, name, meaning), CYCLE);
        let answer = self.bounded(CYCLE, || {
            let unit = UnitId::file(file);
            // `mod parse; pub use parse::parse;` binds both a module and a function.
            // Asking for the path prefix must not enter the function's own import.
            if meaning == Meaning::TYPE {
                let modules = self.reader.bindings(unit, name).filter(|i| i.kind == ImportKind::Whole);
                let direct = unique(modules.map(|i| self.rust_child(file, &i.from)));
                if direct != UNKNOWN {
                    return direct;
                }
            }
            let own = meaning.each().flat_map(|part| self.reader.names(unit, part, name).found);
            let bound = self.reader.bindings(unit, name).map(|i| self.rust_taken(file, &i.from, i.kind));
            let bound = bound.filter(|found| match found {
                Resolution::Module(_) => meaning.overlaps(Meaning::TYPE),
                _ => self.item_behind(*found).is_none_or(|item| item.kind.meaning(self.rules).overlaps(meaning)),
            });
            let local = unique(own.map(|found| self.found(&found)).chain(bound));
            if local != UNKNOWN {
                return local;
            }
            let mut stars = self.reader.imports(file).filter(|i| i.file_scope && i.kind == ImportKind::Star).peekable();
            // A signature evaluated in another file uses the defining file's
            // prelude, never the caller's imports.
            if usage == Usage::Type && self.rust_prelude(name) && stars.peek().is_none() {
                return Resolution::External;
            }
            let all = stars.map(|i| self.rust_in(self.rust_path(file, &i.from), name, usage));
            unique(all.filter(|found| !found.is_missing()))
        });
        cache.borrow_mut().insert((file, name, meaning), answer);
        answer
    }

    fn stars(&self) -> &HashedMap<ScopeId, Vec<ImportId>> {
        self.memory.rust.stars.get_or_init(|| {
            let mut by_scope = HashedMap::<_, Vec<_>>::default();
            for (id, import) in self.facts.imports.iter().filter(|(_, i)| i.kind == ImportKind::Star) {
                by_scope.entry(import.scope).or_default().push(id);
            }
            by_scope
        })
    }

    pub(crate) fn rust_free(&self, id: UseId, name: Name, usage: Usage) -> Resolution {
        // The grammar calls `str` an identifier in `str::to_owned`.
        // A module of that name in a glob does not prove a reference.
        let primitive = usage == Usage::Type && matches!(self.facts.text(self.facts.uses[id].name),
            "str" | "bool" | "char" | "f32" | "f64" | "u8" | "u16" | "u32" | "u64" | "u128"
            | "usize" | "i8" | "i16" | "i32" | "i64" | "i128" | "isize");
        if primitive {
            return UNKNOWN;
        }
        let stars = self.stars();
        let mut inner = false;
        for (scope, each) in self.facts.scopes_from(self.facts.uses[id].scope) {
            if each.kind == ScopeKind::Namespace {
                inner = true;
                // If a relative binding disappeared, it cannot fall back to a different module.
                if name == Name::new("self") {
                    return UNKNOWN;
                }
                if let Some(id) = each.decl.filter(|_| name == Name::new("super")) {
                    let parent = self.facts.decls[id].scope;
                    if self.facts.scopes[parent].kind == ScopeKind::Namespace {
                        return UNKNOWN;
                    }
                }
            }
            if let Some(found) = self.rust_opened(scope, name) { return found; }
        }
        if inner && name == Name::new("super") {
            return module(self.file);
        }
        if relative(name) { return self.crate_name(self.file, name); }
        if usage == Usage::Qualifier {
            if let Some(root) = self.rust_root(self.file).filter(|root| *root != self.file) {
                let local = self.rust_outer(root, name, usage);
                if local != UNKNOWN {
                    return local;
                }
                let opened = self.reader.imports(root).filter(|import| import.kind == ImportKind::Effect);
                let named = opened.map(|i| self.rust_in(self.rust_child(root, &i.from), name, usage));
                return unique(named.filter(|result| *result != UNKNOWN));
            }
        }
        let named = self.crate_name(self.file, name);
        if named == UNKNOWN && self.rust_prelude(name) && stars.is_empty() {
            return Resolution::External;
        }
        named
    }

    pub(crate) fn rust_key(&self, name: Name, ty: TermId) -> Resolution {
        self.rust_member(&self.eval_value(self.own(ty)), name, Usage::Write, None)
    }

    /// Index by the written owner name, then require the same declaration. Never search by method name alone.
    fn rust_implementations(&self, key: ThingKey, owner: Symbol) -> Rc<[ThingKey]> {
        let blocks = &self.memory.rust.implementations;
        if let Some(known) = blocks.borrow().get(&key) {
            return known.clone();
        }
        let Some(item) = self.item_of(owner) else { return Rc::default() };
        blocks.borrow_mut().insert(key, Rc::default());
        let found: Rc<[_]> = self.reader.adding(item.name).filter_map(|(block, of)| {
            let (actual, _) = self.eval_value(of).thing()?;
            // Trait type arguments can select between distinct contracts, including blanket impls.
            let generic = self.reader.bases(block).any(|base| {
                base.kind == BaseKind::Implements && matches!(base.written.term(), Term::Applied { .. })
            });
            if generic {
                return None;
            }
            (actual == key).then_some(block)
        }).collect();
        blocks.borrow_mut().insert(key, found.clone());
        found
    }

    fn rust_dispatch(&self, at: Written<'g>, name: Name) -> Resolution {
        let Term::Dispatch(owner, value) = at.term() else { return UNKNOWN };
        let Some((contract, _)) = self.eval_value(at.at(owner)).thing() else { return UNKNOWN };
        let receiver = self.eval_value(at.at(value)).dereferenced().unapplied();
        let Some((key, Some(symbol))) = receiver.thing() else { return UNKNOWN };
        let blocks = self.rust_implementations(key, symbol);
        let implements = |block: &&ThingKey| self.reader.bases(**block).any(|base| {
            base.kind == BaseKind::Implements && self.eval_value(base.written).thing().is_some_and(|(k, _)| k == contract)
        });
        let methods = blocks.iter().filter(implements).flat_map(|block| self.reader.members(*block, Meaning::VALUE, name).found);
        unique(methods.map(|found| self.found(&found)))
    }

    fn visible_trait(&self, scope: ScopeId, symbol: Symbol) -> bool {
        let Some(item) = self.item_of(symbol) else { return false };
        if item.kind != DeclKind::Interface { return false; }
        let here = (symbol.file == self.file).then(|| self.facts.decl_with_stable(symbol.stable)).flatten();
        let imported = self.memory.rust.imported_traits.get_or_init(|| {
            self.facts.imports.iter().filter_map(|(_, import)| {
                if !matches!(import.kind, ImportKind::Named(_) | ImportKind::Namespace) { return None; }
                let found = self.rust_taken(self.file, &import.from, import.kind.shared(self.facts));
                let item = self.item_behind(found)?;
                (item.kind == DeclKind::Interface).then_some((import.scope, item.symbol))
            }).collect()
        });
        self.facts.scopes_from(scope).any(|(id, _)| {
            if here.is_some_and(|decl| self.facts.decls[decl].scope == id) || imported.contains(&(id, symbol)) {
                return true;
            }
            self.rust_opened(id, item.name) == Some(Resolution::Target(symbol))
        })
    }

    pub(crate) fn rust_member(&self, ty: &Ty<'g>, name: Name, usage: Usage, scope: Option<ScopeId>) -> Resolution {
        if let Ty::Dispatch(at) = ty {
            return self.bounded(CYCLE, || self.rust_dispatch(*at, name));
        }
        let by_type = matches!(ty, Ty::TypeName(_));
        let ty = ty.clone().value().dereferenced().unapplied();
        // Iterator methods on a written standard sequence are not calls on a
        // project trait just because the two methods share a spelling.
        if matches!(ty, Ty::Sequence(_)) && name == Name::new("find") && matches!(usage, Usage::Call(_)) {
            return Resolution::External;
        }
        if let Ty::Module(Module::File(file)) = &ty {
            return self.rust_outer(*file, name, usage);
        }
        let Some((key, Some(symbol))) = ty.thing() else { return Resolution::Unresolved(Reason::UnknownReceiver) };
        let called = matches!(usage, Usage::Call(_));
        let namespace = matches!(ty, Ty::Named { kind: DeclKind::Namespace, .. });
        let candidates = |block| {
            let members = Meaning::ANY.each().flat_map(move |part| self.reader.members(block, part, name).found);
            let fits = move |m: &Found| {
                if by_type && usage != Usage::Write && m.flags.has(Flags::STRUCTURAL) { return false; }
                // `Self::Output` names the associated type on the trait, not the
                // alias in an implementation that supplies its value.
                if block != key && m.kind == DeclKind::Type {
                    return false;
                }
                if namespace || by_type || usage == Usage::Either {
                    return true;
                }
                if called {
                    return m.flags.has(Flags::METHOD);
                }
                m.kind == DeclKind::Variable && !m.flags.has(Flags::STATIC)
            };
            members.filter(fits).map(|found| self.found(&found))
        };
        let direct = unique(candidates(key));
        if namespace && direct == UNKNOWN {
            return self.bounded(CYCLE, || {
                let Some(item) = self.item_of(symbol) else { return UNKNOWN };
                let path = crate::engine::facts::path_of(item.path, name);
                let Some(named) = self.type_key(symbol.file, path) else { return UNKNOWN };
                let forwards = |key| self.reader.bases(key).filter_map(|base| match (base.kind, base.written.term()) {
                    (BaseKind::Forwards, Term::Loaded(id)) => Some(self.rust_import(base.written, id, usage)),
                    _ => None,
                });
                let explicit = unique(forwards(named));
                if explicit != UNKNOWN { return explicit; }
                let opened = forwards(key).map(|source| self.rust_in(source, name, usage));
                unique(opened.filter(|found| !found.is_missing()))
            });
        }
        if direct != UNKNOWN || namespace || usage == Usage::Write {
            return direct;
        }
        self.bounded(CYCLE, || {
            let blocks = self.rust_implementations(key, symbol);
            // Inherent items take precedence over trait methods on the same receiver.
            let inherent = blocks.iter().copied().filter(|block| {
                !self.reader.bases(*block).any(|base| base.kind == BaseKind::Implements)
            });
            let direct = unique(inherent.flat_map(candidates));
            if direct != UNKNOWN { return direct; }
            let Some(scope) = scope else { return UNKNOWN };
            let visible = blocks.iter().filter_map(|&block| {
                let base = self.reader.bases(block).find(|base| base.kind == BaseKind::Implements)?;
                let (contract, symbol) = self.eval_value(base.written).thing()?;
                if !self.visible_trait(scope, symbol?) { return None; }
                let own = unique(candidates(block));
                let found = if own == UNKNOWN { unique(candidates(contract)) } else { own };
                (found != UNKNOWN).then_some(found)
            });
            unique(visible)
        })
    }

    pub(crate) fn rust_import(&self, at: Written<'g>, id: ImportId, _: Usage) -> Resolution {
        let (from, kind, _) = at.import(id);
        self.rust_taken(at.file(), from, kind)
    }

    pub(crate) fn rust_glob(&self, id: ImportId, name: Name) -> Option<Resolution> {
        self.rust_opened(self.facts.imports[id].scope, name)
    }

    fn rust_opened(&self, scope: ScopeId, name: Name) -> Option<Resolution> {
        if relative(name) { return None; }
        let imports = self.stars().get(&scope)?;
        let opened = imports.iter().map(|&id| {
            let path = self.rust_path(self.file, &self.facts.imports[id].from);
            self.rust_in(path, name, Usage::Either)
        });
        let found = unique(opened.filter(|found| !found.is_missing()));
        (found != UNKNOWN).then_some(found)
    }

    pub(crate) fn rust_target(&self, id: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        let child = id.is_some_and(|id| matches!(self.facts.imports[id].kind, ImportKind::Whole | ImportKind::Effect));
        let imported = || id.map_or(UNKNOWN, |id| self.rust_import(self.own(TermId::new(0)), id, Usage::Either));
        let target = if from.is_empty() || child {
            imported()
        } else {
            // `use crate::data::nested` can load a submodule, not an item of data.
            let owner = self.rust_path(self.file, from);
            if let Some(ImportKind::Named(name)) = id.map(|id| self.facts.imports[id].kind) {
                let leaf = self.rust_in(owner, self.facts.name(name), Usage::Type);
                if let Resolution::Module(Module::File(file)) = leaf {
                    return Lead::only(ImportTarget::File(file));
                }
            }
            owner
        };
        Lead::only(match target {
            Resolution::Module(Module::File(file)) => ImportTarget::File(file),
            Resolution::Target(symbol) => ImportTarget::File(symbol.file),
            _ => ImportTarget::Missing,
        })
    }

    pub(crate) fn rust_holds(&self, id: ImportId) -> Vec<FileId> {
        match self.rust_import(self.own(TermId::new(0)), id, Usage::Either) {
            Resolution::Module(Module::File(file)) => vec![file],
            _ => Vec::new(),
        }
    }

    pub(crate) fn rust_export(&self, id: ExportId) -> Resolution {
        let export = &self.facts.exports[id];
        export.name.map_or(UNKNOWN, |name| self.rust_outer(self.file, self.facts.name(name), Usage::Either))
    }

    pub(crate) fn rust_passes(&self) -> Passes {
        // A Rust glob has no reserved name like ECMAScript's default export.
        static KEPT: std::sync::LazyLock<HashedSet<Name>> = std::sync::LazyLock::new(HashedSet::default);
        let mut stars = Stars { kept: Some(&KEPT), ..Stars::NONE };
        let mut entries = Vec::new();
        for (_, export) in self.facts.exports.iter() {
            if let Some(name) = export.name {
                entries.push((self.facts.name(name), Clause::Own));
            } else if let ExportTarget::Star { from } = &export.target {
                match self.rust_path(self.file, from) {
                    Resolution::Module(Module::File(file)) => stars.all_of.push(file),
                    _ => stars.is_open = true,
                }
            }
        }
        Passes::new(entries, stars)
    }
}
