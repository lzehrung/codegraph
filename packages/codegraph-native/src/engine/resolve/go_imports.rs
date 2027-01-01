//! Which package a Go import path means, from the manifests around the importing file.

use std::rc::Rc;

use super::go_builtins::go_origin;
use super::ty::{Module, Origin};
use super::*;
use crate::engine::facts::{Family, ImportKind, ImportShape};
use crate::engine::tables::{directory_of, go_manifest::Module as GoModule, join, Manifest};

/// One import of one file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GoTarget {
    /// The package, and its first file in path order.
    Package(UnitId, Name, FileId),
    Outside(Origin),
    /// It names a module of the project, which has no readable Go file there or is not one that the importer can reach.
    Missing,
}

impl GoTarget {
    pub(super) fn file(self) -> ImportTarget {
        match self {
            Self::Package(_, _, file) => ImportTarget::File(file),
            Self::Outside(_) => ImportTarget::Outside,
            Self::Missing => ImportTarget::Missing,
        }
    }
}

/// The imports of one file under the names they bind there.
#[derive(Default)]
pub(crate) struct GoImports {
    targets: Vec<GoTarget>,
    /// The first import that binds each name.
    named: HashedMap<Name, ImportId>,
    dotted: Vec<ImportId>,
}

impl GoImports {
    fn add(&mut self, row: &ImportShape, target: GoTarget) {
        let id = ImportId::new(self.targets.len());
        self.targets.push(target);
        let mut bind = |name| {
            self.named.entry(name).or_insert(id);
        };
        match (row.kind, row.local, target) {
            (ImportKind::Star, ..) => self.dotted.push(id),
            (ImportKind::Namespace, Some(local), _) => bind(local),
            // Without an alias it binds the name in the package clause, which for an outside package can only be
            // guessed from its path.
            (ImportKind::Namespace, None, GoTarget::Package(_, package, _)) => bind(package),
            (ImportKind::Namespace, None, _) => guessed_names(&row.from).for_each(bind),
            _ => {}
        }
    }

    pub(super) fn target(&self, import: ImportId) -> GoTarget {
        self.targets.get(import.index()).copied().unwrap_or(GoTarget::Missing)
    }

    /// The package that `name` means in the file.
    pub(super) fn named(&self, name: Name) -> Option<(ImportId, GoTarget)> {
        let import = *self.named.get(&name)?;
        Some((import, self.target(import)))
    }

    /// Packages whose exported names are bare names in the file.
    pub(super) fn dotted(&self) -> impl Iterator<Item = (ImportId, GoTarget)> + '_ {
        self.dotted.iter().map(|import| (*import, self.target(*import)))
    }
}

/// The modules that the imports of a directory can reach, each with its root directory.
#[derive(Default)]
struct GoModules<'g> {
    found: Vec<(&'g str, &'g GoModule)>,
    /// A manifest on the way could not be read, so an import that leads nowhere may still lead into the project.
    is_open: bool,
}

impl<'g> GoModules<'g> {
    fn add(&mut self, root: &'g str, manifest: Option<&'g Manifest>) {
        match manifest {
            Some(Manifest::GoModule(module)) => self.found.push((root, module)),
            Some(_) => self.is_open = true,
            None => {}
        }
    }
}

/// The package names that `path` can have by the conventions of the module system: `x/v2` and `gopkg.in/x.v2` are `x`,
/// and a repository called `go-x` or `x-go` often declares `x`.
fn guessed_names(path: &str) -> impl Iterator<Item = Name> + use<'_> {
    let is_version =
        |part: &str| part.strip_prefix('v').is_some_and(|rest| rest.chars().all(|each| each.is_ascii_digit()));
    let last = path.rsplit('/').find(|part| !is_version(part)).unwrap_or(path);
    let last = last.rsplit_once('.').filter(|(_, version)| is_version(version)).map_or(last, |(name, _)| name);
    let short = last.strip_prefix("go-").or_else(|| last.strip_suffix("-go")).or_else(|| last.strip_suffix(".go"));
    [Some(last), short, path.rsplit('/').next()].into_iter().flatten().map(Name::new)
}

impl<'g> Resolver<'g> {
    pub(crate) fn go_import_target(&self, import: ImportId) -> ImportTarget {
        self.go_imports_of(self.file).target(import).file()
    }

    /// Every import counts for the whole file, and no second one can have its name. So a term from another file never needs
    /// the import itself.
    pub(crate) fn go_import(&self, at: Written, import: ImportId) -> Resolution {
        if !at.is_own() {
            return Resolution::Unresolved(Reason::Unsupported);
        }
        self.go_package(self.go_imports_of(self.file).target(import))
    }

