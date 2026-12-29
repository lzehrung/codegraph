//! C#'s rules for names: types, namespaces and what `using` brings.
//!
//! A bare name is looked for outwards, as the scopes around it say: in the types that hold it and in those that they
//! extend, then in the namespaces. In a block of a namespace, the names of the namespace come before those that a `using`
//! there brings. What nobody finds belongs to a package. A missing package is no doubt by itself, because two types of one
//! name in reach would not compile. It is one only where a package is asked before the project.
//! Members are in [`super::csharp_members`].

use std::collections::HashMap;
use std::sync::LazyLock;

use super::csharp_members::is_brought;
use super::inheritance::Hits;
use super::overloads::Fit;
use super::*;
use crate::engine::answers::is_type;
use crate::engine::facts::csharp::{CONSTRUCTOR, TOP};
use crate::engine::facts::{of_values, DeclKind};
use crate::engine::name::HashedSet;
use crate::engine::tables::{directory_of, Candidates, FoundBase, Item, Manifest, Written};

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
    brought: RefCell<HashedMap<ThingKey, Rc<Brought>>>,
    names: RefCell<HashedMap<(ThingKey, Meaning, Name), Resolution>>,
    pub(super) hits: RefCell<HashedMap<(ThingKey, Meaning, Name), Rc<Hits>>>,
    /// The call of each name that is called or constructed, and the pattern of each name that one starts with.
    pub(super) terms: OnceCell<HashedMap<UseId, TermId>>,
    /// Whether other files belong to the project of this one.
    own_files: RefCell<HashedMap<FileId, bool>>,
    /// Whether that project has types itself that another one has as well.
    own_types: RefCell<HashedMap<ThingKey, bool>>,
}

/// Where a type or a block of a namespace has names from that it does not declare itself.
#[derive(Default)]
pub(super) struct Brought {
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
    /// The names that the project file gives to types. No code of the project declares them.
    aliases: Vec<Name>,
    /// The same for what the project file brings in some builds only.
    pub perhaps: Option<Box<Brought>>,
}

impl Brought {
    pub(super) fn imports_extension(&self, owner: ThingKey) -> bool {
        count(Work::PartsCompared, 1);
        self.extensions
            .get_or_init(|| {
                count(Work::PartsCompared, self.spaces.len() + self.types.len());
                self.spaces.iter().chain(&self.types).copied().collect()
            })
            .contains(&owner)
    }
}

pub(super) const MISSING: Resolution = Resolution::Unresolved(Reason::NoSuchMember);
/// A package could have the name, but nothing of the project has.
pub(super) const HIDDEN: Resolution = Resolution::Unresolved(Reason::MayBeHidden);
/// Something that nobody understood could have the name.
pub(super) const LOST: Resolution = Resolution::Unresolved(Reason::Unsupported);

