//! Go's rules for names, members and literal keys.

use super::builtins::is_go_builtin;
use super::go_imports::GoTarget;
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{BaseKind, DeclKind, Term};
use crate::engine::tables::{directory_of, Candidates};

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
}

impl Level {
    fn of(ty: &Ty, methods: bool) -> Option<Self> {
        match *ty {
            Ty::Named { symbol, key, .. } => Some(Self { key, file: Some(symbol.file), methods }),
            Ty::Inline(key) => Some(Self { key, file: None, methods }),
            _ => None,
        }
    }
}

impl<'g> Resolver<'g> {
    /// A bare name that no scope inside the file declares: an import, the package, a dot import, the language.
    pub(super) fn go_outer(&self, file: FileId, name: Name) -> Resolution {
        let imports = self.go_imports_of(file);
        if let Some(target) = imports.named(name) {
            return self.go_package(target);
        }
        let Some(unit) = self.unit_of(file) else { return Resolution::Unresolved(Reason::IncompleteUnit) };
        if let Some(found) = self.go_package_name(unit, name, Some(unit)) {
            return found;
        }
        let mut hidden = false;
        for target in imports.dotted() {
            match target {
                GoTarget::Package(target, ..) => {
                    if let Some(found) = self.go_package_name(target, name, Some(unit)) {
                        return found;
                    }
                }
                _ => hidden = true,
            }
        }
        if is_go_builtin(name) {
            return Resolution::External;
        }
        let incomplete = hidden || self.is_incomplete(unit);
        Resolution::Unresolved(if incomplete { Reason::IncompleteUnit } else { Reason::UnknownName })
    }

    /// A name of a package as code in the package `from` can use it: another one only shows its upper-case names.
    fn go_package_name(&self, unit: UnitId, name: Name, from: Option<UnitId>) -> Option<Resolution> {
        let Candidates { mut found, is_open } = self.reader.names(unit, Meaning::VALUE, name);
        found.retain(|each| each.flags.has(Flags::EXPORTED) || from == Some(unit));
        self.choose(unit, found).or(is_open.then_some(Resolution::Unresolved(Reason::Unsupported)))
    }

    /// Whether a declaration of the package could be missing here.
    fn is_incomplete(&self, unit: UnitId) -> bool {
        let files: Vec<_> = self.reader.unit_files(unit).collect();
        files.iter().any(|(_, readable, _)| !readable) || files.first().is_some_and(|(file, ..)| self.has_unread(*file))
    }

    /// Whether a file next to this one could not be read, so that it could declare anything in the same package.
    fn has_unread(&self, file: FileId) -> bool {
        self.reader.has_unread(directory_of(self.reader.path_of(file)).unwrap_or_default())
    }

    /// What a use means. Two declarations are both right when no build contains both; then a use in the file of one, or
    /// in a file of its build, means that one, and any other use means each in its own build.
    fn choose(&self, unit: UnitId, found: Vec<Found>) -> Option<Resolution> {
        let target = |found: &Found| Some(self.found(found));
        if let Some(own) = found.iter().find(|each| each.symbol.file == self.file) {
            return target(own);
        }
        let own = self.facts.build_tag.as_ref();
        if let (None, [only]) = (own, &found[..]) {
            return target(only);
        }
        let files: Vec<_> = self.reader.unit_files(unit).collect();
        let tag = |file: FileId| files.iter().find(|(each, ..)| *each == file).and_then(|(.., tag)| *tag);
        // Even a single declaration is out of reach when no build has it together with this file.
        let excluded =
            |found: &Found| matches!((own, tag(found.symbol.file)), (Some(own), Some(tag)) if own.excludes(tag));
        let possible: Vec<_> = found.iter().filter(|each| !excluded(each)).collect();
        match possible[..] {
            [] => None,
            [only] => target(only),
            [first, second] => match (tag(first.symbol.file), tag(second.symbol.file)) {
                (Some(left), Some(right)) if left.excludes(right) => {
                    self.several([first, second].into_iter().map(|each| each.symbol))
                }
                _ => Some(Resolution::Ambiguous(Reason::BuildVariants)),
            },
            _ => Some(Resolution::Ambiguous(Reason::BuildVariants)),
        }
    }

