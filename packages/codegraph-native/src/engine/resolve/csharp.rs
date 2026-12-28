//! C#'s rules for names: types, namespaces and what `using` brings.
//!
//! A bare name is looked for outwards, as the scopes around it say: in the types that hold it and in those that they
//! extend, then in the namespaces. In a block of a namespace, the names of the namespace come before those that a `using`
//! there brings. What nobody finds belongs to a package. A missing package is no doubt by itself, because two types of one
//! name in reach would not compile. It is one only where a package is asked before the project.
//!
//! Which member a name means is not known yet. A name that could be one says which, and proves nothing.

use super::*;
use crate::engine::answers::is_type;
use crate::engine::facts::csharp::TOP;
use crate::engine::facts::DeclKind;
use crate::engine::tables::{directory_of, Candidates, FoundBase, Manifest};

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    brought: RefCell<HashedMap<ThingKey, Rc<Brought>>>,
    names: RefCell<HashedMap<(ThingKey, Meaning, Name), Resolution>>,
}

/// Where a type or a block of a namespace has names from that it does not declare itself.
#[derive(Default)]
struct Brought {
    /// The namespace that the block is a part of.
    own: Option<ThingKey>,
    /// The namespaces whose types a `using` brings.
    spaces: Vec<ThingKey>,
    /// The types that a type extends, or whose inner types and static members a `using` brings.
    types: Vec<ThingKey>,
    /// Whether something from a package is among them.
    is_open: bool,
    /// Whether nobody knows what one of them is.
    is_lost: bool,
    /// The names that the project file gives to types. No code of the project declares them.
    aliases: Vec<Name>,
    /// The same for what the project file brings in some builds only.
    perhaps: Option<Box<Brought>>,
}

