//! The rows one file contributes. They are all that other files can learn about it.

use std::sync::Arc;

use super::{directory_of, join, FileId, Key, KeyHash, Manifest, PathKey, PathRules, Symbol, ThingKey, UnitId};
use crate::engine::facts::{
    has_parts, is_reachable, name_in, BaseKind, BuildTag, Decl, DeclKind, ExportTarget, Family, FileFacts, Flags, Import, ImportKind,
    ImportShape, Language, Meaning, Place, Print, Properties, Scope, ScopeKind, Standing, TypePath, Typing, Usage,
    GLOBAL_PATH,
};
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::rules::{DeclRole, ModuleName, Sharing};

/// Something in the facts of the file that others read there: a declaration, a base or a constraint.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Told {
    /// Its number among those of the file.
    pub at: u32,
    pub print: Print,
}

/// An edit can move it without changing anything for others.
impl PartialEq for Told {
    fn eq(&self, other: &Self) -> bool {
        self.print == other.print
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Row {
    /// A file as imports know it. Of several with one name the least rank counts. `inside` is the directory of a package.
    Module {
        rank: u8,
        inside: Option<PathKey>,
    },
    Space(PathKey),
    /// A part of a namespace, by its stable identity.
    Namespace(u64),
    SpaceEnd(usize),
    Decl {
        stable: u64,
        kind: DeclKind,
        flags: Properties,
        ty: ThingKey,
    },
    MemberName(Meaning, Name),
    /// Something that nobody understood stands where a declaration could: a name, or a whole file.
    Open,
    Item(Told),
    Base(Told),
    /// An attribute that a class gives its own values, by the identity of the declaration.
    Gives {
        class: ThingKey,
        stable: u64,
    },
    /// A block that adds to something elsewhere, and how it writes that.
    Adds(ThingKey, Told),
    Constraint(Told),
    Import(Arc<ImportShape>),
    Forward(Arc<crate::engine::facts::Forward>),
    Export(Arc<ExportRow>),
    Unit {
        unit: UnitId,
        package: Option<Name>,
        language: Language,
    },
    /// What must hold for a file to be built. Files that every build has do not say so.
    Conditions(Arc<[BuildTag]>),
    /// A file of a package that others can import.
    Importable {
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

/// Under which name a directory or package gives this file to imports.
fn module_rows(family: Family, path: &str, module: ModuleName, rules: &PathRules, rows: &mut Vec<(KeyHash, Row)>) {
    let (directory, name, rank) = match module {
        ModuleName::Directory { directory, name, rank } => (directory, name, rank),
        ModuleName::Qualified(name, _) => {
            // This file publishes a name. A trusting reader skips Row::Open, but must still see this file.
            rows.push((Key::QualifiedModule(family, name).into(), Row::Module { rank: 0, inside: None }));
            return;
        }
        ModuleName::Relative(_) => return,
    };
    let inside = directory_of(path).filter(|own| *own != directory).map(|own| rules.key(own));
    let name = Name::new(name);
    rows.push((Key::Module(family, rules.key(directory), name).into(), Row::Module { rank, inside }));
    rows.push((Key::AnyModule(family, name).into(), Row::Open));
    for each in rules.upwards(directory_of(path).unwrap_or_default()).filter(|each| each.len() > rules.root.len()) {
        let (Some(around), own) = (directory_of(each), rules.key(each)) else { continue };
        let name = Name::new(&each[around.len() + 1..]);
        rows.push((Key::Space(family, rules.key(around), name).into(), Row::Space(own)));
        rows.push((Key::SpacePath(own).into(), Row::SpaceEnd(each.len())));
        rows.push((Key::AnyModule(family, name).into(), Row::Open));
    }
}

impl Row {
    /// Whether all files that have such a row say the same, so that a new one is no news for those who asked.
    pub(super) fn is_one_for_all(&self) -> bool {
        matches!(self, Self::Space(_) | Self::Namespace(_))
    }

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
        let mut module_type = None;
        if let Some((language, module)) = language.and_then(|language| Some((language, (language.rules().module_name)(path, facts)?))) {
            if let ModuleName::Qualified(_, ty) = module {
                module_type = Some(ty);
            }
            module_rows(language.family(), path, module, rules, &mut rows);
        }
        let directory = rules.key(directory_of(path).unwrap_or_default());
        let Some(facts) = facts else {
            // It could belong to any package of its directory, or be a script whose names are global.
            let place = language.and_then(|language| {
                let place = match language.rules().sharing {
                    Sharing::Package => directory,
                    Sharing::Scripts => rules.key(&rules.root),
                    Sharing::Program | Sharing::File => return None,
                };
                Some(Key::Unread(language.family(), place))
            });
            rows.extend(place.map(|key| (key.into(), Row::Open)));
            let program = language.filter(|language| language.rules().sharing == Sharing::Program);
            let program = program.map(|language| UnitId::program(language.family()));
            rows.extend(program.map(|unit| (Key::Damaged(unit).into(), Row::File { language })));
            return Contribution::new(rows);
        };
        let package = facts.package.map(|name| facts.name(name));
        let family = facts.language.family();
        let unit = match facts.rules().sharing {
            Sharing::Package => UnitId::package(family, directory, package.unwrap_or(Name::new(""))),
            Sharing::Program => UnitId::program(family),
            Sharing::Scripts | Sharing::File => UnitId::file(file),
        };
        let conditions = (facts.rules().conditions)(path, facts.build_tag.as_ref());
        let mut contribution = Rows { file, facts, unit, conditions, rows };
        contribution.unit_rows(package);
        contribution.declarations();
        for view in &facts.projections {
            let Some(owner) = view.owner.or(module_type) else { continue };
            let decl = &facts.decls[view.decl];
            let key = Key::Projected(contribution.type_key(owner), facts.name(view.name), view.usage);
            let ty = contribution.type_key(decl.path);
            let row = Row::Decl { stable: decl.stable, kind: decl.kind, flags: view.flags, ty };
            contribution.push(key, row);
        }
        contribution.open_names();
        contribution.bases();
        contribution.constraints();
        contribution.given();
        contribution.imports_and_exports();
        // `mod kit;`, `#[path = "../kit.rs"] mod kit;`
        let is_whole =
            |import: &Import| import.kind == ImportKind::Whole && facts.scopes[import.scope].kind == ScopeKind::Module;
        for (id, import) in facts.imports.iter().filter(|(_, import)| is_whole(import)) {
            let source = join(directory_of(path).unwrap_or_default(), &import.from);
            let (around, last) = source.rsplit_once('/').unwrap_or(("", &source));
            let clause = Row::Import(Arc::new(facts.import_shape(id)));
            // A textual include can also be relative to a search root around the caller.
            // Store the possible paths here instead of searching every caller of the same basename.
            if facts.rules().takes_text && !import.from.starts_with(['/', '.']) {
                for root in rules.upwards(directory_of(path).unwrap_or_default()).skip(1) {
                    let source = join(root, &import.from);
                    let (dir, name) = source.rsplit_once('/').unwrap_or(("", &source));
                    contribution.push(Key::Source(family, rules.key(dir), rules.key(name)), clause.clone());
                }
            }
            contribution.push(Key::Source(family, rules.key(around), rules.key(last)), clause);
        }
        match (facts.rules().sharing, package) {
            (Sharing::Program, Some(package)) => contribution.push(Key::Package(unit, package), Row::Open),
            // Nobody can import what is only there for tests.
            (Sharing::Package, Some(package)) if !contribution.conditions.contains(&BuildTag::Test) => {
                let is_conditional = !contribution.conditions.is_empty();
                contribution.push(Key::Directory(family, directory), Row::Importable { unit, package, is_conditional });
            }
            (Sharing::Package, None) if facts.uses.len() > 0 => {
                contribution.push(Key::Unread(family, directory), Row::Open);
            }
            _ => {}
        }
        Contribution::new(contribution.rows)
    }

    /// What something contributes that nobody can or may read. It takes its path, and that is all.
    pub(crate) fn of_closed(rules: &PathRules, path: &str) -> Contribution {
        Contribution::new(vec![(Key::Path(rules.key(path)).into(), Row::Open)])
    }

    /// What a manifest contributes. Code can import it as well.
    pub(crate) fn of_manifest(rules: &PathRules, path: &str, text: Option<&str>) -> Contribution {
        let mut rows = vec![(Key::Path(rules.key(path)).into(), Row::File { language: None })];
        match Manifest::parse(path, text) {
            // One row for each directory, so that a new package is news only for those who ask for it.
            Some(Manifest::Linked(packages)) => {
                rows.extend(packages.iter().map(|each| (Key::Linked(rules.key(each)).into(), Row::Open)));
            }
            Some(manifest) => {
                let replaced = manifest.replaced();
                let row = |by: &str| Row::Replaced(by.into());
                rows.extend(replaced.iter().map(|(path, by)| (Key::Replaced(rules.key(path)).into(), row(by))));
                let is_replacing = !replaced.is_empty() || manifest.has_suffixes();
                rows.extend(is_replacing.then(|| (Key::Replacing.into(), Row::Open)));
                let names = manifest.factories().iter().flat_map(|factory| factory.split('.').enumerate());
                rows.extend(names.map(|(at, name)| (Key::Factory(Name::new(name), at > 0).into(), Row::Open)));
                let mut keys: Vec<KeyHash> =
                    manifest.names(path).into_iter().map(|name| Key::Named(name).into()).collect();
                keys.push(Key::Manifest(rules.key(path)).into());
                keys.sort_unstable();
                keys.dedup();
                let manifest = Arc::new(manifest);
                rows.extend(keys.into_iter().map(|key| (key, Row::Manifest(manifest.clone()))));
            }
            None => {}
        }
        Contribution::new(rows)
    }
}

impl Rows<'_> {
    fn push(&mut self, key: Key, row: Row) {
        self.rows.push((key.into(), row));
    }

    fn type_key(&self, path: TypePath) -> ThingKey {
        ThingKey::new(self.unit, self.file, path)
    }

    fn unit_rows(&mut self, package: Option<Name>) {
        self.push(Key::Unit(self.file), Row::Unit { unit: self.unit, package, language: self.facts.language });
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
        match scope {
            ScopeKind::Module if self.facts.is_module => Key::Name(self.unit, meaning, name),
            // Every file sees the top-level names of a script.
            ScopeKind::Module => Key::Name(UnitId::global(), meaning, name),
            _ if container == GLOBAL_PATH => Key::Name(UnitId::global(), meaning, name),
            // The names of a namespace are reached through it, like members.
            _ => Key::Member(self.type_key(container), meaning, name),
        }
    }

    fn open_names(&mut self) {
        let facts = self.facts;
        let mut keys = HashedSet::default();
        for (_, each) in facts.uses.iter().filter(|(_, each)| each.can_declare()) {
            // It can declare something in any scope around it, as `constructor(private name)` does inside a function.
            let around = facts.scopes_from(each.scope).map(|(_, scope)| scope);
            let is_inner = |scope: &&Scope| matches!(scope.kind, ScopeKind::Block | ScopeKind::Function);
            for scope in around.filter(|scope| !is_inner(scope)) {
                for meaning in Usage::Either.meaning(facts.rules()).each() {
                    let name = facts.name(each.name);
                    let key = self.key_of(scope.kind, scope.container, meaning, name);
                    if let Key::Member(holder, meaning, name) = key {
                        self.member_name(holder, meaning, name);
                    }
                    keys.insert(KeyHash::from(key));
                }
            }
            // It can also give something to a value whose class nobody knows here.
            keys.extend(self.facts.is_untyped.then(|| KeyHash::from(Key::Given(facts.name(each.name)))));
        }
        self.rows.extend(keys.into_iter().map(|key| (key, Row::Open)));
    }

    fn declarations(&mut self) {
        let facts = self.facts;
        let mut counts = HashedMap::<KeyHash, usize>::default();
        let conditional = if self.conditions.is_empty() { Flags::default() } else { Flags::CONDITIONAL };
        for (id, decl) in facts.decls.iter() {
            let member = decl.flags.has(Flags::MEMBER);
            if decl.narrows.is_some() || decl.kind == DeclKind::Label || !is_reachable(decl) {
                continue;
            }
            let name = facts.name(decl.name);
            // Nobody finds a declaration by its name that is replaced or inside a function, but an export can mean it, or a
            // term that was written before.
            let is_replaced = decl.flags.has(Flags::REPLACED)
                || decl.flags.has(Flags::TYPE_PARAMETER)
                || decl.flags.has(Flags::LOCAL) && !member;
            // A Go method stands at the top of its file and still belongs to its type.
            let scope = if member { ScopeKind::Type } else { facts.scopes[decl.scope].kind };
            let is_private = scope == ScopeKind::Namespace && !decl.flags.has(Flags::EXPORTED);
            // Thousands of files can have a part of one, and whoever names it asks for no more than the first.
            let is_space = decl.kind == DeclKind::Namespace && facts.rules().sharing == Sharing::Program;
            if is_space {
                self.push(Key::Namespace(self.type_key(decl.container), name), Row::Namespace(decl.stable));
            }
            for meaning in decl.meaning.each().filter(|_| !is_replaced && !is_private && !is_space) {
                if meaning == Meaning::TYPE && facts.rules().sharing == Sharing::Program {
                    self.push(Key::AnyType(self.unit, name), Row::Open);
                    if member {
                        self.push(Key::Nested(self.unit, name), Row::Open);
                    }
                }
                let key = self.key_of(scope, decl.container, meaning, name);
                if let Key::Member(holder, meaning, name) = key {
                    self.member_name(holder, meaning, name);
                }
                let key = KeyHash::from(key);
                if decl.flags.has(Flags::VARIANT) && decl.flags.has(Flags::LOOSE) {
                    // Nobody knows what has the name in the end.
                    self.rows.push((key, Row::Open));
                    continue;
                }
                let count = counts.entry(key).or_default();
                if *count < facts.rules().telling_decls {
                    *count += 1;
                    let meant = &facts.decls[facts.meant(id)];
                    let ty = self.type_key(meant.path);
                    let flags = meant.flags | conditional;
                    let row = Row::Decl { stable: meant.stable, kind: meant.kind, flags, ty };
                    if facts.has_decl_role(meant, DeclRole::RootExport) {
                        let program = UnitId::program(facts.language.family());
                        self.push(Key::Name(program, meaning, name), row.clone());
                    }
                    if decl.flags.has(Flags::EXTENSION) {
                        // Whoever sees the names of the class sees it, and of what holds the class.
                        let class = facts.scopes[decl.scope].decl.map(|class| facts.decls[class].container);
                        for holder in std::iter::once(decl.container).chain(class) {
                            let ty = self.type_key(holder);
                            let row = Row::Decl { stable: meant.stable, kind: meant.kind, flags, ty };
                            self.push(Key::Extension(self.unit, name), row);
                        }
                    }
                    if decl.container & GLOBAL_PATH != 0 && has_parts(facts, &facts.scopes[decl.scope]) {
                        let all = ThingKey::new(UnitId::global(), self.file, decl.container);
                        self.push(Key::Member(all, meaning, name), row.clone());
                    }
                    self.rows.push((key, row));
                }
            }
            let symbol = Symbol { file: self.file, stable: decl.stable };
            self.push(Key::Item(symbol), Row::Item(Told { at: id.index() as u32, print: facts.item_print(id) }));
        }
    }

    fn member_name(&mut self, holder: ThingKey, meaning: Meaning, name: Name) {
        if self.facts.rules().sharing == Sharing::Program {
            self.push(Key::MemberNames(holder), Row::MemberName(meaning, name));
        }
    }

    fn bases(&mut self) {
        let facts = self.facts;
        for (at, base) in facts.bases.iter().enumerate() {
            let (of, told) = (self.type_key(base.of), Told { at: at as u32, print: facts.base_print(base) });
            if let (BaseKind::Adds, Some(name)) = (base.kind, name_in(facts, base.term)) {
                self.push(Key::Adding(facts.name(facts.uses[name].name)), Row::Adds(of, told));
            }
            let key = match base.kind {
                BaseKind::Opens => Key::Opened,
                BaseKind::ReceiverUse(name) => Key::ReceiverUse(facts.name(name)),
                _ => Key::Bases(of),
            };
            self.push(key, Row::Base(told));
        }
    }

    fn constraints(&mut self) {
        for (at, bound) in self.facts.constraints.iter().enumerate() {
            let symbol = Symbol { file: self.file, stable: self.facts.decls[bound.decl].stable };
            let told = Told { at: at as u32, print: self.facts.term_print((), bound.term) };
            for index in bound.first..bound.end {
                self.push(Key::Constraint(symbol, index), Row::Constraint(told));
            }
        }
    }

    fn given(&mut self) {
        for name in &self.facts.given {
            self.push(Key::Given(self.facts.name(*name)), Row::Open);
        }
        let labels = self.facts.uses.iter().filter(|(_, each)| matches!(each.place, Place::Argument(_)));
        let quoted = self.facts.quotes.iter().map(|(name, _)| *name).chain(labels.map(|(_, each)| each.name));
        let quoted: HashedSet<_> = quoted.map(|name| self.facts.name(name)).collect();
        for name in quoted.into_iter().filter(|_| self.facts.is_untyped) {
            self.push(Key::Quoted(name), Row::Open);
        }
        if self.facts.is_untyped {
            self.attributes();
        }
    }

    /// What each class gives its own values, and the classes that extend several others, where the code of one meets the
    /// values of another.
    fn attributes(&mut self) {
        let facts = self.facts;
        // Where files share their names, others ask who has a method at all.
        let is_shared = facts.rules().sharing == Sharing::Program;
        let is_given = |decl: &&Decl| decl.flags.has(Flags::MEMBER) && (is_shared || decl.typing != Typing::Unknown);
        for decl in facts.decls.as_slice().iter().filter(is_given) {
            let row = Row::Gives { class: self.type_key(decl.container), stable: decl.stable };
            self.push(Key::Given(facts.name(decl.name)), row);
        }
        let written = facts.bases.iter().filter(|base| base.kind == BaseKind::Extends && base.at.is_some());
        let of: Vec<_> = written.map(|base| base.of).collect();
        for two in of.windows(2).filter(|two| two[0] == two[1]) {
            self.push(Key::Meeting, Row::Gives { class: self.type_key(two[0]), stable: 0 });
        }
    }

    fn imports_and_exports(&mut self) {
        let facts = self.facts;
        if let crate::engine::facts::PublicApi::Forwards(clauses) = &facts.public_api {
            for clause in clauses {
                self.push(Key::Imports(self.file), Row::Forward(clause.clone()));
            }
        }
        for (id, import) in facts.imports.iter().filter(|(_, import)| import.standing != Standing::Replaced) {
            let shape = facts.import_shape(id);
            let is_shared = facts.scopes[import.scope].kind == ScopeKind::Module;
            // An import binds its name in one file. Where files share a unit, a reader takes all imports of a file at once.
            let is_own_unit = self.unit == UnitId::file(self.file);
            let key = match shape.local {
                Some(local) if is_shared && is_own_unit => Key::Binding(self.unit, local),
                _ => Key::Imports(self.file),
            };
            self.push(key, Row::Import(Arc::new(shape)));
        }
        for (_, export) in facts.exports.iter() {
            let target = match &export.target {
                ExportTarget::Local(name) => ExportRow::Local(facts.name(*name)),
                ExportTarget::Own(decl) => ExportRow::Own(facts.decls[*decl].stable, facts.decls[*decl].meaning),
                ExportTarget::Open => ExportRow::Open,
                ExportTarget::From { from, imported } => ExportRow::From(from.clone(), facts.name(*imported)),
                ExportTarget::Namespace { from } => ExportRow::Namespace(from.clone()),
                // Whoever looks for a name asks the module what it passes on (`Passes`).
                ExportTarget::Star { .. } => continue,
            };
            if let Some(name) = export.name {
                self.push(Key::Export(self.file, facts.name(name)), Row::Export(Arc::new(target)));
            }
        }
    }
}
