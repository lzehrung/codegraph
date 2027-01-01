//! Which file an ECMAScript specifier means: a path beside the file, a mapping of the compiler, or a package.

use std::ops::Range;
use std::sync::LazyLock;

use super::ty::Module;
use super::*;
use crate::engine::facts::{Family, Import, ImportKind, Language, DATA};
use crate::engine::name::{hash_of, names, HashedSet};
use crate::engine::tables::ecma_manifest::{best_match, mapped_places, Condition, Mappings};
use crate::engine::tables::{directory_of, join, Config, Json, Manifest, Package, Standing};

/// What an import may leave out, in the order TypeScript code tries it (`JS_RESOLUTION_EXTENSIONS`).
const EXTENSIONS: [&str; 18] = [
    ".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".d.mts", ".cts", ".d.cts", ".mjs", ".cjs", ".json", ".css",
    ".scss", ".less", ".html", ".vue", ".svelte",
];

/// What a written extension can stand for: `./x.js` is what `x.ts` compiles to.
const WRITTEN: [(&str, &[&str]); 8] = [
    (".ts", &[".ts", ".tsx", ".d.ts", ".js", ".jsx"]),
    (".tsx", &[".tsx", ".jsx", ".ts", ".d.ts", ".js"]),
    (".js", &[".ts", ".tsx", ".d.ts", ".js", ".jsx"]),
    (".jsx", &[".tsx", ".jsx", ".ts", ".d.ts", ".js"]),
    (".mts", &[".mts", ".d.mts", ".mjs"]),
    (".mjs", &[".mts", ".d.mts", ".mjs"]),
    (".cts", &[".cts", ".d.cts", ".cjs"]),
    (".cjs", &[".cts", ".d.cts", ".cjs"]),
];

/// A declaration file describes the script beside it, which is what a program runs.
const DECLARED: [(&str, &[&str]); 3] = [(".d.ts", &[".js", ".jsx"]), (".d.mts", &[".mjs"]), (".d.cts", &[".cjs"])];

/// Whether a module from outside is code that nobody here reads, and neither one of Node itself nor plain data.
pub(super) fn is_unread(from: &str) -> bool {
    let (package, _) = from.split_at(end_of_package(from));
    !from.starts_with("node:") && !from.ends_with(".json") && !BUILT_IN.contains(&Name::new(package))
}

/// The modules of Node itself.
static BUILT_IN: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    names(
        "assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns
         domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring
         readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib",
    )
});

/// How many configs one of them can take in. Ordinary ones take in two or three.
const MAX_CONFIGS: u32 = 64;

/// How a file takes in a module. A package can have another file for each way.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Loading {
    /// `import` and `export` clauses, which some files compile to `require`.
    Clause,
    /// `import()`
    Call,
    /// `require`
    Require,
}

impl Loading {
    pub(super) fn of(kind: ImportKind<Name>, by_require: bool) -> Self {
        match kind {
            _ if by_require => Self::Require,
            ImportKind::Dynamic => Self::Call,
            _ => Self::Clause,
        }
    }
}

/// How the compiler finds packages.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Host {
    /// Like Node, which looks at the kind of the importing file.
    Node,
    Bundler,
    /// Like old versions of Node, without `exports`.
    Old,
    /// No config says it.
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EcmaTarget {
    File(FileId),
    /// An indexed stylesheet module exports its local classes as named values and a default object.
    Styles(FileId),
    /// Code that this engine does not read, such as a component.
    Foreign(FileId),
    /// A file without code, such as JSON, a style or an image.
    Data(FileId),
    Outside,
    Missing,
}

impl EcmaTarget {
    pub(super) fn file(self) -> ImportTarget {
        match self {
            Self::File(file) | Self::Styles(file) | Self::Foreign(file) | Self::Data(file) => ImportTarget::File(file),
            Self::Outside => ImportTarget::Outside,
            Self::Missing => ImportTarget::Missing,
        }
    }

