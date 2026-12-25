//! The rows one file contributes. They are all that other files can learn about it.

use std::sync::Arc;

use super::{conditions_of, directory_of, FileId, Key, KeyHash, Manifest, PathRules, Symbol, TypeKey, UnitId};
use crate::engine::facts::{
    BaseShape, BuildTag, DeclKind, ExportTarget, Family, FileFacts, Flags, ImportKind, ItemShape, Language, Meaning,
    Place, ScopeKind, TermShape, TypePath, Usage, GLOBAL_PATH,
};
use crate::engine::name::{HashedMap, HashedSet, Name};

/// The name under which a package stands whose own name nobody knows. No package can be called that.
pub(super) const ANY_PACKAGE: &str = "*";

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Row {
    Decl {
        stable: u64,
        kind: DeclKind,
        flags: Flags,
        ty: TypeKey,
    },
    /// Something that nobody understood stands where a declaration could: a name, or a whole file.
    Open,
    Item(Arc<ItemShape>),
    Base(Arc<BaseShape>),
    Given(Arc<TermShape>),
    Import(Arc<ImportRow>),
    Export(Arc<ExportRow>),
    Star(Arc<str>),
    Unit {
        unit: UnitId,
        package: Option<Name>,
    },
    /// What must hold for a Go file to be built. Files that every build has do not say so.
    Conditions(Arc<[BuildTag]>),
    /// A file of a Go package that other packages can import.
    GoFile {
        unit: UnitId,
        package: Name,
        is_conditional: bool,
    },
    File {
        language: Option<Language>,
    },
    Location(Arc<str>),
    Manifest(Arc<Manifest>),
    Replaced(Arc<str>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ImportRow {
    pub from: Box<str>,
    pub kind: ImportKind<Name>,
    pub local: Option<Name>,
    pub by_require: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExportRow {
    /// The name under which the module itself knows it.
    Local(Name),
    /// A declaration of the module by its stable identity, and what its name can stand for.
    Own(u64, Meaning),
    /// Something that nobody here knows.
    Open,
    From(Box<str>, Name),
    Namespace(Box<str>),
}

/// The rows of one file, sorted by key. Rows under one key keep their source order.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Contribution(Arc<[(KeyHash, Row)]>);

impl Contribution {
    fn new(mut rows: Vec<(KeyHash, Row)>) -> Self {
        rows.sort_by_key(|(key, _)| *key);
        Self(rows.into())
    }

    pub(super) fn under(&self, key: KeyHash) -> impl Iterator<Item = &Row> + use<'_> {
        let from = self.0.partition_point(|(each, _)| *each < key);
        self.0[from..].iter().take_while(move |(each, _)| *each == key).map(|(_, row)| row)
    }

    pub(super) fn groups(&self) -> impl Iterator<Item = (KeyHash, &[(KeyHash, Row)])> {
        self.0.chunk_by(|(left, _), (right, _)| left == right).map(|group| (group[0].0, group))
    }

    pub(super) fn unit_of<'r>(mut rows: impl Iterator<Item = (FileId, &'r Row)>) -> Option<UnitId> {
        rows.find_map(|(_, row)| match row {
            Row::Unit { unit, .. } => Some(*unit),
            _ => None,
        })
    }
}

struct Rows<'a> {
    file: FileId,
    facts: &'a FileFacts,
    unit: UnitId,
    conditions: Vec<BuildTag>,
    rows: Vec<(KeyHash, Row)>,
}

impl Row {
    /// What a listed file contributes. `facts` is nothing for a file of another engine and for one without a text.
    pub(crate) fn of_file(
        rules: &PathRules,
        file: FileId,
        path: &str,
        language: Option<Language>,
        facts: Option<&FileFacts>,
    ) -> Contribution {
        let mut rows = vec![
            (Key::Path(rules.key(path)).into(), Row::File { language }),
            (Key::Location(file).into(), Row::Location(path.into())),
        ];
        let directory = rules.key(directory_of(path).unwrap_or_default());
        let Some(facts) = facts else {
            // It could belong to any package of its directory, or be a script whose names are global.
            let place = language.map(|language| match language.family() {
                Family::Go => directory,
                Family::Ecma => rules.key(&rules.root),
            });
            rows.extend(place.map(|place| (Key::Unread(place).into(), Row::Open)));
            return Contribution::new(rows);
        };
        let package = facts.package.map(|name| facts.name(name));
        let unit = match facts.language.family() {
            Family::Go => UnitId::package(directory, package.unwrap_or(Name::new(""))),
            Family::Ecma => UnitId::file(file),
        };
        let is_go = facts.language.family() == Family::Go;
        let conditions = if is_go { conditions_of(path, facts.build_tag.as_ref()) } else { Vec::new() };
        let mut contribution = Rows { file, facts, unit, conditions, rows };
        contribution.unit_rows(package);
        contribution.declarations();
        contribution.open_names();
        contribution.bases();
        contribution.given();
        contribution.imports_and_exports();
        match package {
            Some(package) if !path.ends_with("_test.go") => {
                let is_conditional = !contribution.conditions.is_empty();
                contribution.push(Key::Directory(directory), Row::GoFile { unit, package, is_conditional });
            }
            None if is_go && facts.uses.len() > 0 => {
                contribution.push(Key::Unread(directory), Row::Open);
            }
            _ => {}
        }
        Contribution::new(contribution.rows)
    }

