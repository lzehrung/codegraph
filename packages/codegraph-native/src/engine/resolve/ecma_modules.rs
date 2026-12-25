//! Which file an ECMAScript specifier means: a path beside the file, a mapping of the compiler, or a package.

use super::ty::Module;
use super::*;
use crate::engine::facts::{Family, Import, Language};
use crate::engine::name::hash_of;
use crate::engine::tables::{
    best_match, directory_of, join, mapped_places, Condition, Config, Json, Manifest, Mappings, Package,
};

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

/// The conditions in the `exports` of a package that hold where nobody asks for another build, beside those that always
/// do.
const USUAL: [&str; 5] = ["types", "node", "node-addons", "module-sync", "module"];

/// A declaration file describes the script beside it, which is what a program runs.
const DECLARED: [(&str, &[&str]); 3] = [(".d.ts", &[".js", ".jsx"]), (".d.mts", &[".mjs"]), (".d.cts", &[".cjs"])];

/// The ends of files that hold code, and so can pass on what the project declares. All others are data.
const CODE: [&str; 13] =
    [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".vue", ".svelte", ".astro", ".mdx", ".html"];

/// How many configs one of them can take in. Ordinary ones take in two or three.
const MAX_CONFIGS: u32 = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EcmaTarget {
    File(FileId),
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
            Self::File(file) | Self::Foreign(file) | Self::Data(file) => ImportTarget::File(file),
            Self::Outside => ImportTarget::Outside,
            Self::Missing => ImportTarget::Missing,
        }
    }

    /// The module as a whole.
    pub(super) fn module(self) -> Resolution {
        match self {
            Self::File(file) => Resolution::Module(Module::File(file)),
            Self::Foreign(_) => Resolution::Unresolved(Reason::Unsupported),
            Self::Data(_) | Self::Outside => Resolution::External,
            Self::Missing => Resolution::Unresolved(Reason::MissingModule),
        }
    }
}

/// The places that a name can lead to, while they are looked for.
#[derive(Default)]
struct Places {
    /// The best one so far, with its rank: outside, in some builds, usual.
    first: Option<(u8, EcmaTarget)>,
    others: Vec<EcmaTarget>,
}

impl Places {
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
        Lead { target: self.first.map_or(otherwise, |(_, first)| first), others }
    }
}

/// The paths that `base` can stand for, best first.
fn candidates(base: &str) -> impl Iterator<Item = String> + use<'_> {
    let written = WRITTEN.iter().find_map(|(extension, stand_for)| Some((base.strip_suffix(extension)?, *stand_for)));
    let (stem, tried) = written.unwrap_or((base, &EXTENSIONS));
    let index = written.is_none().then(|| tried.iter().map(move |extension| format!("{base}/index{extension}")));
    let exact = written.is_none().then(|| base.to_string());
    exact
        .into_iter()
        .chain(tried.iter().map(move |extension| format!("{stem}{extension}")))
        .chain(index.into_iter().flatten())
}

/// The paths by which a manifest can name a file: as it is, without its end, and the folder that it stands for.
fn names_of(path: &str) -> impl Iterator<Item = &str> {
    let stem = path.strip_suffix(".js");
    [Some(path), stem, stem.and_then(|stem| stem.strip_suffix("/index"))].into_iter().flatten()
}

pub(crate) fn files_behind(path: &str) -> Vec<String> {
    candidates(path).collect()
}

/// The compiler options that hold for a file.
#[derive(Default)]
struct Settings<'g> {
    base: Option<String>,
    /// The mappings, and the directory that they count from without a `base`.
    paths: Option<(&'g Mappings, &'g str)>,
    conditions: &'g [Box<str>],
    /// Mappings of a base that a nearer config replaces as a whole.
    replaced: Vec<&'g Mappings>,
    /// A config is there and cannot be read, so a mapping can lead any name anywhere.
    is_open: bool,
    /// The configs taken in so far.
    count: u32,
}

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    /// Where modules are, by the file that imports, and the hash of what it writes.
    modules: RefCell<HashedMap<(FileId, u64), Lead<EcmaTarget>>>,
    /// Whether one of them is another module in other builds.
    pub(super) has_versions: Cell<bool>,
}