    /// The module as a whole.
    pub(super) fn module(self) -> Resolution {
        match self {
            Self::File(file) | Self::Styles(file) => Resolution::Module(Module::File(file)),
            Self::Foreign(_) => Resolution::Unresolved(Reason::Unsupported),
            Self::Data(_) | Self::Outside => Resolution::External,
            Self::Missing => Resolution::Unresolved(Reason::MissingModule),
        }
    }
}

/// The places that a name can lead to, while they are looked for.
#[derive(Default)]
struct Places<'g> {
    /// The best one so far, with its rank: outside, in some builds, usual.
    first: Option<(u8, EcmaTarget)>,
    others: Vec<EcmaTarget>,
    /// `moduleSuffixes`
    suffixes: &'g [Box<str>],
}

impl Places<'_> {
    fn add(&mut self, target: EcmaTarget, is_usual: bool) {
        let rank = if target == EcmaTarget::Outside { 0 } else { 1 + u8::from(is_usual) };
        let behind = match self.first {
            Some((best, _)) if best >= rank => target,
            before => {
                self.first = Some((rank, target));
                let Some((_, before)) = before else { return };
                before
            }
        };
        if self.first.is_none_or(|(_, first)| first != behind) && !self.others.contains(&behind) {
            self.others.push(behind);
        }
    }

    /// `otherwise` is what the name means without any place.
    fn lead(self, otherwise: EcmaTarget) -> Lead<EcmaTarget> {
        let others = if self.others.is_empty() { None } else { Some(self.others.into()) };
        Lead { others, ..Lead::only(self.first.map_or(otherwise, |(_, first)| first)) }
    }
}

/// The paths that `base` can stand for, best first, with a suffix before the end of each.
fn candidates<'b>(base: &'b str, suffix: &'b str) -> impl Iterator<Item = String> + use<'b> {
    let written = WRITTEN.iter().find_map(|(extension, stand_for)| Some((base.strip_suffix(extension)?, *stand_for)));
    let (stem, tried) = written.unwrap_or((base, &EXTENSIONS));
    let index = tried.iter().map(move |extension| format!("{base}/index{suffix}{extension}"));
    let index = written.is_none().then_some(index);
    let (front, end) = base.split_at(base.rfind('.').filter(|_| has_end(base)).unwrap_or(base.len()));
    let exact = written.is_none().then(|| format!("{front}{suffix}{end}"));
    exact
        .into_iter()
        .chain(tried.iter().map(move |extension| format!("{stem}{suffix}{extension}")))
        .chain(index.into_iter().flatten())
}

/// The [`candidates`] that stand beside the path, before those in a folder of its name. The path itself is the first of
/// them, but without an end it is hardly ever a module.
fn beside(base: &str) -> Range<usize> {
    let written = WRITTEN.iter().find(|(extension, _)| base.ends_with(extension));
    written.map_or(usize::from(!has_end(base))..1 + EXTENSIONS.len(), |(_, tried)| 0..tried.len())
}

/// Where the name of a package ends in a specifier: `kit/part`, `@scope/kit/part`.
fn end_of_package(name: &str) -> usize {
    name.match_indices('/').nth(usize::from(name.starts_with('@'))).map_or(name.len(), |(end, _)| end)
}

fn has_end(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(|name| name.contains('.'))
}

/// The paths by which a manifest can name a file: as it is, without its end, and the folder that it stands for.
fn names_of(path: &str) -> impl Iterator<Item = &str> {
    let stem = path.strip_suffix(".js");
    [Some(path), stem, stem.and_then(|stem| stem.strip_suffix("/index"))].into_iter().flatten()
}

/// The first files that a path can stand for, up to the one that is there. A declaration file before a script only
/// describes it.
pub(crate) fn files_behind(path: &str, suffix: &str, count: usize) -> Vec<String> {
    let found = candidates(path, suffix).nth(count);
    let is_described =
        |path: &str| found.as_deref().is_some_and(|found| described_by(path).any(|script| script == found));
    let first = beside(path).start;
    candidates(path, suffix).take(count).skip(first).filter(|path| !is_described(path)).collect()
}