    /// What a manifest contributes. Code can import it as well.
    pub(crate) fn of_manifest(rules: &PathRules, path: &str, text: Option<&str>) -> Contribution {
        let directory = rules.key(directory_of(path).unwrap_or_default());
        let mut rows = vec![(Key::Path(rules.key(path)).into(), Row::File { language: None })];
        if let Some(manifest) = Manifest::parse(path, text) {
            let manifest = Arc::new(manifest);
            let mut push = |key: Key| rows.push((key.into(), Row::Manifest(manifest.clone())));
            match manifest.as_ref() {
                Manifest::GoModule(module) => {
                    push(Key::GoModule(directory));
                    push(Key::ModuleName(Name::new(&module.path)));
                }
                Manifest::GoWork(_) => push(Key::GoWork(directory)),
                Manifest::Package(package) => {
                    push(Key::Package(directory));
                    package.name.iter().for_each(|name| push(Key::PackageName(Name::new(name))));
                    let replaced = package.replaced.iter().map(|(path, by)| (Key::Replaced(rules.key(path)), by));
                    rows.extend(replaced.map(|(key, by)| (key.into(), Row::Replaced(by.as_ref().into()))));
                }
                Manifest::Config(_) => push(Key::Config(rules.key(path))),
                // One row for each directory, so that a new package is news only for those who ask for it.
                Manifest::Linked(packages) => {
                    rows.extend(packages.iter().map(|each| (Key::Linked(rules.key(each)).into(), Row::Open)));
                }
                Manifest::Unread if path.ends_with("/go.work") => push(Key::GoWork(directory)),
                Manifest::Unread if path.ends_with("/go.mod") => push(Key::GoModule(directory)),
                Manifest::Unread if path.ends_with("/package.json") => {
                    push(Key::Package(directory));
                    push(Key::PackageName(Name::new(ANY_PACKAGE)));
                }
                Manifest::Unread => push(Key::Config(rules.key(path))),
            }
        }
        Contribution::new(rows)
    }
}