    pub(super) fn go_imports_of(&self, file: FileId) -> Rc<GoImports> {
        if let Some(known) = self.memory.go.imports.borrow().get(&file) {
            return known.clone();
        }
        let directory = directory_of(self.reader.path_of(file)).unwrap_or_default();
        let modules = self.go_modules(directory);
        let mut imports = GoImports::default();
        self.reader.imports(file).for_each(|row| imports.add(row, self.go_target(directory, &modules, &row.from)));
        let imports = Rc::new(imports);
        self.memory.go.imports.borrow_mut().insert(file, imports.clone());
        imports
    }

    /// The modules of the nearest workspace, or else the nearest module.
    fn go_modules(&self, directory: &'g str) -> GoModules<'g> {
        let upwards = || self.reader.rules().upwards(directory);
        let module_of = |directory: &str| self.reader.manifest(&format!("{directory}/go.mod"));
        let mut modules = GoModules::default();
        match upwards().find_map(|each| self.reader.manifest(&format!("{each}/go.work"))) {
            Some(Manifest::GoWork(work)) => {
                work.uses.iter().for_each(|root| modules.add(root, module_of(root)));
            }
            unread => modules.is_open = unread.is_some(),
        }
        if modules.found.is_empty() {
            let nearest = upwards().find_map(|each| Some((each, module_of(each)?)));
            nearest.into_iter().for_each(|(root, module)| modules.add(root, Some(module)));
        }
        modules
    }

    fn go_target(&self, directory: &str, modules: &GoModules, path: &str) -> GoTarget {
        if path.starts_with('.') {
            let at = join(directory, path);
            // A local import never goes through a replace or vendor map.
            return self
                .go_package_at(&at)
                .or_else(|| self.go_package_of(&format!("{at}.go")))
                .unwrap_or(GoTarget::Missing);
        }
        let below = |prefix: &str| match path.strip_prefix(prefix)? {
            "" => Some("."),
            rest => rest.strip_prefix('/'),
        };
        let mut inside = modules.is_open;
        for (root, module) in &modules.found {
            let own = below(&module.path).map(|rest| join(root, rest));
            inside |= own.is_some();
            let replaced = module.replacements.iter().filter_map(|(from, to)| Some(join(to, below(from)?)));
            let vendored = join(root, &format!("vendor/{path}"));
            if let Some(found) =
                own.into_iter().chain(replaced).chain([vendored]).find_map(|at| self.go_package_at(&at))
            {
                return found;
            }
        }
        if modules.found.is_empty() {
            let at = join(&self.reader.rules().root, path);
            if let Some(found) = self.go_package_at(&at) {
                return found;
            }
        }
        if inside || self.reader.may_lead_inside(path) {
            GoTarget::Missing
        } else {
            GoTarget::Outside(go_origin(path))
        }
    }

    fn go_package_of(&self, path: &str) -> Option<GoTarget> {
        let (file, _) = self.reader.file_at(path)?;
        let (_, unit, name, _) = self.reader.importable(Family::Go, directory_of(path)?).find(|(each, ..)| *each == file)?;
        Some(GoTarget::Package(unit, name, file))
    }

    /// The package in a directory, with its first file. A directory can hold stray files of another package, such as an
    /// ignored generator, so the files that every build has decide, and then the clause that most files agree on.
    fn go_package_at(&self, directory: &str) -> Option<GoTarget> {
        let mut packages: Vec<(UnitId, Name, FileId, (u32, u32))> = Vec::new();
        for (file, unit, name, is_conditional) in self.reader.importable(Family::Go, directory) {
            let at = packages.iter().position(|(known, ..)| *known == unit).unwrap_or_else(|| {
                packages.push((unit, name, file, (0, 0)));
                packages.len() - 1
            });
            let (.., votes) = &mut packages[at];
            *votes = (votes.0 + u32::from(!is_conditional), votes.1 + 1);
        }
        let most = packages.iter().map(|(.., votes)| *votes).max();
        let mut best = packages.into_iter().filter(|(.., votes)| Some(*votes) == most);
        match (best.next(), best.next()) {
            (Some((unit, name, file, _)), None) => Some(GoTarget::Package(unit, name, file)),
            (Some(_), Some(_)) => Some(GoTarget::Missing),
            _ => self.reader.has_unread(Family::Go, directory).then_some(GoTarget::Missing),
        }
    }

    pub(super) fn go_package(&self, target: GoTarget) -> Resolution {
        match target {
            GoTarget::Package(unit, _, file) => Resolution::Module(Module::Package(unit, file)),
            GoTarget::Outside(_) => Resolution::External,
            GoTarget::Missing => Resolution::Unresolved(Reason::MissingModule),
        }
    }
}
