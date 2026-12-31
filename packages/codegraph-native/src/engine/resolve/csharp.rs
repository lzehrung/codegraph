//! C#'s rules for names: types, namespaces and what `using` brings.
//!
//! A bare name is looked for outwards, as the scopes around it say: in the types that hold it and in those that they
//! extend, then in the namespaces. In a block of a namespace, the names of the namespace come before those that a `using`
//! there brings. What nobody finds belongs to a package. A missing package is no doubt by itself, because two types of one
//! name in reach would not compile. It is one only where a package is asked before the project.
//! Members are in [`super::csharp_members`].

use std::collections::HashMap;
use std::sync::LazyLock;

use super::csharp_members::is_usable_bare;
use super::inheritance::Hits;
use super::overloads::Fit;
use super::*;
use crate::engine::answers::is_type;
use crate::engine::facts::csharp::{CONSTRUCTOR, TOP};
use crate::engine::facts::{of_values, Bound, DeclKind};
use crate::engine::name::HashedSet;
use crate::engine::tables::{directory_of, Candidates, FoundBase, Manifest, Written};

/// The policy used when C# asks about methods, inherited members or collection elements.
pub(super) struct Csharp<'a, 'g>(pub &'a Resolver<'g>);

impl<'g> std::ops::Deref for Csharp<'_, 'g> {
    type Target = Resolver<'g>;
    fn deref(&self) -> &Self::Target {
        self.0
    }
}

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    sources: RefCell<HashedMap<ThingKey, Rc<Sources>>>,
    names: RefCell<HashedMap<(ThingKey, Meaning, Name), Said>>,
    pub(super) hits: RefCell<HashedMap<(ThingKey, Meaning, Name), Rc<Hits>>>,
    /// The call of each name that is called or constructed, and the pattern of each name that one starts with.
    pub(super) terms: OnceCell<HashedMap<UseId, TermId>>,
    /// Whether other files belong to the project of this one.
    own_files: RefCell<HashedMap<FileId, bool>>,
}

/// Where a type or a block of a namespace has names from that it does not declare itself.
#[derive(Default)]
pub(super) struct Sources {
    /// The namespace that the block is a part of.
    pub own: Option<ThingKey>,
    /// The namespaces whose types a `using` brings.
    pub spaces: Vec<ThingKey>,
    /// The types that a type extends, or whose inner types and static members a `using` brings.
    pub types: Vec<ThingKey>,
    statics: OnceCell<HashedMap<(Meaning, Name), Vec<ThingKey>>>,
    extensions: OnceCell<HashedSet<ThingKey>>,
    /// The types of the namespaces of the platform that a `using` brings.
    known: Vec<&'static HashedSet<Name>>,
    /// Whether something from a package is among them.
    pub is_open: bool,
    /// Whether a tool can have written a part of one of them.
    pub is_partial: bool,
    /// Whether nobody knows what one of them is.
    pub is_lost: bool,
    /// Whether the project can have one that nobody knows.
    pub can_be_own: bool,
    /// The names that the project file gives to types. No code of the project declares them.
    aliases: Vec<Name>,
}

impl Sources {
    pub(super) fn imports_extension(&self, owner: ThingKey) -> bool {
        count(Work::PartsCompared, 1);
        self.extensions
            .get_or_init(|| {
                count(Work::PartsCompared, self.spaces.len() + self.types.len());
                self.spaces.iter().chain(&self.types).copied().collect()
            })
            .contains(&owner)
    }

    /// What is known about a name that none of them declares.
    fn rest(&self, name: Name) -> Said {
        let is_known = || self.known.iter().any(|types| types.contains(&name));
        match () {
            _ if self.aliases.contains(&name) => Said::Unread(Reason::Unsupported),
            // Another type of the name in a source that nobody could read would not compile.
            _ if is_known() => Said::Outside(None),
            _ if self.is_lost => Said::Unread(Reason::Unsupported),
            _ if self.is_open => Said::Outside(None),
            _ => Said::No,
        }
    }
}

/// Something that nobody understood could have the name.
pub(super) const LOST: Resolution = Resolution::Unresolved(Reason::Unsupported);

