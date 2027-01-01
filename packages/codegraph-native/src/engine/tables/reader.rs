//! The only door to another file.

use std::cell::RefCell;
use std::collections::HashSet;

use super::{
    Clause, Contribution, Ends, ExportRow, FileId, Given, Key, KeyHash, Manifest, ManifestName, Modules, Package,
    PathKey, PathRules, Row, Symbol, Tables, ThingKey, Told, UnitId,
};
use crate::engine::arena::Id;
use crate::engine::facts::{
    name_in, tags_in, BaseKind, Binder, BuildTag, Condition, Decl, DeclId, DeclKind, Family, FileFacts, ImportId,
    ImportKind, ImportShape, Language, Lexical, List, Meaning, NameId, NameShape, Opening, Properties, ScopeKind, Signature, SignatureId, Tag,
    Term, TermId, TypePath, Typing, UseId,
};
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::rules::DeclRole;

/// Looks things up on behalf of one file and remembers every question. Whoever resolves a file has nothing else that
/// leads to another one.
pub(crate) struct Reader<'g> {
    tables: &'g Tables,
    modules: &'g dyn Modules,
    reads: RefCell<HashedSet<KeyHash>>,
    own: RefCell<HashedSet<Given>>,
    ends: RefCell<HashedMap<Given, Ends>>,
    holders: RefCell<HashedMap<ThingKey, (ThingKey, FileId)>>,
    /// Declarations that have a new name as well for this reader.
    pub renamed: Option<&'g Renamed>,
    /// Whether whatever nobody has read counts as empty, for a reader who wants to see the likely declaration.
    pub is_trusting: bool,
}

/// Declarations that somebody wants to give another name.
pub(crate) struct Renamed {
    pub members: HashSet<Symbol>,
    pub old: Name,
    pub new: Name,
    /// The uses that take it with them.
    pub sites: HashSet<(FileId, UseId)>,
}

/// What a result rests on. It holds as long as all of this is found again.
#[derive(Debug)]
pub(crate) struct Reads {
    /// Every key asked for, found or not, sorted.
    pub keys: Box<[KeyHash]>,
    /// The names of which a module says itself what they are.
    pub own: Box<[Given]>,
    /// Every other name that a module was asked for, with the places where it comes from, also if nobody has it.
    pub ends: Box<[(Given, Ends)]>,
}

/// A declaration that a lookup found. What it means takes another lookup: [`Reader::item`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Found {
    pub symbol: Symbol,
    pub kind: DeclKind,
    pub flags: Properties,
    /// The key of its members, if it is a type.
    pub ty: ThingKey,
}

/// Every declaration under one key.
#[derive(Debug, Default)]
pub(crate) struct Candidates {
    pub found: Vec<Found>,
    /// A name that no rule took may be one more, so nothing follows from an empty list.
    pub is_open: bool,
}

impl<'r> FromIterator<(FileId, &'r Row)> for Candidates {
    fn from_iter<T: IntoIterator<Item = (FileId, &'r Row)>>(rows: T) -> Self {
        let mut candidates = Self::default();
        for (file, row) in rows {
            match *row {
                Row::Decl { stable, kind, flags, ty } => {
                    candidates.found.push(Found { symbol: Symbol { file, stable }, kind, flags, ty });
                }
                Row::Open => candidates.is_open = true,
                _ => {}
            }
        }
        candidates
    }
}

/// What an import can come upon at a path.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Standing {
    /// A file, with its language if this engine owns it.
    File(FileId, Option<Language>),
    /// Something that nobody can or may read.
    Closed(FileId),
}

#[derive(Clone, Copy)]
pub(crate) struct FoundBase<'g> {
    pub kind: BaseKind,
    /// The type or the block that says so.
    pub of: TypePath,
    pub written: Written<'g>,
}

