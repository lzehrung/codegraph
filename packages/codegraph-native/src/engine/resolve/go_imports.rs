//! Which package a Go import path means, from the manifests around the importing file.

use std::rc::Rc;

use super::builtins::go_origin;
use super::ty::{Module, Origin};
use super::*;
use crate::engine::facts::ImportKind;
use crate::engine::tables::{directory_of, join, GoModule, ImportRow, Manifest};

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
pub(crate) struct GoImports<'g> {
    rows: Vec<(&'g ImportRow, GoTarget)>,
}

impl GoImports<'_> {
    pub(super) fn target(&self, import: ImportId) -> GoTarget {
        self.rows.get(import.index()).map_or(GoTarget::Missing, |(_, target)| *target)
    }

    /// The package that `name` means in the file. An import without an alias binds the name in the package clause,
    /// which for an outside package can only be guessed from its path.
    pub(super) fn named(&self, name: Name) -> Option<GoTarget> {
        let bound = self.rows.iter().find(|(row, target)| match (row.kind, row.local, target) {
            (ImportKind::Namespace, Some(local), _) => local == name,
            (ImportKind::Namespace, None, GoTarget::Package(_, package, _)) => *package == name,
            (ImportKind::Namespace, None, _) => guessed_names(&row.from).any(|guess| guess == name),
            _ => false,
        });
        bound.map(|(_, target)| *target)
    }

    /// Packages whose exported names are bare names in the file.
    pub(super) fn dotted(&self) -> impl Iterator<Item = GoTarget> + '_ {
        self.rows.iter().filter(|(row, _)| row.kind == ImportKind::Star).map(|(_, target)| *target)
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
    pub(super) fn own_go_imports(&self) -> Rc<GoImports<'g>> {
        self.go_imports_of(self.file)
    }

    pub(super) fn go_imports_of(&self, file: FileId) -> Rc<GoImports<'g>> {
        if let Some(known) = self.go_imports.borrow().get(&file) {
            return known.clone();
        }
        let directory = directory_of(self.reader.path_of(file)).unwrap_or_default();
        let modules = self.go_modules(directory);
        let rows = self.reader.imports(file).map(|row| (row, self.go_target(directory, &modules, &row.from))).collect();
        let imports = Rc::new(GoImports { rows });
        self.go_imports.borrow_mut().insert(file, imports.clone());
        imports
    }

    /// The modules of the nearest workspace, or else the nearest module.
    fn go_modules(&self, directory: &'g str) -> GoModules<'g> {
        let upwards = || self.reader.rules().upwards(directory);
        let mut modules = GoModules::default();
        match upwards().find_map(|each| self.reader.go_work(each)) {
            Some(Manifest::GoWork(work)) => {
                work.uses.iter().for_each(|root| modules.add(root, self.reader.go_module(root)));
            }
            unread => modules.is_open = unread.is_some(),
        }
        if modules.found.is_empty() {
            let nearest = upwards().find_map(|each| Some((each, self.reader.go_module(each)?)));
            nearest.into_iter().for_each(|(root, module)| modules.add(root, Some(module)));
        }
        modules
    }

    fn go_target(&self, directory: &str, modules: &GoModules, path: &str) -> GoTarget {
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
        let relative = path.starts_with('.');
        if relative || modules.found.is_empty() {
            let at = join(if relative { directory } else { &self.reader.rules().root }, path);
            // The layout from before modules also lets a relative path name a file.
            let file = || if relative { self.go_package_of(&format!("{at}.go")) } else { None };
            if let Some(found) = self.go_package_at(&at).or_else(file) {
                return found;
            }
        }
        if inside || relative || self.reader.may_lead_inside(path) {
            GoTarget::Missing
        } else {
            GoTarget::Outside(go_origin(path))
        }
    }

    fn go_package_of(&self, path: &str) -> Option<GoTarget> {
        let (file, _) = self.reader.file_at(path)?;
        let (_, unit, name) = self.reader.go_files(directory_of(path)?).find(|(each, ..)| *each == file)?;
        Some(GoTarget::Package(unit, name, file))
    }

    /// The package in a directory, with its first file. A directory can hold stray files of another package, such as an
    /// ignored generator, so the clause that most files agree on wins.
    fn go_package_at(&self, directory: &str) -> Option<GoTarget> {
        let mut packages: Vec<(UnitId, Name, FileId, u32)> = Vec::new();
        for (file, unit, name) in self.reader.go_files(directory) {
            match packages.iter_mut().find(|(known, ..)| *known == unit) {
                Some((.., votes)) => *votes += 1,
                None => packages.push((unit, name, file, 1)),
            }
        }
        // Of equals the first wins.
        let best = packages.into_iter().rev().max_by_key(|(.., votes)| *votes);
        let package = best.map(|(unit, name, file, _)| GoTarget::Package(unit, name, file));
        package.or_else(|| self.reader.has_unread(directory).then_some(GoTarget::Missing))
    }

    pub(super) fn go_package(&self, target: GoTarget) -> Resolution {
        match target {
            GoTarget::Package(unit, ..) => Resolution::Module(Module::Package(unit)),
            GoTarget::Outside(_) => Resolution::External,
            GoTarget::Missing => Resolution::Unresolved(Reason::MissingModule),
        }
    }
}