static OF_PLATFORM: LazyLock<HashMap<Vec<Name>, HashedSet<Name>>> = LazyLock::new(|| {
    let lines = include_str!("csharp_types.txt").lines().skip(1);
    let each = lines.filter_map(|line| line.split_once(' '));
    let parts = |space: &str| space.split('.').map(Name::new).collect();
    each.map(|(space, types)| (parts(space), types.split(' ').map(Name::new).collect())).collect()
});

/// What a namespace of the platform holds, if somebody has asked the platform.
fn types_in(space: Written) -> Option<&'static HashedSet<Name>> {
    let (mut path, mut next) = (Vec::new(), Some(space));
    while let Some(at) = next {
        let id = match at.term() {
            Term::Name(id) => id,
            // Before every namespace, `using System;` means `global::System`.
            Term::Space(TOP) if !path.is_empty() => break,
            _ => return None,
        };
        let shape = at.name(id);
        path.push(shape.name);
        next = shape.of.map(|of| at.at(of));
    }
    path.reverse();
    OF_PLATFORM.get(&path)
}

/// The directory of the project that a file belongs to. Without any project file, all files are one project.
fn project<'g>(reader: &Reader<'g>, file: FileId) -> Option<(&'g str, &'g [Box<str>])> {
    let directory = directory_of(reader.path_of(file))?;
    reader.rules().upwards(directory).find_map(|each| match reader.manifest(&format!("{each}/.csproj"))? {
        Manifest::Usings(usings) => Some((each, usings.as_slice())),
        _ => None,
    })
}

/// Whether two files are certainly built together. A project can use another one, and nobody here reads whether it does.
pub(crate) fn relation(reader: &Reader, one: FileId, other: FileId) -> Relation {
    let directory = |file| project(reader, file).map(|(directory, _)| directory);
    if one == other || directory(one) == directory(other) {
        Relation::Together
    } else {
        Relation::Unknown
    }
}

