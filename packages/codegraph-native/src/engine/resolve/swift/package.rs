//! Look up the nearest manifest through the reader, including misses. A
//! manifest edit can regroup unchanged files without changing their facts.
use super::*;
use crate::engine::tables::{directory_of, join};

struct Directory {
    root: String,
    key: PathKey,
    name: Name,
}

#[derive(Default)]
pub(super) struct Packages {
    roots: RefCell<HashedMap<FileId, Option<Rc<[Directory]>>>>,
    names: RefCell<HashedMap<FileId, Option<Name>>>,
}

impl Resolver<'_> {
    fn swift_targets(&self, file: FileId) -> Option<Rc<[Directory]>> {
        let cache = &self.memory.swift.packages.roots;
        if let Some(known) = cache.borrow().get(&file) { return known.clone(); }
        let rules = self.reader.rules();
        let dir = directory_of(self.reader.path_of(file))?;
        let manifest = rules.upwards(dir).find_map(|folder| {
            let (file, _) = self.reader.file_at(&format!("{folder}/Package.swift"))?;
            Some((file, folder))
        });
        let targets = manifest.map(|(manifest, folder)| {
            if let Some(Some(targets)) = cache.borrow().get(&manifest) { return targets.clone(); }
            let clauses = self.reader.imports(manifest).filter(|clause| clause.kind == ImportKind::Whole);
            let dirs: Rc<[_]> = clauses.filter_map(|clause| {
                let name = clause.local?;
                let root = join(folder, &clause.from);
                let key = rules.key(&root);
                Some(Directory { root, key, name })
            }).collect();
            cache.borrow_mut().insert(manifest, Some(dirs.clone()));
            dirs
        });
        cache.borrow_mut().insert(file, targets.clone());
        targets
    }

    pub(super) fn swift_package(&self, file: FileId) -> Option<Name> {
        let cache = &self.memory.swift.packages.names;
        if let Some(&known) = cache.borrow().get(&file) { return known; }
        let targets = self.swift_targets(file);
        let contains = |target: &&Directory| {
            self.reader.path_of(file).strip_prefix(&target.root).is_some_and(|rest| rest.starts_with('/'))
        };
        let mut matches = targets.iter().flat_map(|entries| entries.iter()).filter(contains);
        let package = match (matches.next(), matches.next()) {
            (Some(dir), None) => Some(dir.name),
            (Some(_), Some(_)) => None,
            _ if file == self.file => self.facts.package.map(|id| self.facts.name(id)),
            _ => self.reader.package_of(file),
        };
        cache.borrow_mut().insert(file, package);
        package
    }

    pub(super) fn swift_directory(&self, file: FileId, key: PathKey) -> Option<Name> {
        let dirs = self.swift_targets(file)?;
        let mut matches = dirs.iter().filter(|target| target.key == key);
        let name = matches.next()?.name;
        matches.next().is_none().then_some(name)
    }

    pub(super) fn swift_module_named(&self, file: FileId, name: Name) -> Option<Module> {
        if let Some(dirs) = self.swift_targets(file) {
            let mut matches = dirs.iter().filter(|target| target.name == name);
            if let Some(dir) = matches.next() {
                return matches.next().is_none().then_some(Module::Directory(dir.key));
            }
        }
        let mut files = self.reader.in_package(self.unit, name);
        files.find(|&candidate| self.swift_package(candidate) == Some(name)).map(Module::File)
    }

    pub(crate) fn swift_import(&self, id: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        if id.is_some_and(|id| self.facts.imports[id].kind == ImportKind::Whole) {
            let path = self.reader.path_of(self.file);
            let root = join(directory_of(path).unwrap_or_default(), from);
            return Lead::only(ImportTarget::Directory(self.reader.rules().key(&root)));
        }
        Lead::only(match self.swift_module_named(self.file, Name::new(from)) {
            Some(Module::File(file)) => ImportTarget::File(file),
            Some(Module::Directory(dir)) => ImportTarget::Directory(dir),
            _ => ImportTarget::Missing,
        })
    }
}