/// What stands above other types and has nothing but what every value has, or one member that nobody calls by chance.
static ENDS: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    let types = ["Enum", "ValueType", "object", "struct"];
    let interfaces = ["IAsyncDisposable", "ICloneable", "IDisposable", "IEnumerable", "IEquatable`1", "IComparable`1"];
    types.into_iter().chain(interfaces).map(Name::new).collect()
});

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
    pub(crate) fn csharp_member(&self, receiver: &Ty<'g>, name: Name, usage: Usage, _: FileId) -> Resolution {
        let meaning = usage.meaning(self.rules);
        if name == Name::new(CONSTRUCTOR) {
            return self.csharp_constructed(&receiver.clone().value(), usage);
        }
        let Ty::TypeName(ty) = receiver else { return self.csharp_of_value(receiver, name) };
        let of = ty.as_ref().clone().unapplied();
        // `Box.Box(int)` in documentation, where a type inside of `Box` cannot have the name.
        let own = of.thing().and_then(|(_, symbol)| self.item_of(symbol?));
        let is_behind_type = matches!(of, Ty::Named { .. }) && matches!(usage, Usage::Construct(_));
        if is_behind_type && own.is_some_and(|own| own.name == name) {
            return self.csharp_constructed(&of, usage);
        }
        let found = match of {
            // The scopes around a name ask for these. Only `global::` puts the namespace around all others before a dot.
            Ty::Inline(key, None) if key != self.csharp_top() => return self.csharp_block(key, name, meaning),
            Ty::Inline(key, Some(_)) => return self.csharp_inside(key, name, meaning),
            Ty::Inline(key, None) | Ty::Named { key, kind: DeclKind::Namespace, .. } => {
                self.csharp_held(key, name, meaning)
            }
            Ty::Named { key, .. } => self.csharp_inside(key, name, meaning),
            Ty::Outside(_) | Ty::Plain => MISSING,
            _ => return Resolution::Unresolved(Reason::UnknownReceiver),
        };
        match (found, of) {
            (MISSING, Ty::Named { key, symbol, kind }) if kind != DeclKind::Namespace => {
                if self.can_have_more(key, Some(symbol), name) {
                    MISSING
                } else {
                    self.of_package(name)
                }
            }
            (MISSING | HIDDEN, _) => self.of_package(name),
            (found, _) => found,
        }
    }

    /// The constructor of a type itself for so many arguments.
    fn csharp_constructed(&self, ty: &Ty<'g>, usage: Usage) -> Resolution {
        let Some((key, _)) = ty.clone().unapplied().thing() else { return MISSING };
        let count = if let Usage::Construct(count) = usage { count } else { None };
        let mut found = self.csharp_declared(key, Name::new(CONSTRUCTOR), Meaning::VALUE).found;
        let only = if let [only] = found[..] { Some(self.found(&only)) } else { None };
        found.retain(|each| {
            let signature = |item: &Item<'g>| Some(item.place.signature(item.signature?));
            let own = self.item_of(each.symbol).as_ref().and_then(signature);
            let takes =
                |count| own.is_some_and(|own| own.min_args <= count && own.max_args.is_none_or(|most| count <= most));
            count.is_none_or(takes)
        });
        self.thing(&found, Reason::SeveralMembers).or(only).unwrap_or(MISSING)
    }

    /// The member that a literal or an attribute sets, or that a pattern asks for.
    pub(crate) fn csharp_key(&self, _: UseId, name: Name, of: TermId) -> Resolution {
        self.csharp_of_value(&self.eval_value(self.own(of)).dereferenced(), name)
    }

    /// What a name means that nothing around it has. A tool can have written it into a part of a type around.
    pub(crate) fn csharp_free(&self, id: UseId, name: Name, usage: Usage) -> Resolution {
        let is_value = usage.meaning(self.rules) == Meaning::VALUE;
        let can_have = || {
            self.types_around(self.own(TermId::new(0)), id).any(|ty| match ty.thing() {
                Some((key, Some(symbol))) => self.can_have_more(key, Some(symbol), name),
                _ => false,
            })
        };
        let is_said_twice = || name != Name::new(self.facts.text(self.facts.uses[id].name));
        if is_value && can_have() {
            MISSING
        } else if usage == Usage::Read && is_said_twice() {
            // `<see cref="Open{T}"/>` can also mean a function, and another role of the token asks for that.
            LOST
        } else {
            self.of_package(name)
        }
    }

    /// What a name means that nothing of the project has. A package has it, unless nobody knows where the declarations of
    /// this file stand, or where one of the name does.
    pub(super) fn of_package(&self, name: Name) -> Resolution {
        if self.reader.is_damaged(self.unit) {
            Resolution::Unresolved(Reason::IncompleteUnit)
        } else if self.facts.given.is_empty() && !self.reader.is_given(name) {
            Resolution::External
        } else {
            LOST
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
    fn has_own(&self, key: ThingKey, other: FileId, path: TypePath) -> bool {
        if let Some(known) = self.memory.csharp.own_types.borrow().get(&key) {
            return *known;
        }
        let symbol = Symbol { file: other, stable: FileFacts::first_stable(of_values(path)) };
        let own = self.item_of(symbol).filter(|ty| is_type(ty.kind)).and_then(|ty| {
            let known = self.reader.members(self.type_key(other, ty.container)?, Meaning::TYPE, ty.name);
            known.found.into_iter().find(|each| self.is_of_project(each.symbol.file))
        });
        self.memory.csharp.own_types.borrow_mut().insert(key, own.is_some());
        own.is_some()
    }

    pub(super) fn csharp_assembly(&self, file: FileId) -> Fit {
        if self.is_of_project(file) {
            return Fit::Yes;
        }
        let Some((_, grantor)) = project(&self.reader, file) else { return Fit::Unknown };
        let Some((_, caller)) = project(&self.reader, self.file) else { return Fit::Unknown };
        let assembly = caller
            .iter()
            .rev()
            .find_map(|line| {
                let assembly = line.trim_start_matches('?').strip_prefix("!assembly ")?;
                Some((!line.starts_with('?') && !assembly.is_empty()).then_some(assembly))
            })
            .flatten();
        let name = assembly.map(|name| Name::new(&name.to_ascii_lowercase()));
        let compare = |friend| match (name, friend) {
            (Some(own), Some(friend)) if own == friend => Fit::Yes,
            (Some(_), Some(_)) => Fit::No,
            _ => Fit::Unknown,
        };
        let settings = grantor.iter().filter_map(|line| {
            if line.as_ref() == "?" {
                return Some(Fit::Unknown);
            }
            let friend = line.trim_start_matches('?').strip_prefix("!friend ")?;
            let friend =
                (!line.starts_with('?') && !friend.is_empty()).then(|| Name::new(&friend.to_ascii_lowercase()));
            Some(compare(friend))
        });
        let source = self
            .reader
            .grants(self.unit)
            .filter(|grant| relation(&self.reader, grant.written.file(), file) == Relation::Together)
            .map(|grant| match grant.written.term() {
                Term::BuiltIn(word) => compare(Some(grant.written.spelling(word))),
                _ => Fit::Unknown,
            });
        settings.chain(source).max().unwrap_or(Fit::No)
    }

    /// Runs a lookup once for each name.
    fn csharp_once(&self, key: ThingKey, name: Name, meaning: Meaning, find: impl Fn() -> Resolution) -> Resolution {
        let asked = (key, meaning, name);
        if let Some(known) = self.memory.csharp.names.borrow().get(&asked) {
            return *known;
        }
        let found = find();
        self.memory.csharp.names.borrow_mut().insert(asked, found);
        found
    }

    pub(super) fn brought(&self, key: ThingKey) -> Rc<Brought> {
        if let Some(known) = self.memory.csharp.brought.borrow().get(&key) {
            return known.clone();
        }
        // Whoever comes back here while it is being worked out must not run in a circle. In a program that compiles, that is
        // `class Box : IHolder<Box.Lid>`, which only asks for what `Box` declares itself.
        let open = Rc::new(Brought { is_lost: true, ..Brought::default() });
        self.memory.csharp.brought.borrow_mut().insert(key, open);
        let (mut found, mut bases) = (Brought::default(), self.bases(key));
        let is_own = |base: &FoundBase| self.is_of_project(base.written.file());
        let other = bases.iter().find(|base| !is_own(base)).map(|base| (base.written.file(), base.of));
        if other.is_some_and(|(file, path)| bases.iter().any(is_own) || self.has_own(key, file, path)) {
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
            // The project can have a part of the namespace as well.
            if known.is_none() || !ty.is_of_platform() {
                self.add_brought(&mut found, kind, ty);
            }
        }
        for using in project(&self.reader, self.file).into_iter().filter(|_| is_top).flat_map(|(_, usings)| usings) {
            if using.trim_start_matches('?').starts_with('!') {
                continue;
            }
            let (using, found) = match using.strip_prefix('?') {
                Some(using) => (using, &mut **found.perhaps.get_or_insert_default()),
                None => (&**using, &mut found),
            };
            if let Some((alias, _)) = using.split_once('=') {
                found.aliases.push(Name::new(alias));
                continue;
            }
            // Nobody can tell what it brings.
            found.is_lost |= using.is_empty();
            let (kind, path) = match using.strip_prefix("static ") {
                Some(path) => (BaseKind::Extends, path),
                None => (BaseKind::Embeds, using),
            };
            let top = Ty::Inline(self.csharp_top(), None).type_name();
            let behind = |of: Ty<'g>, part| {
                let found = self.csharp_member(&of, Name::new(part), Usage::Qualifier, self.file);
                if found == Resolution::External {
                    Ty::Outside(self.origin())
                } else {
                    self.type_of(found)
                }
            };
            self.add_brought(found, kind, path.split('.').fold(top, behind).value());
        }
        dedup_types(&mut found.types);
        if let Some(perhaps) = &mut found.perhaps {
            dedup_types(&mut perhaps.types);
        }
        let found = Rc::new(found);
        self.memory.csharp.brought.borrow_mut().insert(key, found.clone());
        found
    }

    fn add_brought(&self, found: &mut Brought, kind: BaseKind, ty: Ty<'g>) {
        match ty.unapplied() {
            Ty::Inline(key, None) => found.own = Some(key),
            Ty::Named { key, kind: DeclKind::Namespace, .. } => found.spaces.push(key),
            // The name of a base looks like that of an interface, but the project says what it is.
            Ty::Named { key, kind: of, symbol } if kind == BaseKind::Extends || of == DeclKind::Class => {
                found.types.push(key);
                found.is_partial |= self.item_of(symbol).is_some_and(|item| item.flags.has(Flags::PART));
            }
            Ty::Named { .. } => {}
            Ty::Outside(Origin::Named(name)) if ENDS.contains(&name) => {}
            // A class sees nothing of its interfaces, and all of the class that it extends.
            Ty::Outside(_) | Ty::Plain => found.is_open |= kind != BaseKind::Implements,
            _ => found.is_lost = true,
        }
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
            known.found.iter().any(is_own) || path().is_some_and(|path| self.has_own(key, other.file, path))
        };
        if other.is_some_and(is_twice) {
            known.found.retain(is_own);
        }
        // A field in another part comes before a parameter of the type.
        let is_member = |each: &Found| !each.flags.has(Flags::PARAMETER);
        if known.found.len() > 1 && known.found.iter().any(is_member) {
            known.found.retain(is_member);
        }
        known
    }

    /// The type or the namespace with a name that a namespace holds.
    fn csharp_held(&self, space: ThingKey, name: Name, meaning: Meaning) -> Resolution {
        let known = self.csharp_declared(space, name, meaning);
        let inner = || self.reader.namespace(space, name).filter(|_| meaning != Meaning::TYPE).map(Resolution::Target);
        let found = self.thing(&known.found, Reason::SeveralMembers).or_else(inner);
        found.unwrap_or(if known.is_open { LOST } else { MISSING })
    }

    /// What a block of a namespace knows under a name.
    fn csharp_block(&self, block: ThingKey, name: Name, meaning: Meaning) -> Resolution {
        self.csharp_once(block, name, meaning, || {
            let brought = self.brought(block);
            let own = self.csharp_held(brought.own.unwrap_or(block), name, meaning);
            if own != MISSING {
                return own;
            }
            let found = self.csharp_brought(&brought, name, meaning);
            match &brought.perhaps {
                Some(perhaps) if [MISSING, HIDDEN].contains(&found) => {
                    let other = self.csharp_brought(perhaps, name, meaning);
                    if other == MISSING {
                        found
                    } else {
                        self.unless_hidden(other)
                    }
                }
                _ => found,
            }
        })
    }

    pub(super) fn static_holders<'b>(&self, brought: &'b Brought, name: Name, meaning: Meaning) -> &'b [ThingKey] {
        let known = brought.statics.get_or_init(|| {
            let mut names = HashedMap::<_, Vec<_>>::default();
            for &holder in &brought.types {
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

    /// What each `using` of a block brings under a name.
    fn csharp_brought(&self, brought: &Brought, name: Name, meaning: Meaning) -> Resolution {
        // `using static` only brings what a type declares itself, and nothing from those above it.
        let each = brought.spaces.iter().chain(self.static_holders(brought, name, meaning)).map(|holder| {
            let mut known = self.csharp_declared(*holder, name, meaning);
            known.found.retain(is_brought);
            let found = self.thing(&known.found, Reason::SeveralMembers);
            found.unwrap_or(if known.is_open { LOST } else { MISSING })
        });
        let (mut found, mut others) = (Vec::new(), Vec::new());
        for each in each {
            let all = if [MISSING, HIDDEN, LOST].contains(&each) { &mut others } else { &mut found };
            if !all.contains(&each) {
                all.push(each);
            }
        }
        let is_lost = brought.is_lost || brought.aliases.contains(&name) || others.contains(&LOST);
        match found[..] {
            [] if is_lost => LOST,
            [] if brought.is_open || others.contains(&HIDDEN) => HIDDEN,
            [] if brought.known.iter().any(|types| types.contains(&name)) => HIDDEN,
            [] => MISSING,
            [only] => only,
            // The program does not compile, or something is read that no build has.
            _ => self.unless_hidden(self.whichever(found.into_iter()).unwrap_or(HIDDEN)),
        }
    }
}

fn dedup_types(types: &mut Vec<ThingKey>) {
    if types.len() > 1 {
        let mut seen = HashedSet::default();
        types.retain(|key| seen.insert(*key));
    }
}