/// The scripts that a declaration file can describe.
fn described_by(path: &str) -> impl Iterator<Item = String> + use<'_> {
    let known = DECLARED.iter().find_map(|(end, scripts)| Some((path.strip_suffix(end)?, *scripts)));
    let (stem, scripts) = known.unwrap_or_default();
    scripts.iter().map(move |end| format!("{stem}{end}"))
}

/// The compiler options that hold for a file.
#[derive(Default)]
struct Settings<'g> {
    base: Option<String>,
    /// The mappings, and the directory that they count from without a `base`.
    paths: Option<(&'g Mappings, &'g str)>,
    conditions: &'g [Box<str>],
    suffixes: &'g [Box<str>],
    module: Option<&'g str>,
    resolution: Option<&'g str>,
    /// Mappings of a base that a nearer config replaces as a whole.
    replaced: Vec<&'g Mappings>,
    /// A config is there and cannot be read, so a mapping can lead any name anywhere.
    is_open: bool,
    /// The same for a config of a package that is not installed. It hardly maps the name of another package.
    has_unread_package: bool,
    /// The configs taken in so far.
    count: u32,
}

impl Settings<'_> {
    fn host(&self) -> Host {
        match (self.resolution, self.module) {
            _ if self.is_open => Host::Unknown,
            (Some("node16" | "nodenext"), _) | (None, Some("node16" | "node18" | "node20" | "nodenext")) => Host::Node,
            (Some("bundler"), _) | (None, Some("preserve")) => Host::Bundler,
            (Some("node" | "node10" | "classic"), _) | (None, Some("commonjs")) => Host::Old,
            _ => Host::Unknown,
        }
    }
}

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    /// Where modules are, by the file that imports, and the hash of what it writes.
    modules: RefCell<HashedMap<(FileId, u64), Lead<EcmaTarget>>>,
    /// Whether to look for browser replacements and `moduleSuffixes` of each imported file.
    has_replaced: OnceCell<bool>,
}

impl<'g> Resolver<'g> {
    pub(crate) fn ecma_import_target(&self, import: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        let import = import.map(|import| &self.facts.imports[import]);
        let loading = |own: &Import| Loading::of(own.kind.shared(self.facts), own.by_require());
        self.ecma_lead(self.file, from, import.map_or(Loading::Clause, loading)).map(EcmaTarget::file)
    }

    /// Where a specifier leads that a file writes.
    ///
    /// A file counts only if nothing that is tried before it can be there: neither one that the project lists nor one that
    /// nobody lists, which is what [`ImportResults::sought`] is for. An empty address is the one of the file itself.
    pub(super) fn ecma_lead(&self, from: FileId, specifier: &str, loading: Loading) -> Lead<EcmaTarget> {
        if specifier.is_empty() {
            return Lead::only(EcmaTarget::File(from));
        }
        let key = (from, hash_of((specifier, loading)));
        if let Some(known) = self.memory.ecma.modules.borrow().get(&key) {
            return known.clone();
        }
        let importer = self.reader.path_of(from);
        let directory = directory_of(importer).unwrap_or_default();
        let is_path = specifier.starts_with(['.', '/']);
        // About a path a config only says which ends to try.
        let is_settled = is_path && !self.has_replaced();
        let settings = if is_settled { Settings::default() } else { self.settings(directory) };
        let mut places = Places { suffixes: settings.suffixes, ..Places::default() };
        let otherwise = if is_path {
            self.file_behind(&join(directory, specifier), false, true, &mut places);
            EcmaTarget::Missing
        } else {
            self.named_module(importer, specifier, loading, &settings, &mut places)
        };
        if places.first.is_none() && !is_path {
            self.redirected(directory, specifier, loading, &mut places);
        }
        let lead = places.lead(otherwise);
        self.memory.ecma.modules.borrow_mut().insert(key, lead.clone());
        lead
    }