impl<'g> Resolver<'g> {
    pub(crate) fn ecma_import_target(&self, id: ImportId) -> Lead<ImportTarget> {
        let Import { from, by_require, .. } = &self.facts.imports[id];
        self.ecma_lead(self.file, from, *by_require).map(EcmaTarget::file)
    }

    pub(crate) fn ecma_export_target(&self, from: &str) -> Lead<ImportTarget> {
        self.ecma_lead(self.file, from, false).map(EcmaTarget::file)
    }

    /// `by_require` tells how the import is written, because a package can have another file for each way.
    pub(super) fn ecma_lead(&self, from: FileId, specifier: &str, by_require: bool) -> Lead<EcmaTarget> {
        let key = (from, hash_of((specifier, by_require)));
        if let Some(known) = self.memory.ecma.modules.borrow().get(&key) {
            return known.clone();
        }
        let directory = directory_of(self.reader.path_of(from)).unwrap_or_default();
        let sought_before = self.sought.borrow().len();
        let mut places = Places::default();
        let otherwise = if specifier.starts_with(['.', '/']) {
            self.file_behind(&join(directory, specifier), true, &mut places);
            EcmaTarget::Missing
        } else {
            self.named_module(directory, specifier, by_require, &mut places)
        };
        let lead = places.lead(otherwise);
        if lead.target != EcmaTarget::Missing {
            self.sought.borrow_mut().truncate(sought_before);
        }
        let Memory { modules, has_versions } = &self.memory.ecma;
        has_versions.set(has_versions.get() || lead.others.is_some());
        modules.borrow_mut().insert(key, lead.clone());
        lead
    }

    /// Adds the file that a path stands for, and those that other builds have in its place. False for none.
    fn file_behind(&self, path: &str, is_usual: bool, places: &mut Places) -> bool {
        let found = candidates(path).find_map(|path| Some((self.reader.file_at(&path)?, path)));
        let Some(((file, language), path)) = found else {
            self.sought.borrow_mut().push(path.into());
            return false;
        };
        let target = match language.map(Language::family) {
            Some(Family::Ecma) => EcmaTarget::File(file),
            None if !CODE.iter().any(|end| path.ends_with(end)) => EcmaTarget::Data(file),
            _ => EcmaTarget::Foreign(file),
        };
        places.add(target, is_usual);
        let described = DECLARED.iter().find_map(|(end, scripts)| Some((path.strip_suffix(end)?, *scripts)));
        let (stem, scripts) = described.unwrap_or_default();
        let scripts = scripts.iter().find_map(|end| self.reader.file_at(&format!("{stem}{end}")));
        let replaced = names_of(&path).flat_map(|name| self.reader.replaced(name));
        let replaced = replaced.filter_map(|path| candidates(path).find_map(|path| self.reader.file_at(&path)));
        for (other, language) in scripts.into_iter().chain(replaced) {
            if language.is_some() {
                places.add(EcmaTarget::File(other), false);
            }
        }
        true
    }

