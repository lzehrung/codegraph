//! Import paths are resolved from the importing file, including each step through a re-export.
//! The same table reads (even a miss) make adding or losing a module invalidate the answer.

pub(crate) mod globs;
mod builds;
mod holders;

use crate::engine::facts::flags::rust as marks;
use std::cell::LazyCell;

use super::*;
use crate::engine::facts::{Builder, Condition, Decl, DeclKind, Family, Import, ImportShape, Language, ROOT_PATH, Scope, Way};
use crate::engine::name::HashedSet;
use crate::engine::rules::ModuleName;
use crate::engine::tables::{directory_of, join, Clause, ExportRow, Manifest, Stars};

/// Read the target rows prepared by the manifest resolver, not the TOML again.
pub(crate) fn targets(directory: &str, text: &str) -> Manifest {
    let rows = text.lines().filter_map(|line| {
        let (name, relative) = line.split_once('\t')?;
        // A crate from outside has no path.
        Some((Name::new(name), if relative.is_empty() { "".into() } else { join(directory, relative).into() }))
    });
    Manifest::Targets(rows.collect())
}

const MISSING: Resolution = Resolution::Unresolved(Reason::MissingModule);
const UNKNOWN: Resolution = Resolution::Unresolved(Reason::UnknownName);
const CYCLE: Resolution = Resolution::Unresolved(Reason::TooFar);
const UNREAD: Resolution = Resolution::Unresolved(Reason::Unsupported);

#[derive(Default)]
pub(crate) struct Memory {
    names: RefCell<HashedMap<(FileId, Name, Meaning), Resolution>>,
    roots: RefCell<HashedMap<FileId, Option<FileId>>>,
    effects: OnceCell<Vec<ImportId>>,
    imports: OnceCell<HashedMap<(ScopeId, Option<Name>), Vec<ImportId>>>,
    /// What must hold for a build to have each file.
    conditions: RefCell<HashedMap<FileId, Rc<[Condition]>>>,
    imported_traits: OnceCell<HashedSet<(ScopeId, Symbol)>>,
    implementations: RefCell<HashedMap<ThingKey, Rc<[(ThingKey, Vec<Argument>)]>>>,
    /// What a lookup came by: 1 for imports that the usual build has, 2 for those that it lacks, 4 where only a flag says it.
    met: Cell<u8>,
    /// The names that the file declares or imports.
    own: OnceCell<HashedSet<Name>>,
    /// What the code in a scope asks for by the bare name of an import that stands there.
    asked: OnceCell<HashedMap<(ScopeId, Name), Meaning>>,
}

pub(crate) fn module_name(path: &str) -> Option<ModuleName<'_>> {
    source_module(path).map(|source| ModuleName::Relative(source.name))
}

struct SourceModule<'p> {
    directory: &'p str,
    name: &'p str,
}

fn source_module(path: &str) -> Option<SourceModule<'_>> {
    let (directory, stem) = path.strip_suffix(".rs")?.rsplit_once('/')?;
    let (directory, name) = if stem == "mod" { directory.rsplit_once('/')? } else { (directory, stem) };
    Some(SourceModule { directory, name })
}

fn relative(name: Name) -> bool {
    name == Name::new("self") || name == Name::new("super") || name == Name::new("crate")
}

/// What an argument of a generic type says about the values that have it.
#[derive(Clone, Copy)]
enum Argument {
    /// A parameter, which stands for every type or for every value of its type.
    Any,
    /// The declaration that it names, or nothing for a type from outside.
    Named(Option<ThingKey>),
    Unknown,
}

fn arguments(ty: &Ty) -> Vec<Argument> {
    let Ty::Applied(_, args) = ty else { return Vec::new() };
    let told = |arg: &Ty| match arg.clone().unapplied() {
        Ty::Parameter { .. } => Argument::Any,
        Ty::Named { key, .. } => Argument::Named(Some(key)),
        Ty::Outside(_) | Ty::Plain => Argument::Named(None),
        _ => Argument::Unknown,
    };
    args.iter().map(told).collect()
}

/// Whether a type argument is a parameter for constants: `impl<const N: usize> Row<N>`.
fn is_constant_parameter(argument: Written) -> bool {
    let Term::Name(id) = argument.term() else { return false };
    argument.declared(id).is_some_and(|decl| decl.flags.has(Flags::STATIC) && decl.flags.has(Flags::UNLISTED))
}

fn primitive(name: &str) -> bool {
    matches!(name,
        "str" | "bool" | "char" | "f32" | "f64" | "u8" | "u16" | "u32" | "u64" | "u128"
        | "usize" | "i8" | "i16" | "i32" | "i64" | "i128" | "isize")
}

fn module(file: FileId) -> Resolution {
    Resolution::Module(Module::File(file))
}

/// Whether something of the project is certainly meant.
fn is_known(found: Resolution) -> bool {
    found.is_found() || matches!(found, Resolution::Module(_))
}

