//! Go's rules for names, members and literal keys.

use super::go_builtins::is_go_builtin;
use super::go_imports::{GoImports, GoTarget};
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{go::is_exported, BaseKind, BuildTag, DeclKind};
use crate::engine::tables::{directory_of, go_condition::Builds, Candidates};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Lookup {
    Selector,
    Key,
}

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    /// By type and its file, name, asking unit and syntax, because keys cannot name every member a selector can.
    members: RefCell<HashedMap<(TypeKey, Option<FileId>, Name, Option<UnitId>, Lookup), Resolution>>,
    pub(super) imports: RefCell<HashedMap<FileId, std::rc::Rc<GoImports>>>,
}

/// Something that stands between a type and a claim about its members, the worse one last.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Gap {
    None,
    /// It embeds a type from outside the project.
    Outside,
    Unknown,
}

/// A type whose members are looked through.
#[derive(Clone, Copy)]
struct Level {
    key: TypeKey,
    /// Where a named type is declared.
    file: Option<FileId>,
    /// Whether its methods count, not only its fields.
    methods: bool,
    /// Whether a literal key would need an implicit pointer dereference to get here.
    indirect: bool,
}

impl Level {
    fn of(ty: &Ty, methods: bool, indirect: bool) -> Option<Self> {
        match *ty {
            Ty::Named { symbol, key, .. } => Some(Self { key, file: Some(symbol.file), methods, indirect }),
            Ty::Inline(key) => Some(Self { key, file: None, methods, indirect }),
            _ => None,
        }
    }

    /// The levels of a type, one for each of its declarations if builds have different ones. Nothing if a build has
    /// another type.
    fn each_of(ty: &Ty, methods: bool, indirect: bool) -> Option<Vec<Self>> {
        let Ty::PerBuild(types) = ty else { return Some(vec![Self::of(ty, methods, indirect)?]) };
        let levels: Vec<_> = types.iter().map(|ty| Self::of(ty, methods, indirect)).collect::<Option<_>>()?;
        levels.iter().all(|each| each.key == levels[0].key).then_some(levels)
    }
}

impl<'g> Resolver<'g> {
    /// A bare name that no scope inside the file declares: an import, the package, a dot import, the language. With it
    /// comes the import that led there.
    pub(crate) fn go_outer(&self, file: FileId, name: Name, usage: Usage) -> (Resolution, Option<ImportId>) {
        let imports = self.go_imports_of(file);
        if let Some((import, target)) = imports.named(name) {
            return (self.go_package(target), Some(import));
        }
        if usage == Usage::Qualifier {
            return (Resolution::Unresolved(Reason::UnknownName), None);
        }
        let Some(unit) = self.unit_of(file) else { return (Resolution::Unresolved(Reason::IncompleteUnit), None) };
        let is_builtin = is_go_builtin(name);
        let is_needed = || !is_builtin && imports.dotted().next().is_none() && !self.is_incomplete(unit, file);
        if let Some(found) = self.go_package_name(unit, name, file, is_needed) {
            return (found, None);
        }
        let mut hidden = false;
        for (import, target) in imports.dotted() {
            match target {
                GoTarget::Package(target, ..) => {
                    if let Some(found) = self.go_package_name(target, name, file, || false) {
                        return (found, Some(import));
                    }
                }
                _ => hidden = true,
            }
        }
        if is_builtin {
            return (Resolution::External, None);
        }
        let incomplete = hidden || self.is_incomplete(unit, file);
        let reason = if incomplete { Reason::IncompleteUnit } else { Reason::UnknownName };
        (Resolution::Unresolved(reason), None)
    }

    /// A bare name of this file that no scope declares.
    pub(crate) fn go_free(&self, id: UseId, name: Name, usage: Usage) -> Resolution {
        let (found, import) = self.go_outer(self.file, name, usage);
        self.imports.borrow_mut().extend(import.map(|import| (id, import)));
        found
    }

    /// A name of a package as the file `from` can use it: another package only shows its upper-case names.
    /// `is_needed` says whether the name would mean nothing without a declaration there.
    fn go_package_name(
        &self,
        unit: UnitId,
        name: Name,
        from: FileId,
        is_needed: impl Fn() -> bool,
    ) -> Option<Resolution> {
        let Candidates { mut found, is_open } = self.reader.names(unit, Meaning::VALUE, name);
        found.retain(|each| each.flags.has(Flags::EXPORTED) || self.unit_of(from) == Some(unit));
        let chosen = self.choose(&found, None, is_needed);
        chosen.or(is_open.then_some(Resolution::Unresolved(Reason::Unsupported)))
    }