    /// Adds the file to which the options of the build lead a name.
    fn redirected(&self, directory: &str, name: &str, loading: Loading, places: &mut Places) {
        let Some(Manifest::Redirects(rows)) = self.reader.manifest(&format!("{directory}/.redirects")) else { return };
        let Some((_, paths)) = rows.iter().find(|(own, _)| *own == Name::new(name)) else { return };
        let path = &paths[usize::from(loading == Loading::Require)];
        if let Some(standing) = self.reader.standing(path) {
            self.take_file(standing, path, true, places);
        }
    }

    /// Adds the file that a path stands for, and those that other builds have in its place. False for none.
    fn file_behind(&self, path: &str, is_named: bool, is_usual: bool, places: &mut Places) -> bool {
        let end = beside(path).end;
        if self.first_file(path, 0..end, is_named, is_usual, places) {
            return true;
        }
        // The manifest in a folder says which file stands for it.
        let main = match self.reader.manifest(&format!("{path}/package.json")) {
            Some(Manifest::Package(package)) => self.main_file(package, is_usual, places),
            Some(_) => {
                places.add(EcmaTarget::Missing, is_usual);
                true
            }
            None => false,
        };
        main || self.first_file(path, end..usize::MAX, is_named, is_usual, places)
    }

    /// Adds the files that a package names for itself. A manifest in a folder that one of them names counts for nothing.
    fn main_file(&self, package: &Package, is_usual: bool, places: &mut Places) -> bool {
        let mut add = |entry: &str, is_usual| {
            self.first_file(&join(&package.directory, entry), 0..usize::MAX, true, is_usual, places)
        };
        let is_there = package.entries.iter().fold(false, |is_there, entry| add(entry, is_usual) || is_there);
        package.bundled.iter().fold(is_there, |is_there, entry| add(entry, false) || is_there)
    }

    /// Adds the first file among some of those that a path can stand for. With `moduleSuffixes` that is one for each,
    /// as every platform knows its own. A source that a manifest names is meant as it is written there.
    fn first_file(&self, path: &str, among: Range<usize>, is_named: bool, is_usual: bool, places: &mut Places) -> bool {
        let plain = [Box::default()];
        let is_source = is_named && [".ts", ".tsx", ".mts", ".cts"].iter().any(|end| path.ends_with(end));
        let suffixes = if is_source || places.suffixes.is_empty() { &plain } else { places.suffixes };
        let mut found: Vec<_> = suffixes.iter().filter_map(|suffix| self.seek(path, suffix, &among)).collect();
        // All suffixes come before the next extension, and every build stops at a file without one.
        found.sort_by_key(|(at, ..)| *at);
        let last = found.iter().position(|(.., is_plain)| *is_plain).map_or(found.len(), |plain| plain + 1);
        for (nth, (_, standing, path, _)) in found[..last].iter().enumerate() {
            self.take_file(*standing, path, is_usual && nth == 0, places);
        }
        !found.is_empty()
    }

    /// The first of these files with a suffix: its place among them, what stands there, and whether it has none.
    fn seek(&self, path: &str, suffix: &str, among: &Range<usize>) -> Option<(usize, Standing, String, bool)> {
        let tried = candidates(path, suffix).enumerate().skip(among.start).take(among.len());
        let standing = |(at, path): (usize, String)| Some((at, self.reader.standing(&path)?, path, suffix.is_empty()));
        let found = tried.filter_map(standing).next();
        let first = found.as_ref().map_or(among.end, |(at, ..)| *at);
        if first > among.start.max(beside(path).start) {
            self.sought.borrow_mut().push((path.into(), suffix.into(), first));
        }
        found
    }