const MISSING: Resolution = Resolution::Unresolved(Reason::NoSuchMember);
/// A package could have the name, but nothing of the project has.
const HIDDEN: Resolution = Resolution::Unresolved(Reason::MayBeHidden);
/// Something that nobody understood could have the name.
const LOST: Resolution = Resolution::Unresolved(Reason::Unsupported);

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
        let Ty::TypeName(ty) = receiver else {
            if !matches!(receiver, Ty::Outside(Origin::Closed | Origin::Open)) {
                return Resolution::Unresolved(Reason::UnknownReceiver);
            }
            // Its own type is not read, but the project can give a value of it more functions.
            let added = self.reader.extensions(self.unit, name).found;
            let is_external = added.is_empty();
            let added = added.into_iter().map(|each| each.symbol);
            return if is_external { Resolution::External } else { self.at_most(added, Reason::Unsupported) };
        };
        let found = match ty.as_ref().clone().unapplied() {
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
        // Nobody declares it, so a package does.
        if [MISSING, HIDDEN].contains(&found) {
            Resolution::External
        } else {
            found
        }
    }

    /// The member that a literal or an attribute sets.
    pub(crate) fn csharp_key(&self, _: UseId, name: Name, of: TermId) -> Resolution {
        match self.eval_value(self.own(of)).unapplied() {
            Ty::Named { key, .. } => match self.csharp_inside(key, name, Meaning::VALUE) {
                MISSING | HIDDEN => Resolution::External,
                found => found,
            },
            Ty::Outside(_) => Resolution::External,
            _ => Resolution::Unresolved(Reason::UnknownReceiver),
        }
    }

    /// What is known about a name that belongs to a package. One in an expression can be a value of any type, and a type
    /// hands on what it is given: `List<Box>`.
    pub(crate) fn csharp_outside(&self, at: Written<'g>, id: UseId, given: &[Ty<'g>]) -> Ty<'g> {
        if !matches!(at.name(id).usage, Usage::Type | Usage::Qualifier | Usage::Construct(_)) {
            return Ty::Unknown;
        }
        let origin = if given.iter().any(Ty::touches_project) { Origin::Carrier } else { self.origin() };
        Ty::Outside(origin).type_name()
    }

    fn csharp_top(&self) -> ThingKey {
        ThingKey::new(self.unit, self.file, TOP)
    }

    fn is_of_project(&self, file: FileId) -> bool {
        relation(&self.reader, self.file, file) == Relation::Together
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

    fn brought(&self, key: ThingKey) -> Rc<Brought> {
        if let Some(known) = self.memory.csharp.brought.borrow().get(&key) {
            return known.clone();
        }
        // Whoever comes back here while it is being worked out must not run in a circle.
        self.memory.csharp.brought.borrow_mut().insert(key, Rc::default());
        let (mut found, mut bases) = (Brought::default(), self.bases(key));
        let is_top = bases.iter().any(|base| base.written.term() == Term::Space(TOP));
        if is_top {
            // A `global using` holds for every file of its project.
            let global = self.bases(self.csharp_top()).into_iter();
            bases.extend(global.filter(|base| self.is_of_project(base.written.file())));
        }
        for FoundBase { kind, written } in bases {
            self.add_brought(&mut found, kind, self.eval_value(written));
        }
        for using in project(&self.reader, self.file).into_iter().filter(|_| is_top).flat_map(|(_, usings)| usings) {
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
        let found = Rc::new(found);
        self.memory.csharp.brought.borrow_mut().insert(key, found.clone());
        found
    }

    fn add_brought(&self, found: &mut Brought, kind: BaseKind, ty: Ty<'g>) {
        match ty.unapplied() {
            Ty::Inline(key, None) => found.own = Some(key),
            Ty::Named { key, kind: DeclKind::Namespace, .. } => found.spaces.push(key),
            // The name of a base looks like that of an interface, but the project says what it is.
            Ty::Named { key, kind: of, .. } if kind == BaseKind::Extends || of == DeclKind::Class => {
                found.types.push(key);
            }
            Ty::Named { .. } => {}
            // A class sees nothing of its interfaces, and all of the class that it extends.
            Ty::Outside(_) | Ty::Plain => found.is_open |= kind != BaseKind::Implements,
            _ => found.is_lost = true,
        }
    }

    /// What a namespace or a type declares under a name itself.
    fn csharp_declared(&self, key: ThingKey, name: Name, meaning: Meaning) -> Candidates {
        let mut known = self.reader.members(key, meaning, name);
        // A `global using` gives a name to the files of its project, and any other type of the name counts there first.
        known.found.retain(|each| !each.flags.has(Flags::ALIAS) || self.is_of_project(each.symbol.file));
        if known.found.len() > 1 && known.found.iter().any(|each| self.is_of_project(each.symbol.file)) {
            known.found.retain(|each| self.is_of_project(each.symbol.file));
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

    /// What each `using` of a block brings under a name.
    fn csharp_brought(&self, brought: &Brought, name: Name, meaning: Meaning) -> Resolution {
        let types = brought.spaces.iter().map(|space| {
            let known = self.csharp_declared(*space, name, meaning);
            let found = self.thing(&known.found, Reason::SeveralMembers);
            found.unwrap_or(if known.is_open { LOST } else { MISSING })
        });
        let inner = brought.types.iter().map(|ty| self.csharp_inside(*ty, name, meaning));
        let (mut found, mut others) = (Vec::new(), Vec::new());
        for each in types.chain(inner) {
            let all = if [MISSING, HIDDEN, LOST].contains(&each) { &mut others } else { &mut found };
            if !all.contains(&each) {
                all.push(each);
            }
        }
        let is_lost = brought.is_lost || brought.aliases.contains(&name) || others.contains(&LOST);
        match found[..] {
            [] if is_lost => LOST,
            [] if brought.is_open || others.contains(&HIDDEN) => HIDDEN,
            [] => MISSING,
            [only] => only,
            // The program does not compile, or something is read that no build has.
            _ => self.unless_hidden(self.whichever(found.into_iter()).unwrap_or(HIDDEN)),
        }
    }

    /// What a type has under a name, itself or from one that it extends: a type inside of it, or the members of which one
    /// can be meant.
    fn csharp_inside(&self, ty: ThingKey, name: Name, meaning: Meaning) -> Resolution {
        self.csharp_once(ty, name, meaning, || {
            let (mut all, mut members, mut at) = (vec![ty], Vec::new(), 0);
            let (mut is_hidden, mut is_lost) = (false, false);
            while let Some(key) = all.get(at).copied() {
                at += 1;
                let known = self.csharp_declared(key, name, meaning);
                if members.is_empty() && known.found.iter().all(|each| is_type(each.kind)) {
                    if let Some(found) = self.thing(&known.found, Reason::SeveralMembers) {
                        return found;
                    }
                }
                members.extend(known.found.iter().map(|each| each.symbol));
                let brought = self.brought(key);
                // A package can have a type inside of a class, but nobody writes its name alone.
                is_hidden |= brought.is_open && meaning == Meaning::VALUE;
                is_lost |= known.is_open || brought.is_lost;
                let others: Vec<_> = brought.types.iter().filter(|base| !all.contains(base)).copied().collect();
                all.extend(others);
            }
            match members[..] {
                // It could also have another member of the name.
                _ if is_lost => LOST,
                [] if is_hidden => HIDDEN,
                [] => MISSING,
                _ => {
                    let types: Vec<_> =
                        members.iter().filter_map(|member| self.csharp_namesake(*member, name)).collect();
                    self.at_most(members.into_iter().chain(types), Reason::Unsupported)
                }
            }
        })
    }

    /// The type of a member that has its name. In front of a dot, `Size` can mean either then: `Size.Empty`, `Size.Width`.
    fn csharp_namesake(&self, member: Symbol, name: Name) -> Option<Symbol> {
        let item = self.item_of(member)?;
        let Typing::Written(term) = item.typing else { return None };
        let written = item.written(term);
        let Term::Name(id) = written.term() else { return None };
        let ty = Some(written).filter(|at| at.name(id).name == name).map(|at| self.eval_value(at))?;
        ty.thing()?.1
    }
}
