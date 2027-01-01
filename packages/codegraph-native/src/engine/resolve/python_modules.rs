//! Which module a Python import means, from the directories around the importing file.
//!
//! Python looks in the directories of its path, and the text of a program does not say which these are. The one around the
//! outermost package of the importing file always counts, because the file could not be imported otherwise. Then come those
//! that the nearest project around it names, and those of the projects around that one.

use std::collections::HashMap;
use std::rc::Rc;

use super::python_members::Above;
use super::python_names::STANDARD_MODULES;
use super::ty::Module;
use super::*;
use crate::engine::facts::Family;
use crate::engine::rules::ModuleName;
use crate::engine::tables::{directory_of, Manifest, PathKey};

/// What a dotted name leads to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PythonTarget {
    /// A module, with the directory of its own modules if it is a package.
    File(FileId, Option<PathKey>),
    /// A package without a file of its own.
    Directory(PathKey),
    Outside,
    /// The project has something of the name, and nobody knows whether this leads there.
    Missing,
}

impl PythonTarget {
    pub(super) fn file(self, reader: &Reader<'_>) -> ImportTarget {
        match self {
            Self::File(file, _) => ImportTarget::File(file),
            Self::Directory(path) if reader.space_path(path).is_some() => ImportTarget::Directory(path),
            Self::Outside | Self::Directory(_) => ImportTarget::Outside,
            Self::Missing => ImportTarget::Missing,
        }
    }

    pub(super) fn module(self) -> Resolution {
        match self {
            Self::File(file, _) => Resolution::Module(Module::File(file)),
            Self::Directory(inside) => Resolution::Module(Module::Directory(inside)),
            Self::Outside => Resolution::External,
            Self::Missing => Resolution::Unresolved(Reason::MissingModule),
        }
    }

    pub(super) fn inside(self) -> Option<PathKey> {
        match self {
            Self::File(_, inside) => inside,
            Self::Directory(inside) => Some(inside),
            _ => None,
        }
    }
}

/// Where the imports of a directory start.
struct Roots {
    own: PathKey,
    /// Those of each project around it, the nearest first.
    others: Vec<Vec<PathKey>>,
}

#[derive(Default)]
pub(crate) struct Memory {
    leads: RefCell<HashedMap<(FileId, Name), PythonTarget>>,
    roots: RefCell<HashedMap<FileId, Rc<Roots>>>,
    /// What a module itself has under a name.
    pub(super) names: RefCell<HashedMap<(FileId, Name), Option<Resolution>>>,
    pub(super) orders: RefCell<HashedMap<ThingKey, Rc<[Above]>>>,
    pub(super) opened: RefCell<HashedMap<ThingKey, (bool, bool)>>,
    pub(super) meeting: RefCell<HashedMap<ThingKey, Rc<[Rc<[Above]>]>>>,
    /// What each class, or a value of it, has under a name.
    pub(super) members: RefCell<HashMap<(ThingKey, Name, bool), Resolution>>,
    pub(super) borrowed: RefCell<HashedMap<Symbol, bool>>,
    /// What the imports of all names bring to the file under a name.
    pub(super) starred: RefCell<HashedMap<Name, Option<(Resolution, Option<ImportId>)>>>,
    /// Whether every name of the file has a role.
    pub(super) is_clear: OnceCell<bool>,
}

/// The two names of the file that a package runs, and the two ends of any module. A package comes before a module, and code
/// before a stub that only describes it.
pub(crate) fn module_name(path: &str) -> Option<ModuleName<'_>> {
    let (directory, file) = path.rsplit_once('/')?;
    let (stem, is_stub) = match file.strip_suffix(".pyi") {
        Some(stem) => (stem, true),
        None => (file.strip_suffix(".py")?, false),
    };
    if stem == "__init__" {
        let (directory, name) = directory.rsplit_once('/')?;
        return Some(ModuleName::Directory { directory, name, rank: u8::from(is_stub) });
    }
    Some(ModuleName::Directory { directory, name: stem, rank: 2 + u8::from(is_stub) })
}