    fn take_file(&self, standing: Standing, path: &str, is_usual: bool, places: &mut Places) {
        if let Standing::Closed(file) | Standing::File(file, None) = standing {
            self.reached.borrow_mut().push(file);
        }
        let Standing::File(mut file, mut language) = standing else {
            // The import leads there, and to no file that would come later.
            return places.add(EcmaTarget::Missing, is_usual);
        };
        let mut scripts = described_by(path).filter_map(|script| self.reader.file_at(&script));
        let script = scripts.find(|(_, language)| language.is_some());
        // Nobody reads this declaration file, and the script that it describes is there.
        if let (None, Some(described)) = (language, script) {
            (file, language) = described;
        }
        let target = match language.map(Language::family) {
            Some(Family::Ecma) => EcmaTarget::File(file),
            Some(Family::Scss) if crate::engine::facts::scss::module_sheet(path) => EcmaTarget::Styles(file),
            // Also if the engine reads it for another language, as SQL.
            _ if DATA.iter().any(|end| path.ends_with(end)) => EcmaTarget::Data(file),
            _ => EcmaTarget::Foreign(file),
        };
        places.add(target, is_usual);
        let names = self.has_replaced().then(|| names_of(path)).into_iter().flatten();
        let replaced = names.flat_map(|name| self.reader.replaced(name));
        let replaced = replaced.filter_map(|path| candidates(path, "").find_map(|path| self.reader.file_at(&path)));
        for (other, language) in script.into_iter().chain(replaced) {
            if language.is_some() {
                places.add(EcmaTarget::File(other), false);
            }
        }
    }

    fn has_replaced(&self) -> bool {
        *self.memory.ecma.has_replaced.get_or_init(|| self.reader.has_replaced())
    }

    /// Adds the places of a name that is no path. Without any it leads outside if nothing in the project can answer to it.
    fn named_module(
        &self,
        importer: &str,
        name: &str,
        loading: Loading,
        settings: &Settings<'g>,
        places: &mut Places,
    ) -> EcmaTarget {
        let directory = directory_of(importer).unwrap_or_default();
        let host = settings.host();
        let table = settings.paths.map_or(&[][..], |(table, _)| table.as_slice());
        let mapping = best_match(table.iter().map(|(pattern, places)| (pattern.as_ref(), places)), name);
        let base = settings.base.as_deref();
        let is_found = match (mapping, settings.paths) {
            (Some((_, star, targets)), Some((_, own))) => {
                let mut paths = targets.iter().map(|place| join(base.unwrap_or(own), &place.replacen('*', star, 1)));
                paths.any(|path| self.file_behind(&path, false, true, places))
            }
            _ => base.is_some_and(|base| self.file_behind(&join(base, name), false, true, places)),
        };
        if is_found {
            return EcmaTarget::Missing;
        }
        let by_require = OnceCell::new();
        let by_require = || *by_require.get_or_init(|| self.is_required(importer, loading, host));
        let state = |condition: &str| match (condition, host) {
            ("default", _) => Condition::Always,
            ("import" | "require", _) => match by_require() {
                Some(by_require) if by_require == (condition == "require") => Condition::Always,
                Some(_) => Condition::Never,
                None if condition == "import" => Condition::Usually,
                None => Condition::Sometimes,
            },
            // These are the compiler's own. Every other one is for some build.
            ("types", _) | ("node", Host::Node | Host::Old | Host::Unknown) => Condition::Usually,
            _ if settings.conditions.iter().any(|own| **own == *condition) => Condition::Usually,
            _ => Condition::Sometimes,
        };
        let found = self.package_file(directory, name, (&state, host), places);
        // A config says that such a name is the project's own, and the file is not there. A mapping that another config
        // replaces counts for nothing, but shows that the name is no package.
        let is_mapped = |table: &[(Box<str>, _)]| {
            let patterns = table.iter().map(|(pattern, _)| (pattern.as_ref(), ()));
            best_match(patterns, name).is_some_and(|(pattern, ..)| pattern != "*")
        };
        let is_own = settings.is_open
            || !self.is_of_package(directory, name, settings.has_unread_package)
            || is_mapped(table)
            || settings.replaced.iter().any(|table| is_mapped(table));
        if found == EcmaTarget::Outside && is_own {
            EcmaTarget::Missing
        } else {
            found
        }
    }