impl<'g> Reader<'g> {
    pub(crate) fn new(tables: &'g Tables, modules: &'g dyn Modules) -> Self {
        let (reads, own, ends) = Default::default();
        Self {
            tables,
            modules,
            reads,
            own,
            ends,
            holders: RefCell::default(),
            renamed: None,
            is_trusting: false,
        }
    }

    pub(crate) fn into_reads(self) -> Reads {
        let Self { reads, own, ends, .. } = self;
        let mut keys: Vec<_> = reads.into_inner().into_iter().collect();
        keys.sort_unstable();
        let (own, ends) = (own.into_inner().into_iter().collect(), ends.into_inner().into_iter().collect());
        Reads { keys: keys.into(), own, ends }
    }

    pub(crate) fn rules(&self) -> &'g PathRules {
        self.tables.rules()
    }

    pub(crate) fn path_of(&self, file: FileId) -> &'g str {
        let path = self.rows(Key::Location(file)).find_map(|(_, row)| match row {
            Row::Location(path) => Some(path.as_ref()),
            _ => None,
        });
        path.unwrap_or_default()
    }

    pub(in crate::engine) fn rows(&self, key: Key) -> impl Iterator<Item = (FileId, &'g Row)> + use<'g> {
        self.rows_at(key, None)
    }

    fn rows_at<'p>(&self, key: Key, at: Option<&'p str>) -> impl Iterator<Item = (FileId, &'g Row)> + use<'p, 'g> {
        // A file that nobody may read still stands in front of others.
        let is_trusting = self.is_trusting && !matches!(key, Key::Path(_));
        let key = KeyHash::from(key);
        self.reads.borrow_mut().insert(key);
        self.tables.rows_at(key, at).filter(move |(_, row)| !is_trusting || !matches!(row, Row::Open))
    }

    /// The declarations of a unit with this name and the one meaning.
    pub(crate) fn names(&self, unit: UnitId, meaning: Meaning, name: Name) -> Candidates {
        self.rows(Key::Name(unit, meaning, name)).collect()
    }

    /// The imports that bind the name in a module: several if each does on a way of its own.
    pub(crate) fn bindings(&self, unit: UnitId, name: Name) -> impl Iterator<Item = &'g ImportShape> + use<'g> {
        self.rows(Key::Binding(unit, name)).filter_map(|(_, row)| match row {
            Row::Import(import) => Some(import.as_ref()),
            _ => None,
        })
    }

    /// The declarations under a key with a name, and those that somebody wants to give the name.
    fn named(&self, name: Name, key: impl Fn(Name) -> Key, at: Option<&str>) -> Candidates {
        let mut known: Candidates = self.rows_at(key(name), at).collect();
        if let Some(Renamed { members, old, .. }) = self.renamed.filter(|renamed| renamed.new == name) {
            let own: Candidates = self.rows_at(key(*old), at).collect();
            known.found.extend(own.found.into_iter().filter(|each| members.contains(&each.symbol)));
        }
        known
    }

    pub(crate) fn members(&self, ty: ThingKey, meaning: Meaning, name: Name) -> Candidates {
        let (ty, at) = self.holder(ty);
        self.members_at(ty, meaning, name, at)
    }

    pub(crate) fn members_at(&self, ty: ThingKey, meaning: Meaning, name: Name, at: Option<&str>) -> Candidates {
        self.named(name, |name| Key::Member(ty, meaning, name), at)
    }

    pub(crate) fn member_rivals(&self, ty: ThingKey, meaning: Meaning, name: Name) -> bool {
        let key = KeyHash::from(Key::Member(ty, meaning, name));
        self.reads.borrow_mut().insert(key);
        self.renamed.is_some_and(|r| r.new == name) || self.tables.has_rivals(key)
    }

    /// A proven owner can read its rows from one file without changing the shared index.
    pub(crate) fn own_holder(&self, key: ThingKey, file: FileId) -> ThingKey {
        let root = ThingKey(key.0 & !1);
        let alias = ThingKey(crate::engine::name::hash_of((root, file)) & !1);
        self.holders.borrow_mut().insert(alias, (root, file));
        ThingKey(alias.0 | (key.0 & 1))
    }

    pub(crate) fn holder(&self, key: ThingKey) -> (ThingKey, Option<&'g str>) {
        let owner = self.holders.borrow().get(&ThingKey(key.0 & !1)).copied();
        owner.map_or((key, None), |(root, file)| (ThingKey(root.0 | (key.0 & 1)), Some(self.path_of(file))))
    }

    pub(crate) fn projected(&self, owner: ThingKey, name: Name, usage: crate::engine::facts::Usage) -> Candidates {
        let (owner, at) = self.holder(owner);
        self.named(name, |name| Key::Projected(owner, name, usage), at)
    }
    pub(crate) fn has_nested_type(&self, unit: UnitId, name: Name) -> bool {
        self.renamed.is_some() || self.rows(Key::Nested(unit, name)).next().is_some()
    }

    /// Whether the project gives a name to a type anywhere, or will.
    pub(crate) fn has_type(&self, unit: UnitId, name: Name) -> bool {
        self.renamed.is_some_and(|edit| edit.new == name) || self.rows(Key::AnyType(unit, name)).next().is_some()
    }

    pub(crate) fn member_names(&self, ty: ThingKey) -> impl Iterator<Item = (Meaning, Name)> + use<'g> {
        self.rows(Key::MemberNames(ty)).filter_map(|(_, row)| match *row {
            Row::MemberName(meaning, name) => Some((meaning, name)),
            _ => None,
        })
    }

    /// The functions of a name that can stand behind the dot of a value of another type.
    pub(crate) fn extensions(&self, unit: UnitId, name: Name) -> Candidates {
        self.named(name, |name| Key::Extension(unit, name), None)
    }

    /// Whether the settings of a project have the name of a declaration in them.
    pub(crate) fn is_in_settings(&self, name: Name) -> bool {
        self.rows(Key::Named(ManifestName::Used(name))).next().is_some()
    }

    /// The facts of a file whose rows lead into them. Whatever others can learn there is part of the print of the row.
    fn told(modules: &'g dyn Modules, file: FileId, told: &Told, term: impl Fn(&FileFacts) -> TermId) -> Written<'g> {
        let facts = modules.facts(file).expect("only a file with facts has such rows");
        let term = if told.print.is_whole() { term(facts) } else { Id::new(0) };
        Written { file, facts, term, is_own: false }
    }

    pub(crate) fn bases(&self, ty: ThingKey) -> impl Iterator<Item = FoundBase<'g>> + use<'g> {
        let (ty, at) = self.holder(ty);
        self.bases_of(Key::Bases(ty), at)
    }

    /// The types whose values some code can give any attribute.
    pub(crate) fn opened(&self) -> impl Iterator<Item = FoundBase<'g>> + use<'g> {
        self.bases_of(Key::Opened, None)
    }

    pub(crate) fn receiver_uses(&self, name: Name) -> impl Iterator<Item = Written<'g>> + use<'g> {
        self.bases_of(Key::ReceiverUse(name), None).map(|base| base.written)
    }

    fn bases_of(&self, key: Key, at: Option<&'g str>) -> impl Iterator<Item = FoundBase<'g>> + use<'g> {
        let modules = self.modules;
        self.rows_at(key, at).filter_map(move |(file, row)| {
            let Row::Base(told) = row else { return None };
            let written = Self::told(modules, file, told, |facts| facts.bases[told.at as usize].term);
            let base = &written.facts.bases[told.at as usize];
            Some(FoundBase { kind: base.kind, of: base.of, written })
        })
    }

    /// The blocks that add to something of this name, each with what it adds to as it is written there.
    pub(crate) fn adding(&self, name: Name) -> impl Iterator<Item = (ThingKey, Written<'g>)> + use<'g> {
        let modules = self.modules;
        self.rows(Key::Adding(name)).filter_map(move |(file, row)| {
            let Row::Adds(block, told) = row else { return None };
            Some((*block, Self::told(modules, file, told, |facts| facts.bases[told.at as usize].term)))
        })
    }

    pub(crate) fn constraint(&self, owner: Symbol, index: u32) -> Option<Written<'g>> {
        self.rows(Key::Constraint(owner, index)).find_map(|(file, row)| {
            let Row::Constraint(told) = row else { return None };
            Some(Self::told(self.modules, file, told, |facts| facts.constraints[told.at as usize].term))
        })
    }

    /// Whether code gives something to an outside name: `window.app = new App()`.
    pub(crate) fn is_given(&self, name: Name) -> bool {
        self.rows(Key::Given(name)).any(|(_, row)| matches!(row, Row::Open))
    }

    /// Whether a name stands somewhere as a string or as a label.
    pub(crate) fn is_quoted(&self, name: Name) -> bool {
        self.rows(Key::Quoted(name)).next().is_some()
    }

    /// The classes that give their own values something of this name, and what they declare with it.
    pub(crate) fn givers(&self, name: Name) -> impl Iterator<Item = (ThingKey, Symbol)> + use<'g> {
        self.classes(Key::Given(name))
    }

    /// The classes that extend several others.
    pub(crate) fn meeting(&self) -> impl Iterator<Item = ThingKey> + use<'g> {
        self.classes(Key::Meeting).map(|(class, _)| class)
    }

    fn classes(&self, key: Key) -> impl Iterator<Item = (ThingKey, Symbol)> + use<'g> {
        self.rows(key).filter_map(|(file, row)| match row {
            Row::Gives { class, stable } => Some((*class, Symbol { file, stable: *stable })),
            _ => None,
        })
    }

    pub(crate) fn item(&self, symbol: Symbol) -> Option<Item<'g>> {
        self.rows(Key::Item(symbol)).find_map(|(file, row)| {
            let Row::Item(told) = row else { return None };
            let place = Self::told(self.modules, file, told, |_| Id::new(0));
            let mut item = Item { place, ..Item::own(file, place.facts, Id::new(told.at as usize)) };
            if !told.print.is_whole() {
                (item.typing, item.signature) = (Typing::Unknown, None);
            }
            Some(item)
        })
    }

    pub(crate) fn export(&self, file: FileId, name: Name) -> impl Iterator<Item = &'g ExportRow> + use<'g> {
        self.rows(Key::Export(file, name)).filter_map(|(_, row)| match row {
            Row::Export(export) => Some(export.as_ref()),
            _ => None,
        })
    }

    /// Where a name comes from that a module gives to others, or nothing if the clauses of the module say it.
    pub(crate) fn ends(&self, asked: Given) -> Option<Ends> {
        if self.modules.passes(asked.module).clause(asked.name) == Some(Clause::Own) {
            self.own.borrow_mut().insert(asked);
            return None;
        }
        let find = || self.modules.passed().ends(self.modules, asked);
        Some(self.ends.borrow_mut().entry(asked).or_insert_with(find).clone())
    }

    pub(crate) fn imports(&self, file: FileId) -> impl Iterator<Item = &'g ImportShape> + use<'g> {
        self.rows(Key::Imports(file)).filter_map(|(_, row)| match row {
            Row::Import(import) => Some(import.as_ref()),
            _ => None,
        })
    }

    /// The clauses that load a file under a name in a directory, and the files that have them.
    pub(crate) fn sources(
        &self,
        family: Family,
        directory: PathKey,
        name: PathKey,
    ) -> impl Iterator<Item = (FileId, &'g ImportShape)> + use<'g> {
        self.rows(Key::Source(family, directory, name)).filter_map(|(file, row)| match row {
            Row::Import(import) => Some((file, import.as_ref())),
            _ => None,
        })
    }

    pub(crate) fn unit(&self, file: FileId) -> Option<UnitId> {
        Contribution::unit_of(self.rows(Key::Unit(file)))
    }

    pub(crate) fn package_of(&self, file: FileId) -> Option<Name> {
        self.rows(Key::Unit(file)).find_map(|(_, row)| match row {
            Row::Unit { package, .. } => *package,
            _ => None,
        })
    }

    pub(crate) fn language(&self, file: FileId) -> Option<Language> {
        self.rows(Key::Unit(file)).find_map(|(_, row)| match row {
            Row::Unit { language, .. } => Some(*language),
            _ => None,
        })
    }

    /// What must hold for a file to be built.
    pub(crate) fn conditions(&self, file: FileId) -> &'g [BuildTag] {
        let conditions = self.rows(Key::Unit(file)).find_map(|(_, row)| match row {
            Row::Conditions(conditions) => Some(conditions.as_ref()),
            _ => None,
        });
        conditions.unwrap_or_default()
    }

    /// Whether nobody could read some of the text of a package or of a program.
    pub(crate) fn is_damaged(&self, unit: UnitId) -> bool {
        self.rows(Key::Damaged(unit)).next().is_some()
    }

    /// The files of a program that nobody could read at all, by their paths.
    pub(crate) fn unread(&self, unit: UnitId) -> impl Iterator<Item = (&'g str, Language)> + '_ {
        self.rows(Key::Damaged(unit)).filter_map(|(file, row)| match row {
            Row::File { language } => Some((self.path_of(file), (*language)?)),
            _ => None,
        })
    }

    /// The importable files of a directory, each with its package and whether only some builds have it.
    pub(crate) fn importable(&self, family: Family, directory: &str) -> impl Iterator<Item = (FileId, UnitId, Name, bool)> + use<'g> {
        self.rows(Key::Directory(family, self.rules().key(directory))).filter_map(|(file, row)| match row {
            Row::Importable { unit, package, is_conditional } => Some((file, *unit, *package, *is_conditional)),
            _ => None,
        })
    }

    /// Whether a file that nobody could read may add to the names of a place: the directory of a package, or the root of
    /// the project for global names.
    pub(crate) fn has_unread(&self, family: Family, place: &str) -> bool {
        self.rows(Key::Unread(family, self.rules().key(place))).next().is_some()
    }

    /// What stands at a path.
    pub(crate) fn standing(&self, path: &str) -> Option<Standing> {
        self.rows(Key::Path(self.rules().key(path))).find_map(|(file, row)| match row {
            Row::File { language } => Some(Standing::File(file, *language)),
            Row::Open => Some(Standing::Closed(file)),
            _ => None,
        })
    }

    /// The files that a directory gives to imports under a name, each with its rank and, for a package, its directory.
    pub(crate) fn modules(
        &self,
        family: Family,
        directory: PathKey,
        name: Name,
    ) -> impl Iterator<Item = (FileId, u8, Option<PathKey>)> + use<'g> {
        self.rows(Key::Module(family, directory, name)).filter_map(|(file, row)| match row {
            Row::Module { rank, inside } => Some((file, *rank, *inside)),
            _ => None,
        })
    }

    /// The directory of a name in another one, for imports that go on from there.
    pub(crate) fn space(&self, family: Family, directory: PathKey, name: Name) -> Option<PathKey> {
        self.rows(Key::Space(family, directory, name)).find_map(|(_, row)| match row {
            Row::Space(inside) => Some(*inside),
            _ => None,
        })
    }

    /// A namespace in another one.
    pub(crate) fn namespace(&self, around: ThingKey, name: Name) -> Option<Symbol> {
        self.rows(Key::Namespace(around, name)).find_map(|(file, row)| match row {
            Row::Namespace(stable) => Some(Symbol { file, stable: *stable }),
            _ => None,
        })
    }

    pub(crate) fn in_package(&self, unit: UnitId, package: Name) -> impl Iterator<Item = FileId> + use<'g> {
        self.rows(Key::Package(unit, package)).map(|(file, _)| file)
    }

    pub(crate) fn qualified_module(&self, family: Family, name: Name) -> impl Iterator<Item = FileId> + use<'g> {
        self.rows(Key::QualifiedModule(family, name)).map(|(file, _)| file)
    }

    pub(crate) fn space_path(&self, key: PathKey) -> Option<&'g str> {
        self.rows(Key::SpacePath(key)).find_map(|(file, row)| match row {
            Row::SpaceEnd(end) => Some(&self.path_of(file)[..*end]),
            _ => None,
        })
    }

    /// Whether imports can have this name for anything in the project.
    pub(crate) fn has_module(&self, family: Family, name: Name) -> bool {
        self.rows(Key::AnyModule(family, name)).next().is_some()
    }

    /// The file at a path, and its language if this engine owns it.
    pub(crate) fn file_at(&self, path: &str) -> Option<(FileId, Option<Language>)> {
        match self.standing(path)? {
            Standing::File(file, language) => Some((file, language)),
            Standing::Closed(_) => None,
        }
    }

    /// What the manifest at a path says.
    pub(crate) fn manifest(&self, path: &str) -> Option<&'g Manifest> {
        self.rows(Key::Manifest(self.rules().key(path))).find_map(|(_, row)| match row {
            Row::Manifest(manifest) => Some(manifest.as_ref()),
            _ => None,
        })
    }

    pub(crate) fn build_directories(&self, file: FileId, marker: &'static str) -> impl Iterator<Item = &'g str> + '_ {
        self.build_manifests(file, marker).map(|(directory, _)| directory)
    }

    /// The file's build and those outside it, nearest first. Record the search even when a manifest is missing.
    pub(crate) fn build_manifests(
        &self, file: FileId, marker: &'static str,
    ) -> impl Iterator<Item = (&'g str, &'g Manifest)> + '_ {
        let directory = super::directory_of(self.path_of(file));
        directory.into_iter().flat_map(|dir| self.rules().upwards(dir))
            .filter_map(move |dir| Some((dir, self.manifest(&format!("{dir}/{marker}"))?)))
    }

    /// The packages of the project with a name, by path.
    pub(crate) fn packages(&self, name: &str) -> impl Iterator<Item = &'g Package> + use<'g> {
        self.rows(Key::Named(ManifestName::Package(Name::new(name)))).filter_map(|(_, row)| match row {
            Row::Manifest(manifest) => match manifest.as_ref() {
                Manifest::Package(package) => Some(package),
                _ => None,
            },
            _ => None,
        })
    }

    /// Whether some `package.json` can have any name, because nobody could read it.
    pub(crate) fn has_unread_package(&self) -> bool {
        self.rows(Key::Named(ManifestName::AnyPackage)).next().is_some()
    }

    /// Whether the package in a directory can be imported by its name from other packages.
    pub(crate) fn is_linked(&self, directory: &str) -> bool {
        self.rows(Key::Linked(self.rules().key(directory))).next().is_some()
    }

    /// Whether some config lets elements call what has this name: `"jsxFactory": "h"`, or `"dom.h"` for a member.
    pub(crate) fn is_factory(&self, name: Name, is_member: bool) -> bool {
        let is_named = |is_behind_dot| self.rows(Key::Factory(name, is_behind_dot)).next().is_some();
        !is_member && is_named(false) || is_named(true)
    }

    /// Whether a build can take another file for any path. Remember a miss: the first manifest that says so invalidates
    /// skipped lookups. On a hit, the individual reads already track the relevant edits.
    pub(crate) fn has_replaced(&self) -> bool {
        let key = Key::Replacing.into();
        let found = self.tables.rows(key).next().is_some();
        if !found {
            self.reads.borrow_mut().insert(key);
        }
        found
    }

    /// What a build for browsers takes in place of the file at a path.
    pub(crate) fn replaced(&self, path: &str) -> impl Iterator<Item = &'g str> + use<'g> {
        self.rows(Key::Replaced(self.rules().key(path))).filter_map(|(_, row)| match row {
            Row::Replaced(by) => Some(by.as_ref()),
            _ => None,
        })
    }

    /// Whether a module of the project itself could be behind an import path that names no file.
    pub(crate) fn may_lead_inside(&self, path: &str) -> bool {
        let ends = path.match_indices('/').map(|(end, _)| end).chain([path.len()]);
        let mut starts = ends.map(|end| ManifestName::Module(Name::new(&path[..end])));
        starts.any(|start| self.rows(Key::Named(start)).next().is_some())
    }
}