    /// Whether a declaration of the package could be missing here. `file` is one of its files.
    fn is_incomplete(&self, unit: UnitId, file: FileId) -> bool {
        self.reader.is_damaged(unit) || self.has_unread(file)
    }

    /// Whether a file next to this one could not be read, so that it could declare anything in the same package.
    fn has_unread(&self, file: FileId) -> bool {
        self.reader.has_unread(directory_of(self.reader.path_of(file)).unwrap_or_default())
    }

    /// What a use in this file means.
    ///
    /// Not every build has every declaration. One is certain if every build that has this file has it too. Otherwise the
    /// use means another one in each build, as long as each has one. `is_needed` says whether the name would mean nothing
    /// without a declaration, so that nobody makes a build that lacks it. Among the builds that select one declaration,
    /// a reader is shown the one that is there when nobody asks for anything, or else the first by path.
    /// `with` is a file that is there whenever the use means anything.
    fn choose(&self, found: &[Found], with: Option<FileId>, is_needed: impl Fn() -> bool) -> Option<Resolution> {
        match found {
            [] => return None,
            [only] if !only.flags.has(Flags::CONDITIONAL) => return Some(self.found(only)),
            _ => {}
        }
        if let Some(own) = found.iter().find(|each| each.symbol.file == self.file) {
            return Some(self.found(own));
        }
        let conditions = |each: &Found| self.reader.conditions(each.symbol.file);
        let given = [Some(self.file), with].into_iter().flatten().map(|file| self.reader.conditions(file));
        let given: Vec<_> = given.collect();
        let is_given = |condition: &BuildTag| given.iter().any(|file| file.contains(condition));
        let mut certain = found.iter().filter(|each| conditions(each).iter().all(is_given));
        // A build with one of the others as well would declare the name twice.
        if let (Some(only), None) = (certain.next(), certain.next()) {
            return Some(self.found(only));
        }
        let is_needed = is_needed();
        let undecided = || match is_needed {
            true => self.at_most(found.iter().map(|each| each.symbol), Reason::BuildVariants),
            false => Resolution::Ambiguous(Reason::BuildVariants),
        };
        // Code that is no test is also built without the tests, so it never means what they declare.
        let is_usable = |each: &&Found| is_given(&BuildTag::Test) || !conditions(each).contains(&BuildTag::Test);
        let usable: Vec<_> = found.iter().filter(is_usable).collect();
        let files: Vec<_> = given.iter().copied().chain(usable.iter().map(|each| conditions(each))).collect();
        let Some(builds) = Builds::of(&files).filter(|_| !usable.is_empty()) else {
            return Some(undecided());
        };
        let here = given.iter().fold(builds.all, |found, file| found & builds.with(file));
        let each = usable.iter().map(|each| (each.symbol, here & builds.with(conditions(each))));
        let mut each: Vec<_> = each.filter(|(_, own)| *own != 0).collect();
        let (any, twice) = each.iter().fold((0, 0), |(any, twice), (_, own)| (any | own, twice | any & own));
        let made = if is_needed { any & !twice } else { here & !twice };
        if made == 0 {
            return (!each.is_empty()).then(undecided);
        }
        // First what is there by default on every platform, then on some.
        let usual = here & builds.default;
        let is_usual = |own: u128| usual != 0 && usual & !own == 0;
        each.sort_by_key(|(_, own)| (!is_usual(*own), usual & own == 0));
        if made & !any == 0 {
            return self.several(each.iter().filter(|(_, own)| own & made != 0).map(|(symbol, _)| *symbol), None);
        }
        let (first, own) = *each.first()?;
        let shown = (is_needed || is_usual(own)).then_some(first);
        self.several(shown.into_iter(), Some(undecided())).or_else(|| Some(undecided()))
    }

    pub(crate) fn go_member(&self, receiver: &Ty<'g>, name: Name, from: FileId) -> Resolution {
        match receiver {
            Ty::Unknown | Ty::Results(..) | Ty::Parameter { .. } => Resolution::Unresolved(Reason::UnknownReceiver),
            Ty::Outside(_) => Resolution::External,
            Ty::TypeName(ty) | Ty::Applied(ty, _) => self.go_member(ty, name, from),
            Ty::PerBuild(types) => self.each_build(types.iter().map(|ty| self.go_member(ty, name, from))),
            // One pointer is followed, and an interface has no members behind one.
            Ty::Pointer(ty) => match ty.as_ref() {
                Ty::Pointer(_) | Ty::Named { kind: DeclKind::Interface, .. } => {
                    Resolution::Unresolved(Reason::NoSuchMember)
                }
                ty => self.go_member(ty, name, from),
            },
            Ty::Module(Module::Package(unit, file)) => {
                let is_incomplete = || self.is_incomplete(*unit, *file);
                self.go_package_name(*unit, name, from, || !is_incomplete()).unwrap_or_else(|| {
                    Resolution::Unresolved(if is_incomplete() { Reason::IncompleteUnit } else { Reason::NoSuchMember })
                })
            }
            _ => self.go_member_of(receiver, name, from, Lookup::Selector),
        }
    }