    /// Whether a name that leads to no file is one of a package: Node has the module, or a manifest around the importer
    /// asks for it. Any other one can be mapped into the project by a tool whose config nobody here reads. Without a
    /// manifest there is no such tool, so a name that a package can have is taken for one unless the project has such a path.
    fn is_of_package(&self, directory: &str, name: &str, has_unread_config: bool) -> bool {
        let (package, _) = name.split_at(end_of_package(name));
        if name.contains(':') || BUILT_IN.contains(&Name::new(package)) {
            return true;
        }
        if name.starts_with(['~', '#', '/']) || name.starts_with("@/") {
            return false;
        }
        let is_it = |asked: &str| asked == package || asked.strip_prefix("@types/") == Some(package);
        let around = || self.reader.rules().upwards(directory);
        let manifests = around().filter_map(|at| self.reader.manifest(&format!("{at}/package.json")));
        let mut has_manifest = false;
        let is_asked = manifests.inspect(|_| has_manifest = true).any(|manifest| match manifest {
            Manifest::Package(own) => own.dependencies.iter().any(|(asked, _)| is_it(asked)),
            _ => false,
        });
        let is_path = |at: &str| candidates(&join(at, name), "").any(|path| self.reader.file_at(&path).is_some());
        is_asked || !has_manifest && !has_unread_config && !around().any(is_path)
    }

    /// Whether an import takes what a package has for `require`, or nothing if the build decides.
    fn is_required(&self, importer: &str, loading: Loading, host: Host) -> Option<bool> {
        let ends = |ends: [&str; 2]| ends.iter().any(|end| importer.ends_with(end));
        let is_module = || {
            let mut around = self.reader.rules().upwards(directory_of(importer).unwrap_or_default());
            match around.find_map(|at| self.reader.manifest(&format!("{at}/package.json"))) {
                Some(Manifest::Package(package)) => Some(package.has_modules),
                Some(_) => None,
                None => Some(false),
            }
        };
        match (loading, host) {
            (Loading::Require, _) => Some(true),
            (Loading::Call, Host::Node) => Some(false),
            _ if ends([".mjs", ".mts"]) => Some(false),
            (Loading::Clause, _) if ends([".cjs", ".cts"]) => Some(true),
            (Loading::Call, _) if ends([".cjs", ".cts"]) => None,
            (Loading::Clause, Host::Node) => is_module().map(|is_module| !is_module),
            (_, Host::Bundler) => Some(false),
            // Without a word from a config, a tool can compile a clause to `require`, except in a package of modules.
            _ => is_module().filter(|is_module| *is_module).map(|_| false),
        }
    }