/// What a declaration says about itself.
#[derive(Clone, Copy)]
pub(crate) struct Item<'g> {
    pub symbol: Symbol,
    pub name: Name,
    pub kind: DeclKind,
    pub meaning: Meaning,
    pub flags: Properties,
    pub path: TypePath,
    /// The path of the type around it.
    pub container: TypePath,
    pub typing: Typing,
    pub signature: Option<SignatureId>,
    /// Any term of the declaration, as the place from which its signature is read.
    pub place: Written<'g>,
}

impl<'g> Item<'g> {
    pub(crate) fn has_decl_role(&self, role: DeclRole) -> bool {
        (self.place.facts.rules().declaration)(self.flags, role)
    }

    /// A declaration of the file that is being resolved, which needs no lookup.
    pub(crate) fn own(file: FileId, facts: &'g FileFacts, decl: DeclId) -> Self {
        let decl = &facts.decls[decl];
        Self {
            symbol: Symbol { file, stable: decl.stable },
            name: facts.name(decl.name),
            kind: decl.kind,
            flags: decl.flags,
            meaning: decl.meaning,
            path: decl.path,
            container: decl.container,
            typing: decl.typing,
            signature: decl.signature,
            place: Written::own(file, facts, Id::new(0)),
        }
    }

    /// What must hold for a build to have the declaration.
    pub(crate) fn conditions(&self) -> Vec<&'g Condition> {
        let facts = self.place.facts;
        let decl = facts.decl_with_stable(self.symbol.stable);
        decl.map_or(Vec::new(), |id| facts.conditions_at(facts.place_of(Binder::Decl(id))))
    }

    /// Whatever has the declaration as a member.
    pub(crate) fn owner(&self) -> Option<Symbol> {
        let facts = self.place.facts;
        let scope = facts.decls[facts.decl_with_stable(self.symbol.stable)?].scope;
        facts.scopes[scope].decl.map(|owner| Symbol { stable: facts.decls[owner].stable, ..self.symbol })
    }

    /// What each value of the type has at a place among its fields.
    pub(crate) fn nth_field(&self, at: usize) -> Option<Self> {
        let facts = self.place.facts;
        let is_field = |decl: &Decl| decl.kind == DeclKind::Variable && !decl.flags.has(crate::engine::facts::Flags::STATIC);
        let mut own = facts.decls.iter().filter(|(_, decl)| decl.container == crate::engine::facts::of_values(self.path) && is_field(decl));
        own.nth(at).map(|(id, _)| Self { place: self.place, ..Self::own(self.symbol.file, facts, id) })
    }

    pub(crate) fn written(&self, term: TermId) -> Written<'g> {
        self.place.at(term)
    }

    /// How many type parameters it has itself, for a function or a type that names them behind its own name.
    pub(crate) fn type_parameters(&self) -> usize {
        let facts = self.place.facts;
        facts.decl_with_stable(self.symbol.stable).map_or(0, |decl| facts.type_parameters(decl))
    }

    /// The number of the first of them ([`FileFacts::position`]).
    pub(crate) fn first_type_parameter(&self) -> usize {
        let facts = self.place.facts;
        facts.decl_with_stable(self.symbol.stable).map_or(0, |decl| facts.first_position(facts.decls[decl].scope))
    }
}