impl<'g> Resolver<'g> {
    pub(crate) fn csharp_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        if ask.name == Name::new(CONSTRUCTOR) {
            return self.csharp_constructed(&of.clone().value(), ask.usage);
        }
        let Ty::TypeName(ty) = of else {
            let said = self.csharp_of_value(ask, of);
            let is_passed =
                matches!(said, Said::No | Said::Given | Said::Outside(_)) && !matches!(ask.usage, Usage::Call(_));
            return if is_passed && self.is_extended(of, ask.name) { Said::Unread(Reason::Unsupported) } else { said };
        };
        let of = ty.as_ref().clone().unapplied();
        // `Box.Box(int)` in documentation, where a type inside of `Box` cannot have the name.
        let own = of.thing().and_then(|(_, symbol)| self.item_of(symbol?));
        let is_behind_type = matches!(of, Ty::Named { .. }) && matches!(ask.usage, Usage::Construct(_));
        if is_behind_type && own.is_some_and(|own| own.name == ask.name) {
            return self.csharp_constructed(&of, ask.usage);
        }
        let meaning = ask.usage.meaning(self.rules);
        let said = match of {
            // The scopes around a name ask for these. Only `global::` puts the namespace around all others before a dot.
            Ty::Inline(key, None) if key != self.csharp_top() => return self.csharp_block(ask, key, meaning),
            Ty::Inline(key, symbol) if symbol.is_some() => {
                let said = self.csharp_inside(ask, key, meaning);
                return if meaning == Meaning::VALUE {
                    self.unless_partial(said, (key, symbol), ask.name)
                } else {
                    said
                };
            }
            Ty::Inline(key, _) | Ty::Named { key, kind: DeclKind::Namespace, .. } => {
                self.csharp_held(key, ask.name, meaning)
            }
            Ty::Named { key, symbol, .. } => {
                self.unless_partial(self.csharp_inside(ask, key, meaning), (key, Some(symbol)), ask.name)
            }
            Ty::Outside(_) | Ty::Plain => Said::No,
            _ => return Said::Unread(Reason::UnknownReceiver),
        };
        self.or_of_package(ask, said)
    }

    /// What nobody in the project has behind a dot belongs to a package, unless something is missing.
    pub(super) fn or_of_package(&self, ask: &Ask, said: Said) -> Said {
        match said {
            Said::No | Said::Outside(None) => self.nearest([Said::Outside(None), self.csharp_beyond(ask)].into_iter()),
            said => said,
        }
    }

    /// The constructor of a type itself for so many arguments.
    pub(super) fn csharp_constructed(&self, ty: &Ty<'g>, usage: Usage) -> Said {
        let Some((key, _)) = ty.clone().unapplied().thing() else { return Said::No };
        let count = if let Usage::Construct(count) = usage { count } else { None };
        let all = self.csharp_declared(key, Name::new(CONSTRUCTOR), Meaning::VALUE).found;
        let takes = |each: &&Found| {
            let own = self.item_of(each.symbol).and_then(|item| Some(item.place.signature(item.signature?)));
            let is_right =
                |count| own.is_some_and(|own| own.min_args <= count && own.max_args.is_none_or(|most| count <= most));
            // Nothing else can be meant if there is only one.
            all.len() == 1 || count.is_none_or(is_right)
        };
        let found: Vec<_> = all.iter().filter(takes).copied().collect();
        self.thing(&found, Reason::SeveralMembers).map_or(Said::No, Said::Here)
    }

    /// The member that a literal or an attribute sets, or that a pattern asks for.
    pub(crate) fn csharp_key(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        let usage = self.facts.uses[id].usage;
        let ask = Ask { file: self.file, id: Some(id), name, usage, scope: None };
        let said = self.csharp_of_value(&ask, &self.eval_value(self.own(of)).dereferenced());
        self.answer(said, self.rules.undeclared.behind_dot)
    }

    /// Why a name that nothing around it has can be one of the project after all: nobody knows where the declarations of
    /// this file stand, or where one of the name does.
    pub(crate) fn csharp_beyond(&self, ask: &Ask) -> Said {
        // An `extension` block that nobody could read is one of the names that can be declared anywhere.
        let is_broken = || self.facts.given.iter().any(|name| self.facts.text(*name) == "extension");
        if self.reader.is_damaged(self.unit) {
            Said::Unread(Reason::IncompleteUnit)
        } else if is_broken() || self.reader.is_given(ask.name) {
            Said::Unread(Reason::Unsupported)
        } else {
            Said::No
        }
    }

    /// Whether a type around a name can have it from a package.
    pub(super) fn can_inherit(&self, id: UseId) -> bool {
        let name = self.name_of(id);
        self.types_around(self.own(TermId::new(0)), id).filter_map(|ty| ty.thing()).any(|(key, symbol)| {
            let is_open = || self.csharp_hits(key, name, Meaning::VALUE).is_open;
            symbol.is_some() && (is_open() || self.can_have_more(key, symbol, name))
        })
    }

    fn csharp_top(&self) -> ThingKey {
        ThingKey::new(self.unit, self.file, TOP)
    }

    fn is_of_project(&self, file: FileId) -> bool {
        let is_own = || relation(&self.reader, self.file, file) == Relation::Together;
        *self.memory.csharp.own_files.borrow_mut().entry(file).or_insert_with(is_own)
    }

    /// Whether the project of this file has a type itself of which a file of another project declares one as well.
    fn has_own(&self, other: FileId, path: TypePath) -> bool {
        let symbol = Symbol { file: other, stable: FileFacts::first_stable(of_values(path)) };
        self.item_of(symbol).filter(|ty| is_type(ty.kind)).is_some_and(|ty| {
            let known =
                self.type_key(other, ty.container).map(|holder| self.reader.members(holder, Meaning::TYPE, ty.name));
            known.is_some_and(|known| known.found.iter().any(|each| self.is_of_project(each.symbol.file)))
        })
    }

    /// Whether the code of this file sees what a file only shows to its project. Nobody reads which projects let others in.
    pub(super) fn csharp_assembly(&self, file: FileId) -> Fit {
        if self.is_of_project(file) {
            Fit::Yes
        } else {
            Fit::Unknown
        }
    }

    pub(super) fn sources(&self, key: ThingKey) -> Rc<Sources> {
        if let Some(known) = self.memory.csharp.sources.borrow().get(&key) {
            return known.clone();
        }
        // Whoever comes back here while it is being worked out must not run in a circle. In a program that compiles, that is
        // `class Box : IHolder<Box.Lid>`, which only asks for what `Box` declares itself.
        let open = Rc::new(Sources { is_lost: true, ..Sources::default() });
        self.memory.csharp.sources.borrow_mut().insert(key, open);
        let (mut found, mut bases) = (Sources::default(), self.bases(key));
        let is_own = |base: &FoundBase| self.is_of_project(base.written.file());
        let other = bases.iter().find(|base| !is_own(base)).map(|base| (base.written.file(), base.of));
        if other.is_some_and(|(file, path)| bases.iter().any(is_own) || self.has_own(file, path)) {
            bases.retain(is_own);
        }
        let is_top = bases.iter().any(|base| base.written.term() == Term::Space(TOP));
        if is_top {
            // A `global using` holds for every file of its project.
            let global = self.bases(self.csharp_top()).into_iter();
            bases.extend(global.filter(|base| self.is_of_project(base.written.file())));
        }
        for FoundBase { kind, written, .. } in bases {
            let ty = self.eval_value(written);
            let known = if kind == BaseKind::Embeds { types_in(written) } else { None };
            found.known.extend(known);
            let is_interface = || match kind {
                BaseKind::Implements => true,
                BaseKind::Either => self.is_interface(written, &ty),
                _ => false,
            };
            let is_declared = ty.clone().unapplied().thing().is_some();
            // The project can have a part of the namespace as well. A class sees nothing of its interfaces, and what the
            // project declares says itself that it is one.
            if !(known.is_some() && ty.is_of_platform() || !is_declared && is_interface()) {
                self.add_source(&mut found, kind, ty, Some(written));
            }
        }
        for using in project(&self.reader, self.file).into_iter().filter(|_| is_top).flat_map(|(_, usings)| usings) {
            // An alias brings one name, whether or not every build has it.
            if let Some((alias, _)) = using.trim_start_matches('?').split_once('=') {
                found.aliases.push(Name::new(alias));
                continue;
            }
            // Only some builds have it, or nobody can tell what it brings.
            if using.starts_with('?') {
                (found.is_lost, found.can_be_own) = (true, true);
                continue;
            }
            let (kind, path) = match using.strip_prefix("static ") {
                Some(path) => (BaseKind::Extends, path),
                None => (BaseKind::Embeds, &**using),
            };
            if kind == BaseKind::Embeds {
                found.known.extend(OF_PLATFORM.get(&path.split('.').map(Name::new).collect::<Vec<_>>()));
            }
            let top = Ty::Inline(self.csharp_top(), None).type_name();
            let behind = |of: Ty<'g>, part| {
                let found = self.member(&of, Name::new(part), Usage::Qualifier, self.file);
                if found == Resolution::External {
                    Ty::Outside(self.origin())
                } else {
                    self.type_of(found)
                }
            };
            self.add_source(&mut found, kind, path.split('.').fold(top, behind).value(), None);
        }
        dedup_types(&mut found.types);
        let found = Rc::new(found);
        self.memory.csharp.sources.borrow_mut().insert(key, found.clone());
        found
    }

    fn add_source(&self, found: &mut Sources, kind: BaseKind, ty: Ty<'g>, written: Option<Written<'g>>) {
        match ty.unapplied() {
            Ty::Inline(key, None) => found.own = Some(key),
            Ty::Named { key, kind: DeclKind::Namespace, .. } => found.spaces.push(key),
            // The project says what the first base is.
            Ty::Named { key, kind: of, symbol } if kind == BaseKind::Extends || of == DeclKind::Class => {
                found.types.push(key);
                found.is_partial |= self.item_of(symbol).is_some_and(|item| item.flags.has(Flags::PART));
            }
            Ty::Named { .. } => {}
            Ty::Outside(_) | Ty::Plain => found.is_open = true,
            _ => {
                found.is_lost = true;
                let is_type = kind != BaseKind::Embeds;
                found.can_be_own |= is_type && written.is_none_or(|written| self.can_declare(written));
            }
        }
    }

    /// Whether the project can have the type that a base names, although nobody knows which one it is.
    fn can_declare(&self, base: Written<'g>) -> bool {
        self.reader.is_damaged(self.unit) || base_name(base).is_none_or(|(base, id)| self.is_own_name(base, id))
    }

    /// Whether the project gives the name of a base to something itself: to a type anywhere, or with an alias around the base
    /// or in a project file.
    fn is_own_name(&self, base: Written<'g>, id: UseId) -> bool {
        let NameShape { name, of, bound, .. } = base.name(id);
        let is_alias = || self.blocks_around(base, id).any(|block| block.aliases.contains(&name));
        matches!(bound, Bound::Here(_)) || self.reader.has_type(self.unit, name) || of.is_none() && is_alias()
    }

    /// What the namespaces around a base bring.
    fn blocks_around(&self, base: Written<'g>, id: UseId) -> impl Iterator<Item = Rc<Sources>> + use<'_, 'g> {
        self.types_around(base, id).filter_map(|around| match around {
            Ty::Inline(block, None) => Some(self.sources(block)),
            _ => None,
        })
    }

    /// Whether a base that is only named like an interface is one. What certainly comes from a package is, and so is one of .NET
    /// whose namespace is in reach, whatever nobody can read of the project: all that these namespaces have under such a name
    /// are interfaces, apart from two types that nobody can extend. A name that the project gives to something itself says
    /// nothing, unless everything around is read and the name leads to a package.
    fn is_interface(&self, base: Written<'g>, ty: &Ty<'g>) -> bool {
        let Some((base, id)) = base_name(base) else { return false };
        let NameShape { name, of, .. } = base.name(id);
        if let Some(space) = of {
            return ty.is_of_platform() || types_in(base.at(space)).is_some_and(|types| types.contains(&name));
        }
        let mut blocks = self.blocks_around(base, id);
        if self.is_own_name(base, id) {
            return self.meaning(base, id) == Resolution::External && !blocks.any(|block| block.is_lost);
        }
        ty.is_of_platform() || blocks.any(|block| block.known.iter().any(|types| types.contains(&name)))
    }

    /// What a namespace or a type declares under a name itself.
    pub(super) fn csharp_declared(&self, key: ThingKey, name: Name, meaning: Meaning) -> Candidates {
        let mut known = self.reader.members(key, meaning, name);
        let is_own = |each: &Found| self.is_of_project(each.symbol.file);
        // A `global using` gives a name to the files of its project, and any other type of the name counts there first.
        known.found.retain(|each| !each.flags.has(Flags::ALIAS) || is_own(each));
        // The same goes for a type that two projects have: the other one can have members that the own one lacks.
        let other = known.found.iter().find(|each| !is_own(each)).map(|each| each.symbol);
        let is_twice = |other: Symbol| {
            let path = || self.item_of(other).map(|item| item.container);
            known.found.iter().any(is_own) || path().is_some_and(|path| self.has_own(other.file, path))
        };
        if other.is_some_and(is_twice) {
            known.found.retain(is_own);
        }
        // Examples are often programs of one file, and each of them can have a type of the name.
        let is_here = |each: &Found| each.symbol.file == self.file && is_type(each.kind);
        if self.reader.is_trusting && known.found.iter().any(is_here) {
            known.found.retain(is_here);
        }
        // A field in another part comes before a parameter of the type.
        let is_member = |each: &Found| !each.flags.has(Flags::PARAMETER);
        if known.found.len() > 1 && known.found.iter().any(is_member) {
            known.found.retain(is_member);
        }
        known
    }

    /// The type or the namespace with a name that a namespace holds.
    fn csharp_held(&self, space: ThingKey, name: Name, meaning: Meaning) -> Said {
        let known = self.csharp_declared(space, name, meaning);
        let inner = || self.reader.namespace(space, name).filter(|_| meaning != Meaning::TYPE).map(Resolution::Target);
        match self.said(&known) {
            Said::Here(found) => Said::Here(found),
            other => inner().map_or(other, Said::Here),
        }
    }

    /// What a block of a namespace knows under a name.
    fn csharp_block(&self, ask: &Ask, block: ThingKey, meaning: Meaning) -> Said {
        let asked = (block, meaning, ask.name);
        let known = self.memory.csharp.names.borrow().get(&asked).copied();
        let said = known.unwrap_or_else(|| {
            let sources = self.sources(block);
            let own = self.csharp_held(sources.own.unwrap_or(block), ask.name, meaning);
            let said = if own == Said::No { self.csharp_brought(&sources, ask.name, meaning) } else { own };
            self.memory.csharp.names.borrow_mut().insert(asked, said);
            said
        });
        let (Said::Here(found), Usage::Call(_)) = (said, ask.usage) else { return said };
        let kind = self.first_target(found).and_then(|symbol| self.item_of(symbol)).map(|item| item.kind);
        // A namespace ends the search, and nobody can call it.
        if kind == Some(DeclKind::Namespace) {
            return Said::Given;
        }
        match self.csharp_run(ask, &self.csharp_statics(block, ask.name), None) {
            // The call has passed over a type of the name.
            Some(Said::Here(run)) if kind.is_some_and(is_type) => Said::Here(self.unless_hidden(run)),
            Some(said) => said,
            None if self.is_called(ask) => Said::Outside(None).or(self.sources(block).rest(ask.name)),
            None => Said::Given,
        }
    }

    /// What each `using static` of a block brings for a call of a name.
    pub(super) fn csharp_statics(&self, block: ThingKey, name: Name) -> Hits {
        let sources = self.sources(block);
        let mut hits = Hits { is_lost: sources.is_lost, can_be_own: sources.can_be_own, ..Hits::default() };
        for (at, holder) in self.static_holders(&sources, name, Meaning::VALUE).iter().enumerate() {
            let known = self.csharp_declared(*holder, name, Meaning::VALUE);
            hits.each.extend(known.found.into_iter().filter(is_usable_bare).map(|found| (at, found)));
            hits.is_unclear |= known.is_open;
        }
        hits
    }

    /// What the `using` of a block bring under a name. One of a type only brings what the type declares itself, and nothing
    /// from those above it.
    fn csharp_brought(&self, sources: &Sources, name: Name, meaning: Meaning) -> Said {
        let holders = sources.spaces.iter().chain(self.static_holders(sources, name, meaning));
        let each = holders.map(|holder| {
            let mut known = self.csharp_declared(*holder, name, meaning);
            known.found.retain(is_usable_bare);
            self.said(&known)
        });
        self.equals(each.chain([sources.rest(name)]))
    }

    pub(super) fn static_holders<'b>(&self, sources: &'b Sources, name: Name, meaning: Meaning) -> &'b [ThingKey] {
        let known = sources.statics.get_or_init(|| {
            let mut names = HashedMap::<_, Vec<_>>::default();
            for &holder in &sources.types {
                for (meaning, name) in self.reader.member_names(holder) {
                    let renamed = self.reader.renamed.filter(|edit| edit.old == name).map(|edit| edit.new);
                    for name in std::iter::once(name).chain(renamed) {
                        let holders = names.entry((meaning, name)).or_default();
                        if holders.last() != Some(&holder) {
                            holders.push(holder);
                        }
                    }
                }
            }
            names
        });
        known.get(&(meaning, name)).map_or(&[], Vec::as_slice)
    }
}

/// The name of a base without its type arguments, and where it stands.
fn base_name(base: Written) -> Option<(Written, UseId)> {
    let base = if let Term::Applied { base: of, .. } = base.term() { base.at(of) } else { base };
    if let Term::Name(id) = base.term() {
        Some((base, id))
    } else {
        None
    }
}

fn dedup_types(types: &mut Vec<ThingKey>) {
    if types.len() > 1 {
        let mut seen = HashedSet::default();
        types.retain(|key| seen.insert(*key));
    }
}