    /// The options of the nearest `tsconfig.json`.
    fn settings(&self, directory: &str) -> Settings<'g> {
        let mut settings = Settings::default();
        let mut around = self.reader.rules().upwards(directory);
        if let Some(nearest) = around.find_map(|at| self.reader.manifest(&format!("{at}/tsconfig.json"))) {
            self.take_in(nearest, &mut settings);
        }
        settings
    }

    /// Adds what a config says to what it starts from.
    fn take_in(&self, config: &'g Manifest, settings: &mut Settings<'g>) {
        settings.count += 1;
        let Manifest::Config(config) = config else { return settings.is_open = true };
        if settings.count > MAX_CONFIGS {
            return settings.is_open = true;
        }
        for base in &config.extends {
            match self.extended(config, base) {
                Some(base) => self.take_in(base, settings),
                None if base.starts_with('.') => settings.is_open = true,
                None => settings.has_unread_package = true,
            }
        }
        if let Some(base) = &config.base {
            settings.base = Some(join(&config.directory, base));
        }
        if let Some(paths) = &config.paths {
            settings.replaced.extend(settings.paths.replace((paths, &config.directory)).map(|(table, _)| table));
        }
        if let Some(conditions) = &config.conditions {
            settings.conditions = conditions;
        }
        if let Some(suffixes) = &config.suffixes {
            settings.suffixes = suffixes;
        }
        settings.module = config.module.as_deref().or(settings.module);
        settings.resolution = config.resolution.as_deref().or(settings.resolution);
    }

    /// The config behind `extends`: a path, or a file of an installed package.
    fn extended(&self, config: &Config, base: &str) -> Option<&'g Manifest> {
        let at = |path: String| {
            let inside = || self.reader.manifest(&format!("{path}/tsconfig.json"));
            let is_file = path.ends_with(".json");
            if is_file {
                self.reader.manifest(&path)
            } else {
                self.reader.manifest(&format!("{path}.json")).or_else(inside)
            }
        };
        if base.starts_with(['.', '/']) {
            return at(join(&config.directory, base));
        }
        let mut around = self.reader.rules().upwards(&config.directory);
        around.find_map(|directory| at(format!("{directory}/node_modules/{base}")))
    }

    /// Adds the files of a package that a name means: `kit`, `@scope/kit/part`, and `#part` in the package itself.
    fn package_file(
        &self,
        directory: &str,
        name: &str,
        (state, host): (&dyn Fn(&str) -> Condition, Host),
        places: &mut Places,
    ) -> EcmaTarget {
        let own =
            self.reader.rules().upwards(directory).find_map(|at| self.reader.manifest(&format!("{at}/package.json")));
        let own = if let Some(Manifest::Package(own)) = own { Some(own) } else { None };
        let mut inside = |package: &Package, map: &Json, key: &str| {
            mapped_places(map, key, &state, &mut |place, is_usual| {
                let is_usual = is_usual && (host != Host::Old || key.starts_with('#'));
                if place.starts_with('.') {
                    let path = join(&package.directory, place);
                    let is_there = self.file_behind(&path, true, is_usual, places);
                    // Without a word about the way to packages, a tool can try the suffixes for every path.
                    return is_there | (host == Host::Unknown && self.file_behind(&path, false, false, places));
                }
                if !key.starts_with('#') || place.starts_with('#') {
                    return false;
                }
                // Only `imports` can lead to another package.
                let mut elsewhere = Places { suffixes: places.suffixes, ..Places::default() };
                let otherwise = self.package_file(directory, place, (state, host), &mut elsewhere);
                let lead = elsewhere.lead(otherwise);
                let is_there = lead.target != EcmaTarget::Missing;
                lead.each().filter(|_| is_there).for_each(|target| places.add(target, is_usual));
                is_there
            });
        };
        if name.starts_with('#') {
            if let Some((own, map)) = own.and_then(|own| Some((own, own.imports.as_ref()?))) {
                inside(own, map, name);
            }
            return EcmaTarget::Missing;
        }
        let (package, part) = name.split_at(end_of_package(name));
        let known: Vec<_> = self.reader.packages(package).collect();
        // A package can import itself through its `exports`, and all others that the package manager links.
        let is_itself =
            |each: &Package| each.exports.is_some() && own.is_some_and(|own| own.directory == each.directory);
        let Some(meant) = known.iter().find(|each| is_itself(each) || self.reader.is_linked(&each.directory)) else {
            let is_linked = own.is_some_and(|own| own.dependencies.contains(&(package.into(), true)));
            let is_open = is_linked || !known.is_empty() || self.reader.has_unread_package();
            return if is_open { EcmaTarget::Missing } else { EcmaTarget::Outside };
        };
        if let Some(map) = &meant.exports {
            inside(meant, map, &format!(".{part}"));
            if host != Host::Old {
                return EcmaTarget::Missing;
            }
        }
        if !part.is_empty() {
            self.file_behind(&join(&meant.directory, &part[1..]), false, true, places);
        } else if !self.main_file(meant, true, places) {
            self.first_file(&join(&meant.directory, "index"), 0..usize::MAX, false, true, places);
        }
        EcmaTarget::Missing
    }
}