/// A term together with the file whose names it uses. It can only be walked downwards.
#[derive(Clone, Copy)]
pub(crate) struct Written<'g> {
    file: FileId,
    facts: &'g FileFacts,
    term: TermId,
    /// Whether the file is the one that is being resolved. Of any other one only what its rows tell counts.
    is_own: bool,
}

impl<'g> Written<'g> {
    pub(crate) fn own(file: FileId, facts: &'g FileFacts, term: TermId) -> Self {
        Self { file, facts, term, is_own: true }
    }

    pub(crate) fn file(&self) -> FileId {
        self.file
    }

    pub(crate) fn is_own(&self) -> bool {
        self.is_own
    }

    /// What tells the term from every other term of the generation.
    pub(crate) fn id(&self) -> (FileId, bool, TermId) {
        (self.file, self.is_own, self.term)
    }

    pub(crate) fn term(&self) -> Term {
        self.facts.terms[self.term]
    }

    pub(crate) fn hinted(&self) -> Term {
        let hints = &self.facts.hints;
        let at = hints.binary_search_by_key(&self.term.index(), |(id, _)| id.index());
        at.map_or_else(|_| self.term(), |i| hints[i].1)
    }

    pub(crate) fn at(&self, term: TermId) -> Self {
        Self { term, ..*self }
    }

