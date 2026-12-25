//! Which package a Go import path means, from the manifests around the importing file.

use std::rc::Rc;

use super::builtins::go_origin;
use super::ty::{Module, Origin};
use super::*;
use crate::engine::tables::{directory_of, join, GoModule, ImportKindRow, ImportRow};

/// One import of one file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GoTarget {
    /// The package, and its first file in path order.
    Package(UnitId, Name, FileId),
    Outside(Origin),
    /// It names a directory of the project that has no readable Go file.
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
            (ImportKindRow::Namespace, Some(local), _) => local == name,
            (ImportKindRow::Namespace, None, GoTarget::Package(_, package, _)) => *package == name,
            (ImportKindRow::Namespace, None, _) => guessed_names(&row.from).any(|guess| guess == name),
            _ => false,
        });
        bound.map(|(_, target)| *target)
    }

    /// Packages whose exported names are bare names in the file.
    pub(super) fn dotted(&self) -> impl Iterator<Item = GoTarget> + '_ {
        self.rows.iter().filter(|(row, _)| row.kind == ImportKindRow::Star).map(|(_, target)| *target)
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

    /// The modules an import from `directory` can reach, each with its root directory: those of the nearest workspace,
    /// or else the nearest module.
    fn go_modules(&self, directory: &'g str) -> Vec<(&'g str, &'g GoModule)> {
        let upwards = || self.reader.rules().upwards(directory);
        let workspace = upwards().find_map(|each| self.reader.go_work(each));
        let mut modules: Vec<_> = workspace
            .into_iter()
            .flat_map(|work| &work.uses)
            .filter_map(|root| Some((root.as_ref(), self.reader.go_module(root)?)))
            .collect();
        if modules.is_empty() {
            modules.extend(upwards().find_map(|each| Some((each, self.reader.go_module(each)?))));
        }
        modules
    }

    fn go_target(&self, directory: &str, modules: &[(&str, &GoModule)], path: &str) -> GoTarget {
        let below = |prefix: &str| match path.strip_prefix(prefix)? {
            "" => Some("."),
            rest => rest.strip_prefix('/'),
        };
        let mut inside = false;
        for (root, module) in modules {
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
        if relative || modules.is_empty() {
            let at = join(if relative { directory } else { &self.reader.rules().root }, path);
            // The layout from before modules also lets a relative path name a file.
            let file = || if relative { self.go_package_of(&format!("{at}.go")) } else { None };
            if let Some(found) = self.go_package_at(&at).or_else(file) {
                return found;
            }
        }
        if inside || relative {
            GoTarget::Missing
        } else {
            GoTarget::Outside(go_origin(path))
        }
    }

    fn go_package_of(&self, path: &str) -> Option<GoTarget> {
        let directory = self.reader.rules().key(directory_of(path)?);
        let (file, _) = self.reader.file_at(path)?;
        let (_, package) = self.reader.go_files(directory).find(|(each, _)| *each == file)?;
        package.map(|(unit, name)| GoTarget::Package(unit, name, file))
    }

    /// The package in a directory, with its first file. A directory can hold stray files of another package, such as an
    /// ignored generator, so the clause that most files agree on wins.
    fn go_package_at(&self, directory: &str) -> Option<GoTarget> {
        let mut packages: Vec<(GoTarget, u32)> = Vec::new();
        for (file, package) in self.reader.go_files(self.reader.rules().key(directory)) {
            let package = package.map_or(GoTarget::Missing, |(unit, name)| GoTarget::Package(unit, name, file));
            let is_same = |known: &GoTarget| match (*known, package) {
                (GoTarget::Package(known, ..), GoTarget::Package(unit, ..)) => known == unit,
                (known, other) => known == other,
            };
            match packages.iter_mut().find(|(known, _)| is_same(known)) {
                Some((_, votes)) => *votes += 1,
                None => packages.push((package, 1)),
            }
        }
        // A file that nobody could read has no say, and of equals the first wins.
        let votes = |(package, votes): &(GoTarget, u32)| if *package == GoTarget::Missing { 0 } else { *votes };
        packages.into_iter().rev().max_by_key(votes).map(|(package, _)| package)
    }

    pub(super) fn go_package(&self, target: GoTarget) -> Resolution {
        match target {
            GoTarget::Package(unit, ..) => Resolution::Module(Module::Package(unit)),
            GoTarget::Outside(_) => Resolution::External,
            GoTarget::Missing => Resolution::Unresolved(Reason::MissingModule),
        }
    }
}