impl Rows<'_> {
    fn push(&mut self, key: Key, row: Row) {
        self.rows.push((key.into(), row));
    }

    fn type_key(&self, path: TypePath) -> TypeKey {
        TypeKey::new(self.unit, self.file, path)
    }

    fn unit_rows(&mut self, package: Option<Name>) {
        self.push(Key::Unit(self.file), Row::Unit { unit: self.unit, package });
        if !self.conditions.is_empty() {
            self.push(Key::Unit(self.file), Row::Conditions(self.conditions.as_slice().into()));
        }
        // The text of an opaque file is one error.
        if package.is_some() && !self.facts.errors.is_empty() {
            self.push(Key::Damaged(self.unit), Row::Open);
        }
    }

    /// The key under which others find a name declared in a scope of this kind with this container.
    fn key_of(&self, scope: ScopeKind, container: TypePath, meaning: Meaning, name: Name) -> Key {
        // The top-level names of a script are visible in every file.
        let is_own = self.facts.language.family() == Family::Go || self.facts.is_module;
        match scope {
            ScopeKind::Module if is_own => Key::Name(self.unit, meaning, name),
            ScopeKind::Module => Key::Name(UnitId::global(), meaning, name),
            _ if container == GLOBAL_PATH => Key::Name(UnitId::global(), meaning, name),
            // The names of a namespace are reached through it, like members.
            _ => Key::Member(self.type_key(container), meaning, name),
        }
    }

    fn open_names(&mut self) {
        let facts = self.facts;
        let mut keys = HashedSet::default();
        for (_, each) in facts.uses.iter().filter(|(_, each)| each.place == Place::Unplaced) {
            // What stands inside a function stays there.
            let mut around = facts.scopes_from(each.scope).map(|(_, scope)| scope);
            let outer = around.find(|scope| !matches!(scope.kind, ScopeKind::Block | ScopeKind::Head));
            let Some(scope) = outer.filter(|scope| scope.kind != ScopeKind::Function) else { continue };
            for meaning in Usage::Either.meaning(facts.language.family()).each() {
                keys.insert(KeyHash::from(self.key_of(scope.kind, scope.container, meaning, facts.name(each.name))));
            }
        }
        self.rows.extend(keys.into_iter().map(|key| (key, Row::Open)));
    }

    fn declarations(&mut self) {
        let facts = self.facts;
        // ECMAScript makes one thing of all declarations of a name, so one of them stands for the others. In Go a second
        // one is a mistake, and nobody knows which is meant. More rows than that would only slow down every lookup.
        let most = if facts.language.family() == Family::Ecma { 1 } else { 2 };
        let mut counts = HashedMap::<KeyHash, u8>::default();
        let conditional = if self.conditions.is_empty() { Flags::default() } else { Flags::CONDITIONAL };
        for (id, decl) in facts.decls.iter() {
            let local = decl.flags.has(Flags::LOCAL);
            let member = decl.flags.has(Flags::MEMBER);
            if decl.narrows.is_some() || decl.kind == DeclKind::Label || (local && !member) {
                continue;
            }
            let name = facts.name(decl.name);
            // A Go method stands at the top of its file and still belongs to its type.
            let scope = if member { ScopeKind::Type } else { facts.scopes[decl.scope].kind };
            for meaning in decl.meaning.each() {
                let key = KeyHash::from(self.key_of(scope, decl.container, meaning, name));
                let count = counts.entry(key).or_default();
                if *count < most {
                    *count += 1;
                    let meant = &facts.decls[facts.meant(id)];
                    let ty = self.type_key(meant.path);
                    let flags = meant.flags | conditional;
                    self.rows.push((key, Row::Decl { stable: meant.stable, kind: meant.kind, flags, ty }));
                }
            }
            let symbol = Symbol { file: self.file, stable: decl.stable };
            self.push(Key::Item(symbol), Row::Item(Arc::new(facts.item_shape(id))));
        }
    }

    fn bases(&mut self) {
        let facts = self.facts;
        for base in &facts.bases {
            self.push(Key::Bases(self.type_key(base.of)), Row::Base(Arc::new(facts.base_shape(base))));
        }
    }

    fn given(&mut self) {
        let facts = self.facts;
        for (name, value) in &facts.given {
            self.push(Key::Given(facts.name(*name)), Row::Given(Arc::new(facts.term_shape(*value))));
        }
    }

    fn imports_and_exports(&mut self) {
        let facts = self.facts;
        for (_, import) in facts.imports.iter() {
            let local = import.local.map(|name| facts.name(name));
            // Nobody knows the value of a name that is set again.
            let kind = if import.is_rebound { ImportKind::Dynamic } else { import.kind.shared(facts) };
            let by_require = import.by_require;
            let row = Row::Import(Arc::new(ImportRow { from: import.from.clone(), kind, local, by_require }));
            let is_shared = facts.scopes[import.scope].kind == ScopeKind::Module;
            let key = match (facts.language.family(), local) {
                // An ECMAScript import always spells the name it binds.
                (Family::Ecma, Some(local)) if is_shared => Key::Binding(self.unit, local),
                _ => Key::Imports(self.file),
            };
            self.push(key, row);
        }
        for (_, export) in facts.exports.iter() {
            let target = match &export.target {
                ExportTarget::Local(name) => ExportRow::Local(facts.name(*name)),
                ExportTarget::Own(decl) => ExportRow::Own(facts.decls[*decl].stable, facts.decls[*decl].meaning),
                ExportTarget::Open => ExportRow::Open,
                ExportTarget::From { from, imported } => ExportRow::From(from.clone(), facts.name(*imported)),
                ExportTarget::Namespace { from } => ExportRow::Namespace(from.clone()),
                ExportTarget::Star { from } => {
                    self.push(Key::Stars(self.file), Row::Star(from.as_ref().into()));
                    continue;
                }
            };
            if let Some(name) = export.name {
                self.push(Key::Export(self.file, facts.name(name)), Row::Export(Arc::new(target)));
            }
        }
    }
}