    pub(crate) fn list(&self, list: List) -> impl Iterator<Item = Self> + use<'g> {
        let place = *self;
        self.facts.list(list).iter().map(move |&term| place.at(term))
    }

    /// What items of a list say besides their term, by their place in it.
    pub(crate) fn tags(&self, list: List) -> Vec<(usize, Tag<Name, u64>)> {
        let at = |item: &u32| *item as usize - list.range().start;
        tags_in(&self.facts.tags, list).iter().map(|(item, tag)| (at(item), tag.shared(self.facts))).collect()
    }

    pub(crate) fn signature(&self, id: SignatureId) -> &'g Signature {
        &self.facts.signatures[id]
    }

    /// The specifier of an import, what it takes, and whether it is a `require`.
    pub(crate) fn import(&self, id: ImportId) -> (&'g str, ImportKind<Name>, bool) {
        let import = &self.facts.imports[id];
        // What the name stands for later, only the file itself follows.
        let is_unknown = import.is_rebound && !self.is_own;
        let kind = if is_unknown { ImportKind::Dynamic } else { import.kind.shared(self.facts) };
        (&import.from, kind, import.by_require())
    }

    pub(crate) fn name(&self, id: UseId) -> NameShape {
        self.facts.name_shape(id)
    }

    pub(crate) fn spelling(&self, name: NameId) -> Name {
        self.facts.name(name)
    }

    /// The declaration of its own file that a bare name stands for by the scopes around it.
    pub(crate) fn declared(&self, id: UseId) -> Option<&'g Decl> {
        if let Lexical::Local(decl) = self.facts.uses[id].lexical { Some(self.decl(decl)) } else { None }
    }

    pub(crate) fn decl(&self, id: DeclId) -> &'g Decl {
        &self.facts.decls[id]
    }

    pub(crate) fn receiver_argument(self) -> Self {
        self.at(self.facts.receiver_argument(self.term))
    }

    /// How the file spells the name that a written type comes down to.
    pub(crate) fn type_text(&self) -> Option<&'g str> {
        name_in(self.facts, self.term).map(|id| self.facts.text(self.facts.uses[id].name))
    }

    /// Whether a name is spelled like that of a class, which is a custom that code follows.
    pub(crate) fn is_class_name(&self, id: UseId) -> bool {
        self.facts.text(self.facts.uses[id].name).starts_with(char::is_uppercase)
    }

    /// See [`FileFacts::openings`].
    pub(crate) fn openings(&self, id: UseId) -> impl Iterator<Item = (ScopeKind, Opening)> + use<'g> {
        self.facts.openings(id)
    }
}