impl<'g> Resolver<'g> {
    /// The module that a file means by `package.module` or `..module`.
    pub(super) fn python_lead(&self, file: FileId, from: &str) -> PythonTarget {
        let key = (file, Name::new(from));
        if let Some(&known) = self.memory.python.leads.borrow().get(&key) {
            return known;
        }
        let name = from.trim_start_matches('.');
        let mut words = name.split('.').filter(|word| !word.is_empty());
        let start = match from.len() - name.len() {
            0 => self.python_start(file, words.next().unwrap_or_default()),
            dots => {
                let own = directory_of(self.reader.path_of(file)).unwrap_or_default();
                let around = self.reader.rules().upwards(own).nth(dots - 1);
                around.map_or(PythonTarget::Missing, |directory| self.python_package(directory))
            }
        };
        let found = words.fold(start, |at, word| match at {
            PythonTarget::Outside => at,
            _ => self.python_child(at, Name::new(word)).unwrap_or(PythonTarget::Missing),
        });
        self.memory.python.leads.borrow_mut().insert(key, found);
        found
    }

    /// The module of a name in a package.
    pub(super) fn python_child(&self, package: PythonTarget, name: Name) -> Option<PythonTarget> {
        self.python_module(package.inside()?, name)
    }

    fn python_module(&self, directory: PathKey, name: Name) -> Option<PythonTarget> {
        let first = self.reader.modules(Family::Python, directory, name).min_by_key(|(_, rank, _)| *rank);
        let file = first.map(|(file, _, inside)| PythonTarget::File(file, inside));
        file.or_else(|| self.reader.space(Family::Python, directory, name).map(PythonTarget::Directory))
    }

    /// The package that a directory is.
    fn python_package(&self, directory: &str) -> PythonTarget {
        let own = self.reader.rules().key(directory);
        let name = directory.rsplit_once('/');
        let found =
            name.and_then(|(around, name)| self.python_module(self.reader.rules().key(around), Name::new(name)));
        found.filter(|found| found.inside() == Some(own)).unwrap_or(PythonTarget::Directory(own))
    }

    /// What a file is for the names behind it.
    pub(super) fn python_file(&self, file: FileId) -> PythonTarget {
        let path = self.reader.path_of(file);
        let is_package = matches!(module_name(path), Some(ModuleName::Directory { rank: 0 | 1, .. }));
        let inside = directory_of(path).filter(|_| is_package).map(|directory| self.reader.rules().key(directory));
        PythonTarget::File(file, inside)
    }

    fn python_roots(&self, file: FileId) -> Rc<Roots> {
        if let Some(known) = self.memory.python.roots.borrow().get(&file) {
            return known.clone();
        }
        let rules = self.reader.rules();
        let directory = directory_of(self.reader.path_of(file)).unwrap_or_default();
        let is_plain = |directory: &str| matches!(self.python_package(directory), PythonTarget::Directory(_));
        let own = rules.upwards(directory).find(|each| is_plain(each)).unwrap_or(&rules.root);
        let of_project = |each: &'g str| {
            let known = match self.reader.manifest(&format!("{each}/pyproject.toml")) {
                Some(Manifest::Roots(roots)) => roots.clone(),
                // Without a word about it, a project can have its packages in one of these.
                Some(_) => vec![each.into(), format!("{each}/src").into()],
                None if each == &*rules.root => vec![each.into(), format!("{each}/src").into()],
                None => return None,
            };
            Some(known.iter().filter(|root| is_plain(root)).map(|root| rules.key(root)).collect::<Vec<_>>())
        };
        let others = rules.upwards(directory).filter_map(of_project).collect();
        let roots = Rc::new(Roots { own: rules.key(own), others });
        self.memory.python.roots.borrow_mut().insert(file, roots.clone());
        roots
    }

    /// The module or package that an absolute import starts with.
    fn python_start(&self, file: FileId, word: &str) -> PythonTarget {
        let (roots, name) = (self.python_roots(file), Name::new(word));
        let is_standard = STANDARD_MODULES.contains(&name);
        let own = self.python_module(roots.own, name);
        if let Some(own @ PythonTarget::File(..)) = own {
            return own;
        }
        for project in &roots.others {
            let mut found: Vec<_> = project.iter().filter_map(|root| self.python_module(*root, name)).collect();
            // A directory without a file only counts where nothing else has the name.
            if found.iter().any(|each| matches!(each, PythonTarget::File(..))) {
                found.retain(|each| matches!(each, PythonTarget::File(..)));
            }
            match found[..] {
                [] => {}
                [PythonTarget::File(..)] if is_standard => return PythonTarget::Missing,
                [PythonTarget::Directory(_)] if is_standard => {}
                [only] => return only,
                _ => return PythonTarget::Missing,
            }
        }
        match own {
            Some(own) if !is_standard => own,
            // Another program can start where the project has the name.
            _ if !is_standard && self.reader.has_module(Family::Python, name) => PythonTarget::Missing,
            _ => PythonTarget::Outside,
        }
    }
}