    /// What a use means in every build, from what it means in each. The first one decides whether there is an answer, and
    /// a build where the name certainly means nothing is none that anybody makes.
    pub(super) fn each_build(&self, results: impl Iterator<Item = Resolution>) -> Resolution {
        let nothing = Resolution::Unresolved(Reason::NoSuchMember);
        let results: Vec<_> = results.filter(|each| *each != nothing).collect();
        let mut symbols = Vec::new();
        let mut rest = None;
        for &result in &results {
            match result {
                Resolution::Target(symbol) => symbols.push(symbol),
                Resolution::Several(set) => {
                    let set = &self.sets.borrow()[set as usize];
                    symbols.extend_from_slice(&set.symbols);
                    rest = rest.or(set.rest);
                }
                other => rest = rest.or(Some(other)),
            }
        }
        match results.first() {
            None => nothing,
            Some(Resolution::Target(_) | Resolution::Several(_)) => {
                self.several(symbols.into_iter(), rest).unwrap_or(nothing)
            }
            Some(first) if symbols.is_empty() => *first,
            Some(_) => Resolution::Ambiguous(Reason::BuildVariants),
        }
    }

    fn go_member_of(&self, receiver: &Ty<'g>, name: Name, from: FileId, lookup: Lookup) -> Resolution {
        let Some(start) = Level::of(receiver, lookup == Lookup::Selector, false) else {
            return Resolution::Unresolved(Reason::NoSuchMember);
        };
        let from = self.unit_of(from);
        let asked = (start.key, start.file, name, from, lookup);
        if let Some(&known) = self.memory.go.members.borrow().get(&asked) {
            return known;
        }
        let found =
            self.bounded(Resolution::Unresolved(Reason::TooFar), || self.go_promoted(start, name, from, lookup));
        self.memory.go.members.borrow_mut().insert(asked, found);
        found
    }

    /// Fields and methods level by level: a member of the type itself hides one that an embedded type promotes.
    ///
    /// A type that several builds declare is another one in each. Its fields and what it embeds stand in the declaration,
    /// and its methods in any file that can be built with it.
    fn go_promoted(&self, start: Level, name: Name, from: Option<UnitId>, lookup: Lookup) -> Resolution {
        // Another package's lower-case name is a different name, even if it is spelled the same.
        let visible = |each: &Found| each.flags.has(Flags::EXPORTED) || self.unit_of(each.symbol.file) == from;
        let mut level = vec![start];
        let mut seen = Vec::new();
        let mut gap = Gap::None;
        while !level.is_empty() {
            // What each type of the level has itself.
            let mut found: Vec<(TypeKey, Option<Resolution>)> = Vec::new();
            let mut deeper = Vec::new();
            let mut gap_here = Gap::None;
            let mut invalid_key = false;
            // The level grows while it is walked, because a type under another name is no further away.
            let mut at = 0;
            while let Some(&Level { key, file, methods, indirect }) = level.get(at) {
                at += 1;
                if seen.contains(&(key, file, indirect)) {
                    continue;
                }
                seen.push((key, file, indirect));
                let is_here = |other: FileId| file.is_none_or(|file| file == other);
                let bases: Vec<_> = self.bases(key).into_iter().filter(|base| is_here(base.written.file())).collect();
                let direct = self.reader.members(key, Meaning::VALUE, name);
                let is_own = |each: &Found| match (each.kind, each.flags.has(Flags::SIGNATURE)) {
                    (DeclKind::Function, false) => methods,
                    (DeclKind::Function, true) => methods && is_here(each.symbol.file),
                    _ => is_here(each.symbol.file),
                };
                let own: Vec<_> = direct.found.into_iter().filter(|each| visible(each) && is_own(each)).collect();
                let is_whole = |file| self.unit_of(file).is_some_and(|unit| !self.is_incomplete(unit, file));
                // Without the member, the name could only mean one that the type promotes.
                let choice = self.choose(&own, file, || bases.is_empty() && file.is_none_or(is_whole));
                found.push((key, choice));
                if choice.is_some() {
                    invalid_key |= indirect;
                    continue;
                }
                // A method stands outside its type, so whatever nobody understood in the package could be one.
                let is_open = |unit| self.reader.names(unit, Meaning::VALUE, name).is_open;
                let may_miss = |file| self.unit_of(file).is_some_and(is_open) || self.has_unread(file);
                if direct.is_open || lookup == Lookup::Selector && file.is_some_and(may_miss) {
                    gap_here = Gap::Unknown;
                }
                for base in bases {
                    let ty = self.eval_value(base.written);
                    // A field reached by a pointer can still hide or conflict with another field of the same name.
                    let indirect = indirect || (lookup == Lookup::Key && matches!(ty, Ty::Pointer(_)));
                    let ty = ty.dereferenced().unapplied();
                    // A new type takes over the fields; only an interface brings its methods along.
                    let keeps_methods = lookup == Lookup::Selector
                        && match (base.kind, &ty) {
                            (BaseKind::Same, _) => methods,
                            (BaseKind::Defines, Ty::Named { kind, .. }) => *kind == DeclKind::Interface,
                            _ => true,
                        };
                    let next = if base.kind == BaseKind::Embeds { &mut deeper } else { &mut level };
                    match (Level::each_of(&ty, keeps_methods, indirect), &ty) {
                        (Some(types), _) => next.extend(types),
                        (None, Ty::Outside(_)) => gap_here = gap_here.max(Gap::Outside),
                        (None, Ty::Unknown | Ty::Parameter { .. } | Ty::PerBuild(_)) => gap_here = Gap::Unknown,
                        _ => {}
                    }
                }
            }
            let mut owners = found.iter().filter(|(_, choice)| choice.is_some()).map(|(key, _)| *key);
            if let Some(owner) = owners.next() {
                return if gap != Gap::None {
                    // Something between the type and this level could have a nearer member of the name.
                    Resolution::Unresolved(Reason::MayBeHidden)
                } else if owners.any(|other| other != owner) {
                    Resolution::Ambiguous(Reason::SeveralMembers)
                } else if invalid_key {
                    Resolution::Unresolved(Reason::NoSuchMember)
                } else {
                    let open = Resolution::Ambiguous(Reason::BuildVariants);
                    let variants = found.iter().filter(|(key, _)| *key == owner);
                    self.each_build(variants.map(|(_, choice)| choice.unwrap_or(open)))
                };
            }
            gap = gap.max(gap_here);
            level = deeper;
        }
        match gap {
            Gap::Outside => Resolution::External,
            Gap::Unknown => Resolution::Unresolved(Reason::UnknownReceiver),
            Gap::None => Resolution::Unresolved(Reason::NoSuchMember),
        }
    }