/// What imports of one scope bring for a use. The compiler refuses a name that two of them have for it in one build, so one
/// that surely has it answers for those that nobody here has read.
fn brought(each: impl Iterator<Item = (Flags, Resolution)>) -> Vec<(Flags, Resolution)> {
    let mut each: Vec<_> = each.filter(|(_, found)| !found.is_missing()).collect();
    if each.iter().any(|(_, found)| is_known(*found)) {
        each.retain(|(flags, found)| is_known(*found) || flags.has(Flags::VARIANT));
    }
    each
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
        pending.extend(r.imports_of(id, None).iter().map(|&star| r.rust_path(file, &facts.imports[star].from)));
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
                let found = r.rust_taken(source, &import.from, import.kind.shared(other), Usage::Read);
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
    /// What all of these stand for together. Another build can mean another one, and a reader is shown the one of the usual
    /// build. A place that nobody could read can hold one more, but no build has two of one name.
    fn rust_one(&self, mut all: Vec<(Flags, Resolution)>, is_open: bool) -> Resolution {
        all.sort_by_key(|(flags, _)| flags.has(Flags::OPTIONAL));
        let differs = all.iter().any(|(flags, _)| flags.has(Flags::VARIANT));
        let each = all.iter().map(|(_, each)| *each);
        match (differs, is_open) {
            (false, true) if all.is_empty() => UNREAD,
            (false, _) => unique(each),
            (true, false) => self.whichever(each).unwrap_or(UNKNOWN),
            (true, true) => {
                let symbol = |target| if let Target::Declaration(symbol) = target { Some(symbol) } else { None };
                self.at_most(self.parted(each).0.into_iter().filter_map(symbol), Reason::Unsupported)
            }
        }
    }

    /// What the imports of one scope bring together.
    fn rust_brought(&self, each: impl Iterator<Item = (Flags, Resolution)>) -> Resolution {
        self.rust_one(brought(each), false)
    }

    fn rust_file(&self, path: &str) -> Option<FileId> {
        let (file, language) = self.reader.file_at(path)?;
        // A case-folded disk key alone cannot prove the spelling used by a mod item.
        (language == Some(Language::Rust) && self.reader.path_of(file) == path).then_some(file)
    }

    fn cargo(&self, file: FileId) -> Option<&'g [(Name, Box<str>)]> {
        let (_, manifest) = self.reader.build_manifests(file, self.rules.build_marker?).next()?;
        match manifest {
            Manifest::Targets(items) => Some(items),
            _ => None,
        }
    }

    fn rust_sources(&self, dir: &str, source: &str) -> impl Iterator<Item = FileId> + use<'g> {
        self.clauses(dir, source).map(|(file, _)| file)
    }

    /// The clauses that load a file from a directory by its name, or by a path: `mod kit;`, `#[path = "kit.rs"] mod other;`
    ///
    /// The file system opens a path, in its own way with case. A name has to be the one of the file, as in [`Self::rust_file`].
    fn clauses(&self, dir: &str, source: &str) -> impl Iterator<Item = (FileId, &'g ImportShape)> + use<'g> {
        let rules = self.reader.rules();
        let (is_path, name) = (source.ends_with(".rs"), Name::new(source));
        let clauses = self.reader.sources(Family::Rust, rules.key(dir), rules.key(source));
        clauses.filter(move |(_, clause)| is_path || Name::new(&clause.from) == name)
    }

    /// The files whose path attribute leads to this one.
    fn all_owners(&self, path: &str) -> impl Iterator<Item = FileId> + use<'g> {
        let (dir, last) = path.rsplit_once('/').unwrap_or(("", path));
        self.rust_sources(dir, last)
    }

    /// Whether Cargo compiles a file as the root of a crate. Without a manifest, its name says so.
    fn is_target(&self, file: FileId) -> bool {
        let path = self.reader.path_of(file);
        let Some((dir, last)) = path.rsplit_once('/') else { return false };
        let Some(items) = self.cargo(file) else { return matches!(last, "lib.rs" | "main.rs" | "build.rs") };
        // `examples/tour.rs`, `examples/tour/main.rs`
        let group = if last == "main.rs" { directory_of(dir) } else { None };
        let (own, automatic) = (Name::new(""), Name::new("*"));
        items.iter().any(|(name, target)| match target.as_ref() {
            target if *name == own => target == path,
            target => *name == automatic && (target == dir || Some(target) == group),
        })
    }

    /// Whether a target or a module leads to a file. Any other one can only be compiled by itself.
    fn is_attached(&self, file: FileId) -> bool {
        let path = self.reader.path_of(file);
        let Some(SourceModule { directory, name }) = source_module(path) else { return true };
        let around = directory_of(directory).unwrap_or_default();
        let is_beside = |owner: FileId| self.is_target(owner) || self.reader.path_of(owner).ends_with("/mod.rs");
        let is_above = |owner: FileId| self.reader.path_of(owner).strip_suffix(".rs") == Some(directory) && !self.is_target(owner);
        self.is_target(file)
            || self.all_owners(path).next().is_some()
            || self.rust_sources(directory, name).any(is_beside)
            || self.rust_sources(around, name).any(is_above)
    }

    fn path_owners(&self, path: &'g str) -> Vec<FileId> {
        let owners: Vec<_> = self.all_owners(path).collect();
        // One of several counts only if the crate has it.
        if owners.len() < 2 { owners } else { owners.into_iter().filter(|owner| self.is_attached(*owner)).collect() }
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
        // A module such as src/http/tests/mod.rs is not a Cargo integration test.
        let automatic = items.iter().any(|(name, path)| *name == Name::new("*") && path.as_ref() == dir);
        let grouped = ["/tests", "/benches", "/examples", "/src/bin"].iter().any(|group| dir.ends_with(group));
        let standalone = automatic || grouped && !self.is_attached(file);
        let owners = self.path_owners(path);
        let found = if target || matches!(stem, "lib.rs" | "main.rs" | "build.rs") {
            Some(file)
        } else if let Some(&parent) = owners.first() {
            let common = self.bounded(None, || self.rust_root(parent));
            common.filter(|&root| {
                let Some(module) = source_module(path) else { return false };
                let conflicting = self.rust_sources(module.directory, module.name).any(|file| {
                    let source = self.reader.path_of(file);
                    file != root && (source.ends_with("/main.rs") || source.ends_with("/lib.rs"))
                });
                !conflicting && owners.iter().all(|&other| {
                    other == parent || self.bounded(None, || self.rust_root(other)) == common
                })
            })
        } else if standalone {
            let attached = || self.rust_sources(dir, stem.trim_end_matches(".rs")).any(|owner| owner != file);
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
                let includes = |root, source| self.rust_sources(each, source).any(|file| file == root);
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
        let dir = source_module(path)?.directory;
        let conventional = || {
            if directory_of(self.reader.path_of(root)) == Some(dir) {
                return (file != root).then_some(root);
            }
            match (self.rust_file(&format!("{dir}.rs")), self.rust_file(&format!("{dir}/mod.rs"))) {
                (Some(parent), None) | (None, Some(parent)) => Some(parent),
                _ => None,
            }
        };
        let mut owners = self.path_owners(path).into_iter();
        let Some(parent) = owners.next() else { return conventional() };
        if owners.any(|other| other != parent) { return None; }
        if let Some(other) = conventional().filter(|other| *other != parent) {
            let source = source_module(path)?.name;
            let directory = directory_of(self.reader.path_of(other))?;
            if self.rust_sources(directory, source).any(|f| f == other) { return None; }
        }
        Some(parent)
    }

    fn rust_child(&self, file: FileId, child: &str) -> Resolution {
        let path = self.reader.path_of(file);
        let (prefix, last) = child.rsplit_once("::").unwrap_or(("", child));
        let is_path = last.ends_with(".rs");
        let written = |dir: &str| self.rust_file(&join(dir, last)).map_or(MISSING, module);
        if is_path && prefix.is_empty() {
            return directory_of(path).map_or(MISSING, written);
        }
        let root = self.rust_root(file);
        let standalone = root.is_none() && self.cargo(file).is_none() || !self.is_attached(file);
        let mut dir = if path.ends_with("/mod.rs") || root == Some(file) || standalone {
            directory_of(path).unwrap_or_default().to_owned()
        } else {
            path.trim_end_matches(".rs").to_owned()
        };
        for word in prefix.split("::").filter(|word| !word.is_empty()) {
            dir.push('/');
            dir.push_str(word);
        }
        // `mod kit { #[path = "own.rs"] mod part; }`: an address inside of a block starts where its modules would be.
        if is_path {
            return written(&dir);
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
            // Nothing here loads the file, so that is no missing module.
            return self.rust_parent(file).map_or(Resolution::Unresolved(Reason::IncompleteUnit), module);
        }
        let items = self.cargo(file).unwrap_or_default();
        let paths = items.iter().filter(|(each, _)| *each == name);
        let roots = paths.filter_map(|(_, path)| {
            // The library does not know itself by its name. Every other crate of the package does, with all its modules.
            let is_library = items.iter().any(|(name, root)| *name == Name::new("") && root == path);
            let is_inside = || self.rust_root(file).is_none_or(|root| self.reader.path_of(root) == path.as_ref());
            if is_library && is_inside() { return None; }
            Some(if path.is_empty() { Resolution::External } else { self.rust_file(path).map_or(MISSING, module) })
        });
        unique(roots.filter(|root| *root != module(file)))
    }

    /// Whether a name in front of a path that nothing here has is one of a crate from outside. An old edition reads a path
    /// from the root of the crate.
    fn is_outside(&self, file: FileId, name: Name) -> bool {
        let root = self.rust_root(file).filter(|root| *root != file);
        let is_std = || ["std", "core", "alloc", "proc_macro", "test"].iter().any(|each| Name::new(each) == name);
        self.cargo(file).is_some()
            && is_std()
            && root.is_none_or(|root| self.rust_outer(root, name, Usage::Type) == UNKNOWN)
    }

    fn rust_path(&self, file: FileId, from: &str) -> Resolution {
        let absolute = from.starts_with("::");
        let mut words = from.trim_start_matches("::").split("::");
        let first = Name::new(words.next().unwrap());
        let mut at = self.crate_name(file, first);
        // A local module can have the name of a dependency or of the binary itself.
        let local = || self.reader.bindings(UnitId::file(file), first).any(|i| i.kind == ImportKind::Whole);
        if !absolute && (at == UNKNOWN || !relative(first) && local()) {
            at = self.rust_outer(file, first, Usage::Type);
        }
        // A word that nobody has read is no item of the crate that takes the name of the library.
        if at == Resolution::External || matches!(at, UNKNOWN | UNREAD) && self.is_outside(file, first) {
            return Resolution::External;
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
            Resolution::Several(set) => {
                let targets = self.sets.borrow()[set as usize].targets.clone();
                let each = targets.iter().map(|target| self.rust_in((*target).into(), name, usage));
                let found: Vec<_> = each.filter(|found| !found.is_missing()).collect();
                self.whichever(found.into_iter()).unwrap_or(UNKNOWN)
            }
            _ => MISSING,
        }
    }

    fn rust_taken(&self, file: FileId, from: &str, kind: ImportKind<Name>, usage: Usage) -> Resolution {
        if kind == ImportKind::Effect && from.starts_with("::") { return self.rust_path(file, from); }
        if kind == ImportKind::Namespace && matches!(usage, Usage::Qualifier | Usage::Either) && !from.contains("::") {
            // A bare re-export can name a macro in the text above it: pub(crate) use stamp;
            let name = Name::new(from);
            let local = self.reader.names(UnitId::file(file), Meaning::NAMESPACE, name);
            if !local.found.is_empty() { return self.rust_one(self.rust_found(local.found.iter()), local.is_open); }
        }
        if matches!(kind, ImportKind::Whole | ImportKind::Effect) {
            return self.rust_child(file, from);
        }
        if let ImportKind::Named(name) = kind {
            if from.is_empty() {
                let root = self.crate_name(file, name);
                return if root == UNKNOWN { self.rust_outer(file, name, usage) } else { root };
            }
            let owner = self.rust_path(file, from);
            if owner == Resolution::External { return owner; }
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
            let found = self.rust_in(owner, name, usage);
            // `use kit::join` names the function that `kit` passes on, and not its own `mod join`.
            if let (Resolution::Several(set), Resolution::Module(Module::File(other))) = (found, owner) {
                let has_module = self.sets.borrow()[set as usize].targets.iter().any(|each| matches!(each, Target::File(_)));
                let is_public = || self.reader.export(other, name).any(|row| matches!(row, ExportRow::Namespace(_)));
                if has_module && other != file && !is_public() && !self.descends_from(file, other) {
                    return self.rust_in(owner, name, Usage::Read);
                }
            }
            return found;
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

    /// What a name means that can be a function, a type or a module, and a macro at once: `use kit::parse;`
    fn rust_each(&self, ask: impl Fn(Usage) -> Resolution) -> Resolution {
        let each = [Usage::Type, Usage::Read, Usage::Qualifier].map(ask);
        let is_known = |found: &Resolution| found.is_found() || matches!(found, Resolution::Module(_));
        let known: Vec<_> = each.into_iter().filter(is_known).collect();
        let open = each.into_iter().find(|found| *found != UNKNOWN);
        self.whichever(known.into_iter()).or(open).unwrap_or(UNKNOWN)
    }

    pub(crate) fn rust_outer(&self, file: FileId, name: Name, usage: Usage) -> Resolution {
        if relative(name) {
            return self.crate_name(file, name);
        }
        if usage == Usage::Either { return self.rust_each(|usage| self.rust_outer(file, name, usage)); }
        let meaning = usage.meaning(self.rules);
        let cache = &self.memory.rust.names;
        if let Some(known) = cache.borrow().get(&(file, name, meaning)) {
            return *known;
        }
        cache.borrow_mut().insert((file, name, meaning), CYCLE);
        let answer = self.bounded(CYCLE, || {
            let unit = UnitId::file(file);
            if meaning == Meaning::NAMESPACE {
                // Look up only publications of this name. Reading the empty bucket matters when a file is added.
                let program = UnitId::program(Language::Rust.family());
                let published = self.reader.names(program, meaning, name);
                let here = |each: &&Found| self.rust_root(each.symbol.file) == Some(file) && self.is_attached(each.symbol.file);
                let all = self.rust_found(published.found.iter().filter(here));
                if !all.is_empty() { return self.rust_one(all, published.is_open); }
            }
            // `mod parse; pub use parse::parse;` binds both a module and a function.
            // Asking for the path prefix must not enter the function's own import.
            if meaning == Meaning::TYPE {
                let modules = self.reader.bindings(unit, name).filter(|i| i.kind == ImportKind::Whole);
                let direct = self.rust_one(modules.map(|i| (self.rust_builds(file, i), self.rust_child(file, &i.from))).collect(), false);
                if direct != UNKNOWN {
                    return direct;
                }
            }
            let own: Vec<_> = meaning.each().map(|part| self.reader.names(unit, part, name)).collect();
            let (own, is_open) = (own.iter().flat_map(|own| &own.found), own.iter().any(|own| own.is_open));
            let mut all = self.rust_found(own.clone());
            // No import can bring another item of this name and kind.
            if all.iter().any(|(flags, _)| !flags.has(Flags::VARIANT)) { return self.rust_one(all, is_open); }
            let bound = self.reader.bindings(unit, name).map(|i| (i, self.rust_taken(file, &i.from, i.kind, usage)));
            let bound = bound.filter(|(_, found)| !found.is_missing() && match found {
                Resolution::Module(_) => meaning.overlaps(Meaning::TYPE),
                _ => self.item_behind(*found).is_none_or(|item| item.meaning.overlaps(meaning)),
            });
            let bound: Vec<_> = bound.collect();
            all.extend(brought(bound.iter().map(|(i, found)| (self.rust_builds(file, i), *found))));
            // Where some builds have none of these, a glob can bring the name.
            let own = own.filter_map(|each| self.item_of(each.symbol)).map(|item| item.conditions());
            let is_everywhere = || builds::cover(own.chain(bound.iter().map(|(i, _)| i.conditions.iter().collect())));
            if is_open || is_everywhere() {
                return self.rust_one(all, is_open);
            }
            let stars = self.reader.imports(file).filter(|i| i.file_scope && i.kind == ImportKind::Star);
            let brings = |i: &ImportShape| self.rust_brings(file, self.rust_path(file, &i.from), name, usage);
            let opened = self.rust_brought(stars.map(|i| (self.rust_builds(file, i), brings(i))));
            // Nobody knows what comes from outside or from a missing file, but hardly what the file has as well.
            all.extend((is_known(opened) || all.is_empty() && opened != UNKNOWN).then_some((Flags::default(), opened)));
            // A signature evaluated in another file uses the defining file's
            // prelude, never the caller's imports.
            if usage == Usage::Type && self.rust_prelude(name) && all.is_empty() {
                return Resolution::External;
            }
            self.rust_one(all, false)
        });
        cache.borrow_mut().insert((file, name, meaning), answer);
        answer
    }

    /// The imports of a scope that bind a name, or its globs without one.
    fn imports_of(&self, scope: ScopeId, name: Option<Name>) -> &[ImportId] {
        let by_scope = self.memory.rust.imports.get_or_init(|| {
            let mut by_scope = HashedMap::<_, Vec<_>>::default();
            for (id, import) in self.facts.imports.iter().filter(|(_, i)| i.local.is_some() || i.kind == ImportKind::Star) {
                by_scope.entry((import.scope, import.local.map(|name| self.facts.name(name)))).or_default().push(id);
            }
            by_scope
        });
        by_scope.get(&(scope, name)).map_or(&[], |ids| ids)
    }

    pub(crate) fn rust_free(&self, id: UseId, name: Name, usage: Usage) -> Resolution {
        // An unbound self in an expression fragment can introduce a receiver, not the enclosing module.
        if usage == Usage::Read && name == Name::new("self") { return UNKNOWN; }
        // The grammar calls `str` an identifier in `str::to_owned`.
        // A module of that name in a glob does not prove a reference.
        if usage == Usage::Type && primitive(self.facts.text(self.facts.uses[id].name)) {
            return UNKNOWN;
        }
        let found = self.rust_around(self.facts.uses[id].scope, name, usage);
        if found != UNKNOWN || relative(name) || usage == Usage::Qualifier { return found; }
        let named = self.crate_name(self.file, name);
        // What stands in front of a path without being anything here is a crate.
        let is_head = || {
            let next = self.facts.uses.as_slice().get(id.index() + 1).map(|next| next.place);
            matches!(next, Some(Place::Member(of)) if self.facts.terms[of] == Term::Name(id))
        };
        let is_crate = || usage == Usage::Type && is_head() && self.is_outside(self.file, name);
        let is_type = matches!(usage, Usage::Type | Usage::Either);
        if named == UNKNOWN && (is_type && self.rust_prelude(name) || is_crate()) {
            return Resolution::External;
        }
        named
    }

    /// What has a name around a scope of this file: the globs of each scope, then the file, and for a macro the text above.
    fn rust_around(&self, scope: ScopeId, name: Name, usage: Usage) -> Resolution {
        let (mut inner, mut unread) = (false, None);
        for (scope, each) in self.facts.scopes_from(scope) {
            if each.kind == ScopeKind::Namespace {
                inner = true;
                // `self` is the module around the name, and `super` the next one.
                let around = |id: DeclId| self.facts.scopes[self.facts.decls[id].scope].decl;
                let named = match each.decl.filter(|_| usage != Usage::Read) {
                    own if name == Name::new("self") => own,
                    own if name == Name::new("super") => own.and_then(around),
                    _ => None,
                };
                if let Some(id) = named { return self.declared(id); }
            }
            if each.kind == ScopeKind::Module && !relative(name) {
                let found = self.rust_outer(self.file, name, usage);
                if found != UNKNOWN { return found; }
            } else if let Some(found) = self.rust_opened(scope, name, usage) {
                // A macro further up in the text comes before one that a glob may bring.
                if usage != Usage::Qualifier || found.is_found() { return found; }
                unread = unread.or(Some(found));
            }
        }
        if inner && name == Name::new("super") {
            return module(self.file);
        }
        if relative(name) { return self.crate_name(self.file, name); }
        if usage == Usage::Qualifier {
            // The text above an inline module, or above the clause that loads this file.
            let root = self.rust_root(self.file).filter(|root| *root != self.file);
            for file in inner.then_some(self.file).into_iter().chain(root) {
                let above = self.rust_outer(file, name, usage);
                if above != UNKNOWN { return above; }
            }
            if let Some(root) = root {
                let opened = self.reader.imports(root).filter(|import| import.kind == ImportKind::Effect);
                let named = opened.map(|i| self.rust_in(self.rust_taken(root, &i.from, i.kind, usage), name, usage));
                let found = unique(named.filter(|result| *result != UNKNOWN));
                if found != UNKNOWN || unread.is_none() { return found; }
            }
        }
        unread.unwrap_or(UNKNOWN)
    }

    /// A macro_use module extends textual scope from that declaration on. A later macro_rules takes over again.
    /// An extern crate instead adds to the prelude, which has the lowest priority and no textual limit.
    pub(crate) fn rust_picked(&self, id: UseId, found: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        if each.usage != Usage::Qualifier || each.place != Place::Bare { return found; }
        let effects = self.memory.rust.effects.get_or_init(|| {
            self.facts.imports.iter().filter_map(|(id, i)| (i.kind == ImportKind::Effect).then_some(id)).collect()
        });
        if effects.is_empty() { return found; }
        let after = match each.lexical {
            Lexical::Local(id) => self.facts.decls[id].visible_from,
            _ => 0,
        };
        let mut fallback = found;
        for &id in effects.iter().rev() {
            let import = &self.facts.imports[id];
            let prelude = import.from.starts_with("::");
            if prelude && is_known(fallback) || !prelude && !(after..each.span.start).contains(&import.place) { continue; }
            let mut scopes = self.facts.scopes_from(each.scope);
            if import.scope != Builder::module_scope() && !scopes.any(|(scope, _)| scope == import.scope) { continue; }
            let owner = self.rust_taken(self.file, &import.from, import.kind.shared(self.facts), each.usage);
            let name = self.facts.name(each.name);
            let brought = self.rust_in(owner, name, each.usage);
            if !is_known(brought) { continue; }
            if !prelude { return brought; }
            fallback = brought;
        }
        fallback
    }

    pub(crate) fn rust_key(&self, name: Name, ty: TermId) -> Resolution {
        self.rust_member(&self.eval_value(self.own(ty)), name, Usage::Write, None)
    }

    /// The blocks that are for this type, or those of which nobody knows whether they are. Index by the written owner name,
    /// then require the same declaration. Never search by method name alone.
    fn rust_implementations(&self, of: &Ty<'g>, by_type: bool, is_for: Option<bool>) -> Vec<ThingKey> {
        let Some((key, Some(owner))) = of.clone().unapplied().thing() else { return Vec::new() };
        let known = self.memory.rust.implementations.borrow().get(&key).cloned();
        let blocks = known.unwrap_or_else(|| {
            let blocks = &self.memory.rust.implementations;
            let Some(item) = self.item_of(owner) else { return Rc::default() };
            blocks.borrow_mut().insert(key, Rc::default());
            let found: Rc<[_]> = self.reader.adding(item.name).filter_map(|(block, of)| {
                let ty = self.eval_value(of);
                let (actual, _) = ty.clone().unapplied().thing()?;
                let mut own = arguments(&ty);
                if let Term::Applied { args, .. } = of.term() {
                    let constants = own.iter_mut().zip(of.list(args)).filter(|(_, each)| is_constant_parameter(*each));
                    constants.for_each(|(own, _)| *own = Argument::Any);
                }
                (actual == key).then_some((block, own))
            }).collect();
            blocks.borrow_mut().insert(key, found.clone());
            found
        });
        // `impl Client<Ready>` has nothing for a `Client<New>`. A default stands for an argument that only one of them writes,
        // and the path `Client::new` leaves open which of them it means.
        let given = arguments(of);
        let fits = |own: &[Argument]| {
            builds::all_of((0..own.len().max(given.len())).map(|at| match (own.get(at), given.get(at)) {
                (Some(Argument::Any), _) => Some(true),
                (Some(Argument::Named(own)), Some(Argument::Named(given))) => Some(own == given),
                (_, None) if by_type => Some(true),
                _ => None,
            }))
        };
        blocks.iter().filter(|(_, own)| fits(own) == is_for).map(|(block, _)| *block).collect()
    }

    fn rust_dispatch(&self, at: Written<'g>, name: Name, usage: Usage) -> Resolution {
        let Term::Dispatch(owner, value) = at.term() else { return UNKNOWN };
        let owner = self.eval_value(at.at(owner));
        // `<Self as Shape>::Output` names what the trait declares, whichever implementation says what it is.
        if usage == Usage::Type { return self.rust_member(&owner.type_name(), name, usage, None); }
        let Some((contract, _)) = owner.clone().unapplied().thing() else { return UNKNOWN };
        let written = at.at(value);
        let receiver = self.eval_value(written).dereferenced();
        let blocks = if matches!(receiver.clone().unapplied().thing(), Some((_, Some(_)))) {
            self.rust_implementations(&receiver, false, Some(true))
        } else if let Some(text) = written.type_text().filter(|text| primitive(text)) {
            // A primitive has no declaration, but its written name still indexes its implementations.
            self.reader.adding(Name::new(text)).filter_map(|(key, of)| (of.type_text() == Some(text)).then_some(key)).collect()
        } else {
            let own = self.rust_member(&owner, name, Usage::Call(None), None);
            // Which implementation runs for a type parameter, only the caller knows. Elsewhere it could be told.
            let is_told = !own.is_found() || matches!(receiver.unapplied(), Ty::Parameter { .. });
            return if is_told { own } else { self.whichever([own, UNREAD].into_iter()).unwrap_or(own) };
        };
        let implements = |block: &&ThingKey| self.reader.bases(**block).any(|base| {
            let of = || self.eval_value(base.written).unapplied().thing();
            base.kind == BaseKind::Implements && of().is_some_and(|(k, _)| k == contract)
        });
        let unsure = self.rust_implementations(&receiver, false, None);
        let (mut all, mut is_open) = (Vec::new(), unsure.iter().any(|block| implements(&block)));
        let mut implemented = false;
        for methods in blocks.iter().filter(implements).map(|block| self.reader.members(*block, Meaning::VALUE, name)) {
            implemented = true;
            is_open |= methods.is_open;
            all.extend(self.rust_found(methods.found.iter()));
        }
        if implemented && all.is_empty() && !is_open && usage == Usage::Read {
            return self.rust_member(&owner.type_name(), name, usage, None);
        }
        self.rust_one(all, is_open)
    }

    fn visible_trait(&self, scope: ScopeId, symbol: Symbol) -> bool {
        let Some(item) = self.item_of(symbol) else { return false };
        if item.kind != DeclKind::Interface { return false; }
        let here = (symbol.file == self.file).then(|| self.facts.decl_with_stable(symbol.stable)).flatten();
        let imported = self.memory.rust.imported_traits.get_or_init(|| {
            self.facts.imports.iter().filter_map(|(_, import)| {
                if !matches!(import.kind, ImportKind::Named(_) | ImportKind::Namespace) { return None; }
                let found = self.rust_taken(self.file, &import.from, import.kind.shared(self.facts), Usage::Type);
                let item = self.item_behind(found)?;
                (item.kind == DeclKind::Interface).then_some((import.scope, item.symbol))
            }).collect()
        });
        self.facts.scopes_from(scope).any(|(id, _)| {
            if here.is_some_and(|decl| self.facts.decls[decl].scope == id) || imported.contains(&(id, symbol)) {
                return true;
            }
            self.rust_opened(id, item.name, Usage::Type) == Some(Resolution::Target(symbol))
        })
    }

    /// What a name behind a dot or in a path means in a file, and in a scope of it if that is known.
    pub(crate) fn rust_behind(&self, ty: &Ty<'g>, ask: &Ask) -> Resolution {
        let (Ask { name, usage, .. }, scope) = (*ask, ask.id.map(|id| self.facts.uses[id].scope));
        if usage == Usage::Qualifier {
            let found = self.rust_member(ty, name, usage, scope);
            // No fallback to the value namespace. An unread path can still name a macro through a re-export.
            if !found.is_found() { return UNREAD; }
            if let (Ty::Module(Module::File(file)), Some(item)) = (ty, self.item_behind(found)) {
                if !marks::root_export(item.flags) && self.reader.export(*file, name).next().is_none() {
                    return UNREAD;
                }
            }
            return found;
        }
        // `anyhow::Result<T>` in another file, whose crates only that file knows.
        if ask.file != self.file && matches!(ty, Ty::Unknown) && usage == Usage::Type && self.is_holder(name) {
            return Resolution::External;
        }
        self.rust_member(ty, name, usage, scope)
    }

    /// The enum of a variant.
    fn enum_of(&self, symbol: Symbol) -> Option<Ty<'g>> {
        let item = self.item_of(symbol).filter(|item| marks::list_variable(item.flags))?;
        self.item_of(item.owner()?).map(|owner| self.type_of_item(owner).value())
    }

    pub(super) fn rust_member(&self, ty: &Ty<'g>, name: Name, usage: Usage, scope: Option<ScopeId>) -> Resolution {
        if let Ty::Dispatch(at) = ty {
            return self.bounded(CYCLE, || self.rust_dispatch(*at, name, usage));
        }
        let by_type = matches!(ty, Ty::TypeName(_)) || matches!(ty, Ty::PerBuild(all) if matches!(all[0], Ty::TypeName(_)));
        // What the library declares for a type comes before what the type leads to.
        let (applied, is_behind) = match self.rust_leads(ty, name) {
            Some(led) => led,
            None if matches!(usage, Usage::Call(_)) => return Resolution::External,
            None => return Resolution::Unresolved(Reason::UnknownReceiver),
        };
        let ty = applied.clone().unapplied();
        let named = |ty: &Ty<'g>| if by_type { ty.clone().type_name() } else { ty.clone() };
        if let Ty::PerBuild(types) = &ty {
            let each = types.iter().map(|ty| self.rust_member(&named(ty), name, usage, scope));
            let found: Vec<_> = each.filter(|found| !found.is_missing()).collect();
            return self.whichever(found.into_iter()).unwrap_or(UNKNOWN);
        }
        if let Ty::Module(Module::File(file)) = &ty {
            return self.rust_outer(*file, name, usage);
        }
        if by_type && matches!(ty, Ty::Outside(_)) {
            return Resolution::External;
        }
        let Some((key, symbol)) = ty.thing() else { return Resolution::Unresolved(Reason::UnknownReceiver) };
        let called = matches!(usage, Usage::Call(_));
        let namespace = matches!(ty, Ty::Named { kind: DeclKind::Namespace, .. });
        if namespace && usage == Usage::Either { return self.rust_each(|usage| self.rust_member(&ty, name, usage, scope)); }
        let meaning = if namespace { usage.meaning(self.rules) } else { Meaning::ANY };
        let candidates = |blocks: &[ThingKey]| {
            let fits = |m: &Found| {
                if by_type && usage != Usage::Write && m.flags.has(Flags::STRUCTURAL) { return false; }
                if namespace || by_type || usage == Usage::Either {
                    return true;
                }
                if called {
                    return m.flags.has(Flags::METHOD);
                }
                m.kind == DeclKind::Variable && !m.flags.has(Flags::STATIC)
            };
            let (mut all, mut is_open) = (Vec::new(), false);
            for (block, part) in blocks.iter().flat_map(|block| meaning.each().map(|part| (*block, part))) {
                let members = self.reader.members(block, part, name);
                is_open |= members.is_open;
                all.extend(self.rust_found(members.found.iter().filter(|m| fits(m))));
            }
            self.rust_one(all, is_open)
        };
        let direct = candidates(&[key]);
        if namespace {
            return self.rust_or_imported(direct, || self.bounded(CYCLE, || {
                let Some((symbol, item)) = symbol.and_then(|symbol| Some((symbol, self.item_of(symbol)?))) else { return UNKNOWN };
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
            }));
        }
        if direct != UNKNOWN || usage == Usage::Write {
            return direct;
        }
        // The value of a variant has the methods of its enum.
        if let Some(of) = symbol.and_then(|symbol| self.enum_of(symbol)) {
            return self.rust_member(&of, name, usage, scope);
        }
        self.bounded(CYCLE, || {
            let blocks = self.rust_implementations(&applied, by_type, Some(true));
            // Inherent items take precedence over trait methods on the same receiver.
            let is_inherent = |block: &ThingKey| !self.reader.bases(*block).any(|base| base.kind == BaseKind::Implements);
            let inherent: Vec<_> = blocks.iter().copied().filter(is_inherent).collect();
            // `impl<T: Small> Size for Row<T>` stands beside `impl Size for Row<Big>`: where nobody knows the argument, each of
            // them can be meant, or neither, but what the value leads to.
            let unsure = self.rust_implementations(&applied, by_type, None);
            let (own, of_traits): (Vec<_>, Vec<_>) = unsure.into_iter().partition(is_inherent);
            let beside = |found: Resolution, unsure: &[ThingKey]| match (found, candidates(unsure)) {
                (_, UNKNOWN) => found,
                (UNKNOWN, unsure) if self.reader.is_trusting => unsure,
                _ => UNREAD,
            };
            let direct = beside(candidates(&inherent), &own);
            if direct != UNKNOWN { return direct; }
            let Some(scope) = scope else { return UNKNOWN };
            let mut said = Vec::new();
            let visible = blocks.iter().filter_map(|&block| {
                let base = self.reader.bases(block).find(|base| base.kind == BaseKind::Implements)?;
                let own = candidates(&[block]);
                // An implementation only says what the type is that the trait declares: `Self::Output` names that one.
                let is_said = usage == Usage::Type && own != UNKNOWN;
                // Nobody sees here whether a trait from outside is in scope, but the code would not compile without it.
                // A box or a counted reference can have the trait as well, and then its own method counts.
                let Some((contract, symbol)) = self.eval_value(base.written).unapplied().thing() else {
                    let found = match own {
                        _ if is_said => Resolution::External,
                        _ if is_behind => Resolution::Unresolved(Reason::UnknownReceiver),
                        _ => own,
                    };
                    if found == own { said.push(block); }
                    return (own != UNKNOWN).then_some(found);
                };
                if !self.visible_trait(scope, symbol?) { return None; }
                let found = if own == UNKNOWN || is_said { candidates(&[contract]) } else { own };
                if found == own { said.push(block); }
                (found != UNKNOWN).then_some(found)
            });
            let found = match unique(visible) {
                // Blocks for different builds say it together.
                Resolution::Ambiguous(_) if said.len() > 1 => candidates(&said),
                found => found,
            };
            let found = beside(found, &of_traits);
            if found != UNKNOWN { return found; }
            // A trait has what those that it asks for have, and so does whatever has several bounds.
            let above = self.bases(key).into_iter().filter(|base| base.kind == BaseKind::Extends);
            let above: Vec<_> = above.map(|base| self.rust_member(&named(&self.eval_value(base.written)), name, usage, Some(scope))).collect();
            let found = unique(above.iter().copied().filter(|found| found.is_found()));
            if found != UNKNOWN { return found; }
            above.into_iter().find(|found| !found.is_missing()).unwrap_or(UNKNOWN)
        })
    }

    pub(crate) fn rust_import(&self, at: Written<'g>, id: ImportId, usage: Usage) -> Resolution {
        let (from, kind, _) = at.import(id);
        let found = match (if at.file() == self.file { self.rust_inner(id) } else { UNKNOWN }, kind) {
            (UNKNOWN, _) => self.rust_taken(at.file(), from, kind, usage),
            (inner, ImportKind::Named(name)) => self.rust_in(inner, name, usage),
            (inner, _) => inner,
        };
        let is_value = matches!(usage, Usage::Read | Usage::Call(_) | Usage::Write) && kind != ImportKind::Star;
        let is_space = || self.item_behind(found).is_some_and(|item| item.kind == DeclKind::Namespace);
        let is_module = is_value && (matches!(found, Resolution::Module(_)) || is_space());
        if is_module || found.is_missing() && at.is_own() {
            let is_other = at.is_own() && usage != Usage::Either;
            let other = if is_other { self.rust_beside(id, usage) } else { UNKNOWN };
            if is_module || other.is_found() || matches!(other, Resolution::Module(_)) { return other; }
        }
        if !at.is_own() || found.is_found() || matches!(found, Resolution::Module(_)) { return found; }
        let found = match (self.rust_way(id), kind) {
            (UNKNOWN, _) => found,
            (owner, ImportKind::Named(name)) => self.rust_in(owner, name, usage),
            (way, _) => way,
        };
        let Import { scope, local, .. } = self.facts.imports[id];
        // Somebody who only asks what is likely takes the import that names it.
        let is_open = found == Resolution::External && usage != Usage::Either && !self.reader.is_trusting;
        if !local.is_some_and(|local| is_open && self.is_mixed(scope, self.facts.name(local))) { return found; }
        let other = self.rust_beside(id, usage);
        if other.is_found() || matches!(other, Resolution::Module(_)) { self.perhaps(other) } else { found }
    }

    /// Whether code asks for more than one kind of thing by the name of an import in this scope. An import from outside brings
    /// one of them, or it would be of no use, and nobody here knows which: `use outside::json; json!(1); json()`.
    fn is_mixed(&self, scope: ScopeId, name: Name) -> bool {
        let asked = self.memory.rust.asked.get_or_init(|| {
            let mut asked = HashedMap::default();
            for (_, each) in self.facts.uses.iter().filter(|(_, each)| each.place == Place::Bare) {
                let (name, meaning) = (self.facts.name(each.name), each.usage.meaning(self.rules));
                let imports = |(scope, _): &(ScopeId, &Scope)| !self.imports_of(*scope, Some(name)).is_empty();
                let Some((scope, _)) = self.facts.scopes_from(each.scope).find(imports) else { continue };
                asked.entry((scope, name)).and_modify(|all| *all = *all | meaning).or_insert(meaning);
            }
            asked
        });
        asked.get(&(scope, name)).is_some_and(|all| all.each().count() > 1)
    }

    /// What the name of an import means where the import has nothing for the use: `mod parse; use parse::parse;` binds a
    /// module and a function. If something else around it has the name, the linker goes on from its scope.
    fn rust_beside(&self, id: ImportId, usage: Usage) -> Resolution {
        let Import { scope, local: Some(local), standing, .. } = self.facts.imports[id] else { return UNKNOWN };
        let name = self.facts.name(local);
        let opened = self.rust_glob(id, name, usage).unwrap_or(UNKNOWN);
        if opened.is_missing() && standing == Standing::Sole { self.rust_around(scope, name, usage) } else { opened }
    }

    /// Where the path of an import of this file leads.
    fn rust_from(&self, id: ImportId) -> Resolution {
        let is_known = |found: Resolution| found.is_found() || matches!(found, Resolution::Module(_));
        let path = match self.rust_inner(id) {
            UNKNOWN => self.rust_path(self.file, &self.facts.imports[id].from),
            inner => inner,
        };
        let way = if is_known(path) { UNKNOWN } else { self.rust_way(id) };
        if way == UNKNOWN { path } else { way }
    }

    /// The same for a path that starts with a name of the inline module around it: `mod api { mod inner {} pub use inner::*; }`
    fn rust_inner(&self, id: ImportId) -> Resolution {
        let import = &self.facts.imports[id];
        let around = self.facts.scopes_from(import.scope).find(|(_, each)| each.kind == ScopeKind::Namespace);
        let mut words = import.from.split("::").map(Name::new);
        let (Some((_, around)), Some(first)) = (around, words.next()) else { return UNKNOWN };
        let is_type = |id: &DeclId| self.facts.decls[*id].meaning.overlaps(Meaning::TYPE);
        let Some(own) = self.facts.declared_in(around.container, first).find(is_type) else { return UNKNOWN };
        let head = Resolution::Target(Symbol { file: self.file, stable: self.facts.decls[own].stable });
        words.fold(head, |at, word| self.rust_in(at, word, Usage::Type))
    }

    /// Where the path of an import leads whose first name another import of the same block brings: `use kinds::*; use Kind::*;`
    fn rust_way(&self, id: ImportId) -> Resolution {
        let import = &self.facts.imports[id];
        if import.scope == Builder::module_scope() || import.kind == ImportKind::Whole { return UNKNOWN; }
        let mut words = import.from.split("::").map(Name::new);
        let Some(first) = words.next() else { return UNKNOWN };
        let brings = |other: &ImportId| {
            let each = &self.facts.imports[*other];
            let found = match each.kind {
                _ if *other == id => return None,
                ImportKind::Star => self.rust_in(self.rust_path(self.file, &each.from), first, Usage::Type),
                _ => self.rust_taken(self.file, &each.from, each.kind.shared(self.facts), Usage::Type),
            };
            (found.is_found() || matches!(found, Resolution::Module(_))).then_some(found)
        };
        let [named, stars] = [Some(first), None].map(|name| self.imports_of(import.scope, name));
        let head = unique(named.iter().chain(stars).filter_map(brings));
        if head == UNKNOWN { head } else { words.fold(head, |at, word| self.rust_in(at, word, Usage::Type)) }
    }

    pub(crate) fn rust_glob(&self, id: ImportId, name: Name, usage: Usage) -> Option<Resolution> {
        let found = self.rust_opened(self.facts.imports[id].scope, name, usage)?;
        // Nobody knows what a glob brings from outside or from a missing file, but hardly what the file has as well.
        let own = self.memory.rust.own.get_or_init(|| {
            let imported = self.facts.imports.iter().filter_map(|(_, import)| import.local);
            let declared = self.facts.decls.iter().map(|(_, decl)| decl.name);
            declared.chain(imported).map(|name| self.facts.name(name)).collect()
        });
        let is_own = || own.contains(&name) || self.rust_outer(self.file, name, Usage::Either).is_found();
        let is_unread = matches!(found, Resolution::External | MISSING);
        (!is_unread || !is_own()).then_some(if is_unread { MISSING } else { found })
    }

    /// What a glob brings to a file from the module or the enum at `path`: nothing that the file cannot see.
    fn rust_brings(&self, file: FileId, path: Resolution, name: Name, usage: Usage) -> Resolution {
        if !path.is_found() && !matches!(path, Resolution::Module(_)) { return if path == UNKNOWN { UNREAD } else { path }; }
        let found = self.rust_in(path, name, usage);
        let Resolution::Module(Module::File(from)) = path else { return found };
        let is_private = self.item_behind(found).is_some_and(|item| !item.flags.has(Flags::EXPORTED));
        if is_private && from != file && !self.descends_from(file, from) { UNKNOWN } else { found }
    }

    /// What the globs of a scope bring for one use. A module can have the name for a type, a function and a macro at once.
    fn rust_opened(&self, scope: ScopeId, name: Name, usage: Usage) -> Option<Resolution> {
        if relative(name) { return None; }
        let found = self.rust_imported(self.imports_of(scope, None), |id| {
            let path = self.rust_from(id);
            let found = self.rust_brings(self.file, path, name, usage);
            self.rust_or_imported(found, || self.rust_kept(scope, path, name, usage).unwrap_or(found))
        });
        (found != UNKNOWN).then_some(found)
    }

    /// What a module of this file imports for itself, which only the modules inside of it see:
    /// `mod tests { use super::*; mod more { use super::*; } }`
    fn rust_kept(&self, scope: ScopeId, module: Resolution, name: Name, usage: Usage) -> Option<Resolution> {
        let around = |scope| self.facts.scopes_from(scope).find(|(_, each)| each.kind == ScopeKind::Namespace);
        let next = |(_, each): &(ScopeId, &Scope)| around(self.facts.decls[each.decl?].scope);
        let symbol = |decl: DeclId| Symbol { file: self.file, stable: self.facts.decls[decl].stable };
        let is_it = |(_, each): &(ScopeId, &Scope)| each.decl.is_some_and(|decl| module == Resolution::Target(symbol(decl)));
        let (scope, _) = std::iter::successors(around(scope), next).find(is_it)?;
        let named = self.rust_imported(self.imports_of(scope, Some(name)), |id| self.rust_import(self.own(TermId::new(0)), id, usage));
        if named != UNKNOWN { Some(named) } else { self.rust_opened(scope, name, usage) }
    }

    /// What some imports of one scope bring together.
    fn rust_imported(&self, imports: &[ImportId], bring: impl Fn(ImportId) -> Resolution) -> Resolution {
        let builds = |id: ImportId| match self.facts.imports[id].standing {
            Standing::Sole => Flags::default(),
            _ => self.rust_builds(self.file, &self.facts.import_shape(id)),
        };
        self.rust_brought(imports.iter().map(|&id| (builds(id), bring(id))))
    }

    pub(crate) fn rust_target(&self, id: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        let child = id.is_some_and(|id| matches!(self.facts.imports[id].kind, ImportKind::Whole | ImportKind::Effect));
        let imported = || id.map_or(UNKNOWN, |id| self.rust_import(self.own(TermId::new(0)), id, Usage::Either));
        let target = if from.is_empty() || child {
            imported()
        } else {
            // `use crate::data::nested` can load a submodule, not an item of data.
            let owner = id.map_or_else(|| self.rust_path(self.file, from), |id| self.rust_from(id));
            if let Some(ImportKind::Named(name)) = id.map(|id| self.facts.imports[id].kind) {
                let leaf = self.rust_in(owner, self.facts.name(name), Usage::Type);
                if let Resolution::Module(Module::File(file)) = leaf {
                    return Lead::only(ImportTarget::File(file));
                }
            }
            owner
        };
        let is_dependency_prefix = id.is_some_and(|id| {
            let import = &self.facts.imports[id];
            let is_prefix = import.kind == ImportKind::Around && import.imported_span.is_some() && import.way != Way::ForTests;
            // A `use` can visit other modules on the way. Going out through one's own parent adds no dependency.
            is_prefix && matches!(target, Resolution::Module(Module::File(file))
                if file != self.file && !self.descends_from(self.file, file))
        });
        let target = match target {
            Resolution::Module(Module::File(file)) => ImportTarget::File(file),
            Resolution::Target(symbol) => ImportTarget::File(symbol.file),
            Resolution::External => ImportTarget::Outside,
            _ => ImportTarget::Missing,
        };
        Lead { is_dependency_prefix, ..Lead::only(target) }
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