    pub(super) fn go_member(&self, receiver: &Ty<'g>, name: Name, from: FileId) -> Resolution {
        match receiver {
            Ty::Unknown | Ty::Results(..) | Ty::Parameter { .. } => Resolution::Unresolved(Reason::UnknownReceiver),
            Ty::Outside(_) => Resolution::External,
            Ty::TypeName(ty) => self.go_member(ty, name, from),
            Ty::PerBuild(types) => self.each_build(types.iter().map(|ty| self.go_member(ty, name, from))),
            // One pointer is followed, and an interface has no members behind one.
            Ty::Pointer(ty) => match ty.as_ref() {
                Ty::Pointer(_) | Ty::Named { kind: DeclKind::Interface, .. } => {
                    Resolution::Unresolved(Reason::NoSuchMember)
                }
                ty => self.go_member(ty, name, from),
            },
            Ty::Module(Module::Package(unit)) => {
                self.go_package_name(*unit, name, self.unit_of(from)).unwrap_or_else(|| {
                    let incomplete = self.is_incomplete(*unit);
                    Resolution::Unresolved(if incomplete { Reason::IncompleteUnit } else { Reason::NoSuchMember })
                })
            }
            _ => match Level::of(receiver, true) {
                Some(start) => self.go_member_of(start, name, self.unit_of(from)),
                None => Resolution::Unresolved(Reason::NoSuchMember),
            },
        }
    }

    /// What a use means in every build, as long as each has an answer.
    fn each_build(&self, results: impl Iterator<Item = Resolution>) -> Resolution {
        let mut symbols = Vec::new();
        for result in results {
            match result {
                Resolution::Target(symbol) => symbols.push(symbol),
                Resolution::Several(set) => symbols.extend_from_slice(&self.sets.borrow()[set as usize]),
                other => return other,
            }
        }
        self.several(symbols.into_iter()).unwrap_or(Resolution::Unresolved(Reason::NoSuchMember))
    }

    fn go_member_of(&self, start: Level, name: Name, from: Option<UnitId>) -> Resolution {
        let asked = (start.key, name, from);
        if let Some(&known) = self.members.borrow().get(&asked) {
            return known;
        }
        let found = self.bounded(Resolution::Unresolved(Reason::TooFar), || self.go_promoted(start, name, from));
        self.members.borrow_mut().insert(asked, found);
        found
    }