    /// Adds the places of a name that is no path. Without any it leads outside if nothing in the project can answer to it.
    fn named_module(&self, directory: &str, name: &str, by_require: bool, places: &mut Places) -> EcmaTarget {
        let settings = self.settings(directory);
        let table = settings.paths.map_or(&[][..], |(table, _)| table.as_slice());
        let mapping = best_match(table.iter().map(|(pattern, places)| (pattern.as_ref(), places)), name);
        let base = settings.base.as_deref();
        let is_found = match (mapping, settings.paths) {
            (Some((_, star, targets)), Some((_, own))) => {
                let mut paths = targets.iter().map(|place| join(base.unwrap_or(own), &place.replacen('*', star, 1)));
                paths.any(|path| self.file_behind(&path, true, places))
            }
            _ => base.is_some_and(|base| self.file_behind(&join(base, name), true, places)),
        };
        if is_found {
            return EcmaTarget::Missing;
        }
        let (written, other) = if by_require { ("require", "import") } else { ("import", "require") };
        let state = |condition: &str| {
            let is_asked = || settings.conditions.iter().any(|own| **own == *condition);
            match condition {
                "default" => Condition::Always,
                _ if condition == written => Condition::Always,
                _ if condition == other => Condition::Never,
                _ if USUAL.contains(&condition) || is_asked() => Condition::Usually,
                _ => Condition::Sometimes,
            }
        };
        let found = self.package_file(directory, name, &state, places);
        // A config says that such a name is the project's own, and the file is not there. A mapping that another config
        // replaces counts for nothing, but shows that the name is no package.
        let is_mapped = |table: &[(Box<str>, _)]| {
            let patterns = table.iter().map(|(pattern, _)| (pattern.as_ref(), ()));
            best_match(patterns, name).is_some_and(|(pattern, ..)| pattern != "*")
        };
        let is_own = settings.is_open || is_mapped(table) || settings.replaced.iter().any(|table| is_mapped(table));
        if found == EcmaTarget::Outside && is_own {
            EcmaTarget::Missing
        } else {
            found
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
                // A config of an installed package maps nothing into the project. One that a tool writes can.
                None => settings.is_open |= base.starts_with('.'),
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
        state: &dyn Fn(&str) -> Condition,
        places: &mut Places,
    ) -> EcmaTarget {
        let own =
            self.reader.rules().upwards(directory).find_map(|at| self.reader.manifest(&format!("{at}/package.json")));
        let own = if let Some(Manifest::Package(own)) = own { Some(own) } else { None };
        let mut inside = |package: &Package, map: &Json, key: &str| {
            mapped_places(map, key, &state, &mut |place, is_usual| {
                if place.starts_with('.') {
                    return self.file_behind(&join(&package.directory, place), is_usual, places);
                }
                if !key.starts_with('#') || place.starts_with('#') {
                    return false;
                }
                // Only `imports` can lead to another package.
                let mut elsewhere = Places::default();
                let otherwise = self.package_file(directory, place, state, &mut elsewhere);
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
        let end = name.match_indices('/').nth(usize::from(name.starts_with('@'))).map_or(name.len(), |(end, _)| end);
        let (package, part) = name.split_at(end);
        let known: Vec<_> = self.reader.packages(package).collect();
        // A package can import itself through its `exports`, and all others that the package manager links.
        let is_itself =
            |each: &Package| each.exports.is_some() && own.is_some_and(|own| own.directory == each.directory);
        let Some(meant) = known.iter().find(|each| is_itself(each) || self.reader.is_linked(&each.directory)) else {
            let is_linked = own.is_some_and(|own| own.linked.iter().any(|linked| **linked == *package));
            let is_open = is_linked || !known.is_empty() || self.reader.has_unread_package();
            return if is_open { EcmaTarget::Missing } else { EcmaTarget::Outside };
        };
        if let Some(map) = &meant.exports {
            inside(meant, map, &format!(".{part}"));
            return EcmaTarget::Missing;
        }
        let mut add = |entry: &str, is_usual| self.file_behind(&join(&meant.directory, entry), is_usual, places);
        if !part.is_empty() {
            add(&part[1..], true);
            return EcmaTarget::Missing;
        }
        let is_there = meant.entries.iter().fold(false, |is_there, entry| add(entry, true) || is_there);
        if !is_there {
            add("index", true);
        }
        for entry in &meant.bundled {
            add(entry, false);
        }
        EcmaTarget::Missing
    }
}
