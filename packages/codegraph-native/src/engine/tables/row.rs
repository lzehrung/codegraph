//! The rows one file contributes. They are all that other files can learn about it.

use std::sync::Arc;

use super::{directory_of, FileId, Key, KeyHash, Manifest, PathRules, Symbol, TypeKey, UnitId};
use crate::engine::facts::{
    BaseKind, BuildTag, DeclKind, Digest, ExportTarget, Family, FileFacts, Flags, ImportKind, Language, Meaning, Place,
    ScopeKind, TypePath, Usage, GLOBAL_PATH,
};
use crate::engine::name::{HashedMap, HashedSet, Name};

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Row {
    Decl {
        stable: u64,
        kind: DeclKind,
        flags: Flags,
        ty: TypeKey,
    },
    /// A name that no rule took stands where a declaration could.
    Open,
    /// Stands for the written types behind the declaration, which a reader may then look at.
    Item(Digest),
    /// The `nth` base written for the type.
    Base {
        kind: BaseKind,
        nth: u32,
        digest: Digest,
    },
    Import(Arc<ImportRow>),
    Export(Arc<ExportRow>),
    Star(Arc<str>),
    Unit {
        unit: UnitId,
        package: Option<Name>,
    },
    UnitFile {
        readable: bool,
        build_tag: Option<BuildTag>,
    },
    /// A file of a Go package that other packages can import; nothing when the file could not be read.
    GoFile(Option<(UnitId, Name)>),
    File {
        language: Option<Language>,
    },
    Manifest(Arc<Manifest>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ImportRow {
    pub from: Box<str>,
    pub kind: ImportKindRow,
    pub local: Option<Name>,
}

/// [`ImportKind`] with a name that means the same in every file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ImportKindRow {
    Namespace,
    Named(Name),
    Default,
    Whole,
    Star,
    Effect,
    Dynamic,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExportRow {
    /// The name under which the module itself knows it.
    Local(Name),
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
    rows: Vec<(KeyHash, Row)>,
}

impl Row {
    /// What a listed file contributes. `facts` is nothing for a file of another engine and for one that could not be
    /// read; the second makes its unit incomplete.
    pub(crate) fn of_file(
        rules: &PathRules,
        file: FileId,
        path: &str,
        language: Option<Language>,
        facts: Option<&FileFacts>,
    ) -> Contribution {
        let mut rows = vec![(Key::Path(rules.key(path)).into(), Row::File { language })];
        let directory = rules.key(directory_of(path).unwrap_or_default());
        let Some(facts) = facts else {
            if language == Some(Language::Go) {
                // Its package clause is unknown, so every package of the directory may miss declarations.
                rows.push((Key::Directory(directory).into(), Row::GoFile(None)));
            }
            return Contribution::new(rows);
        };
        let package = facts.package.map(|name| facts.name(name));
        let unit = match facts.language.family() {
            Family::Go => UnitId::package(directory, package.unwrap_or(Name::new(""))),
            Family::Ecma => UnitId::file(file),
        };
        let mut contribution = Rows { file, facts, unit, rows };
        contribution.unit_rows(package);
        contribution.declarations();
        contribution.open_names();
        contribution.bases();
        contribution.imports_and_exports();
        if let (Some(package), false) = (package, path.ends_with("_test.go")) {
            contribution.push(Key::Directory(directory), Row::GoFile(Some((unit, package))));
        }
        Contribution::new(contribution.rows)
    }

    pub(crate) fn of_manifest(rules: &PathRules, path: &str, text: &str) -> Contribution {
        let directory = rules.key(directory_of(path).unwrap_or_default());
        let mut rows = vec![(Key::Path(rules.key(path)).into(), Row::File { language: None })];
        if let Some(manifest) = Manifest::parse(path, text) {
            let manifest = Arc::new(manifest);
            let mut push = |key: Key| rows.push((key.into(), Row::Manifest(manifest.clone())));
            match manifest.as_ref() {
                Manifest::GoModule(_) => push(Key::GoModule(directory)),
                Manifest::GoWork(_) => push(Key::GoWork(directory)),
                Manifest::ModuleNames(names) => names.iter().for_each(|name| push(Key::ModuleName(Name::new(name)))),
            }
        }
        Contribution::new(rows)
    }
}

impl Rows<'_> {
    fn push(&mut self, key: Key, row: Row) {
        self.rows.push((key.into(), row));
    }

    fn unit_rows(&mut self, package: Option<Name>) {
        let readable = self.facts.errors.is_empty();
        let build_tag = self.facts.build_tag.clone();
        self.push(Key::Unit(self.file), Row::Unit { unit: self.unit, package });
        self.push(Key::UnitFiles(self.unit), Row::UnitFile { readable, build_tag });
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
            _ => Key::Member(TypeKey::new(self.unit, container), meaning, name),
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
        for (id, decl) in facts.decls.iter() {
            let local = decl.flags.has(Flags::LOCAL);
            let member = decl.flags.has(Flags::MEMBER);
            if decl.narrows.is_some() || decl.kind == DeclKind::Label || (local && !member) {
                continue;
            }
            let name = facts.name(decl.name);
            let stable = decl.stable;
            let ty = TypeKey::new(self.unit, decl.path);
            // A Go method stands at the top of its file and still belongs to its type.
            let scope = if member { ScopeKind::Type } else { facts.scopes[decl.scope].kind };
            for meaning in decl.meaning.each() {
                let row = Row::Decl { stable, kind: decl.kind, flags: decl.flags, ty };
                self.push(self.key_of(scope, decl.container, meaning, name), row);
            }
            self.push(Key::Item(Symbol { file: self.file, stable }), Row::Item(facts.item_digest(id)));
        }
    }

    fn bases(&mut self) {
        let mut counts: HashedMap<u64, u32> = HashedMap::default();
        for base in &self.facts.bases {
            let nth = counts.entry(base.of).or_default();
            let row = Row::Base { kind: base.kind, nth: *nth, digest: self.facts.term_digest(base.term) };
            *nth += 1;
            self.push(Key::Bases(TypeKey::new(self.unit, base.of)), row);
        }
    }

    fn imports_and_exports(&mut self) {
        let facts = self.facts;
        for (_, import) in facts.imports.iter() {
            let kind = match import.kind {
                ImportKind::Namespace => ImportKindRow::Namespace,
                ImportKind::Named(name) => ImportKindRow::Named(facts.name(name)),
                ImportKind::Default => ImportKindRow::Default,
                ImportKind::Whole => ImportKindRow::Whole,
                ImportKind::Star => ImportKindRow::Star,
                ImportKind::Effect => ImportKindRow::Effect,
                ImportKind::Dynamic => ImportKindRow::Dynamic,
            };
            let local = import.local.map(|name| facts.name(name));
            let row = Row::Import(Arc::new(ImportRow { from: import.from.clone(), kind, local }));
            let key = match (facts.language.family(), local) {
                // An ECMAScript import always spells the name it binds.
                (Family::Ecma, Some(local)) => Key::Binding(self.unit, local),
                _ => Key::Imports(self.file),
            };
            self.push(key, row);
        }
        for (_, export) in facts.exports.iter() {
            let target = match &export.target {
                ExportTarget::Local(name) => ExportRow::Local(facts.name(*name)),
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