    /// `T{name: value}`: a field if `T` is a struct, an ordinary expression if it is a map or a sequence.
    pub(crate) fn go_key(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        self.go_key_of(id, name, self.eval_value(self.own(of)).dereferenced())
    }

    fn go_key_of(&self, id: UseId, name: Name, written: Ty<'g>) -> Resolution {
        let written = written.unapplied();
        if let Ty::PerBuild(types) = &written {
            return self.each_build(types.iter().map(|ty| self.go_key_of(id, name, ty.clone().dereferenced())));
        }
        let structure = match &written {
            Ty::Named { .. } => self.structure(written.clone()).dereferenced(),
            other => other.clone(),
        };
        match (structure, &written) {
            (Ty::Inline(_), _) => self.go_member_of(&written, name, self.file, Lookup::Key),
            (Ty::Map(..) | Ty::Sequence(_) | Ty::Plain, _) => self.bare(id, name),
            (other, _) => {
                let as_name = self.bare(id, name);
                let is_name = !matches!(as_name, Resolution::Unresolved(_));
                match (other, as_name) {
                    (Ty::Outside(_), _) if !is_name => Resolution::External,
                    // Another package can only name exported fields, so a lower-case key is an expression.
                    (Ty::Outside(_), _) if !self.is_exported(id) => as_name,
                    // The field would be none of the project.
                    (Ty::Outside(_), Resolution::Target(symbol)) => {
                        self.at_most(std::iter::once(symbol), Reason::KeyOrName)
                    }
                    (Ty::Unknown | Ty::Parameter { .. }, _) if !is_name => {
                        Resolution::Unresolved(Reason::UnknownReceiver)
                    }
                    _ => Resolution::Ambiguous(Reason::KeyOrName),
                }
            }
        }
    }

    fn is_exported(&self, id: UseId) -> bool {
        is_exported(self.facts.text(self.facts.uses[id].name))
    }

    /// What an outside package can hand back, which the resolution of its name does not say.
    pub(crate) fn go_outside(&self, at: Written<'g>, id: UseId) -> Ty<'g> {
        let imports = self.go_imports_of(at.file());
        Ty::Outside(match imports.named(at.name(id).name) {
            Some((_, GoTarget::Outside(origin))) => origin,
            _ => Origin::Closed,
        })
    }
}