    /// Fields and methods level by level: a member of the type itself hides one that an embedded type promotes.
    fn go_promoted(&self, start: Level, name: Name, from: Option<UnitId>) -> Resolution {
        // Another package's lower-case name is a different name, even if it is spelled the same.
        let visible = |each: &Found| each.flags.has(Flags::EXPORTED) || self.unit_of(each.symbol.file) == from;
        let mut level = vec![start];
        let mut seen = Vec::new();
        let mut gap = Gap::None;
        while !level.is_empty() {
            let mut found: Vec<Found> = Vec::new();
            let mut deeper = Vec::new();
            let mut gap_here = Gap::None;
            // The level grows while it is walked, because a type under another name is no further away.
            let mut at = 0;
            while let Some(&Level { key, file, methods }) = level.get(at) {
                at += 1;
                if seen.contains(&key) {
                    continue;
                }
                seen.push(key);
                let known = found.len();
                let direct = self.reader.members(key, Meaning::VALUE, name);
                let of_kind = direct.found.into_iter().filter(|each| methods || each.kind != DeclKind::Function);
                found.extend(of_kind.filter(visible));
                if found.len() > known {
                    continue;
                }
                // A method stands outside its type, so whatever nobody understood in the package could be one.
                let is_open = |unit| self.reader.names(unit, Meaning::VALUE, name).is_open;
                let may_miss = |file| self.unit_of(file).is_some_and(is_open) || self.has_unread(file);
                if direct.is_open || file.is_some_and(may_miss) {
                    gap_here = Gap::Unknown;
                }
                for base in self.bases(key) {
                    let ty = self.eval_value(base.written).dereferenced();
                    // A new type takes over the fields; only an interface brings its methods along.
                    let keeps_methods = match (base.kind, &ty) {
                        (BaseKind::Same, _) => methods,
                        (BaseKind::Defines, Ty::Named { kind, .. }) => *kind == DeclKind::Interface,
                        _ => true,
                    };
                    match (Level::of(&ty, keeps_methods), &ty) {
                        (Some(next), _) if base.kind == BaseKind::Embeds => deeper.push(next),
                        (Some(next), _) => level.push(next),
                        (None, Ty::Outside(_)) => gap_here = gap_here.max(Gap::Outside),
                        (None, Ty::Unknown | Ty::Parameter { .. }) => gap_here = Gap::Unknown,
                        _ => {}
                    }
                }
            }
            if !found.is_empty() {
                return self.go_promoted_choice(found, gap);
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

    /// `gap` lies between the type and the level of the findings, so it could hold a nearer member of the name.
    fn go_promoted_choice(&self, found: Vec<Found>, gap: Gap) -> Resolution {
        if gap != Gap::None {
            return Resolution::Unresolved(Reason::MayBeHidden);
        }
        let owners_agree = found.iter().all(|each| each.symbol.stable == found[0].symbol.stable);
        let unit = self.unit_of(found[0].symbol.file).unwrap_or(self.unit);
        let choice = if owners_agree { self.choose(unit, found) } else { None };
        choice.unwrap_or(Resolution::Ambiguous(Reason::SeveralMembers))
    }

    /// `T{name: value}`: a field if `T` is a struct, an ordinary expression if it is a map or a sequence.
    pub(super) fn go_key(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        let written = self.eval_value(self.own(of)).dereferenced();
        let structure = match &written {
            Ty::Named { .. } => self.structure(written.clone()).dereferenced(),
            other => other.clone(),
        };
        match (structure, &written) {
            (Ty::Inline(_), _) => self.go_member(&written, name, self.file),
            (Ty::Map(..) | Ty::Sequence(_) | Ty::Plain, _) => self.bare(id, name),
            (other, _) => {
                let as_name = self.bare(id, name);
                let is_name = !matches!(as_name, Resolution::Unresolved(_));
                match other {
                    Ty::Outside(_) if !is_name => Resolution::External,
                    // Another package can only name exported fields, so a lower-case key is an expression.
                    Ty::Outside(_) if !self.is_exported(id) => as_name,
                    Ty::Unknown | Ty::Parameter { .. } if !is_name => Resolution::Unresolved(Reason::UnknownReceiver),
                    _ => Resolution::Ambiguous(Reason::KeyOrName),
                }
            }
        }
    }

    fn is_exported(&self, id: UseId) -> bool {
        self.facts.text(self.facts.uses[id].name).chars().next().is_some_and(char::is_uppercase)
    }

    /// Methods stand outside their type, possibly in another file of the package.
    pub(super) fn go_owners(&self) -> Box<[(DeclId, Symbol)]> {
        let owned = self.facts.decls.iter().filter_map(|(id, decl)| {
            let receiver = self.facts.signatures[decl.signature?].receiver?;
            let Term::Name(owner) = self.facts.terms[receiver] else { return None };
            Some((id, self.first_target(self.resolve(owner))?))
        });
        owned.collect()
    }

    /// What an outside package can hand back, which the resolution of its name does not say.
    pub(super) fn go_origin_of(&self, file: FileId, name: Name) -> Origin {
        let imports = self.go_imports_of(file);
        match imports.named(name) {
            Some(GoTarget::Outside(origin)) => origin,
            _ => Origin::Closed,
        }
    }
}
