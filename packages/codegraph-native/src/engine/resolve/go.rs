//! Go's rules for names, members and literal keys.

use super::builtins::is_go_builtin;
use super::go_imports::GoTarget;
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{BaseKind, DeclKind, Term};
use crate::engine::tables::{Found, FoundName};

/// Something that stands between a type and a claim about its members, the worse one last.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Gap {
    None,
    /// It embeds a type from outside the project.
    Outside,
    Unknown,
}

impl<'g> Resolver<'g> {
    /// A bare name that no scope inside the file declares: an import, the package, a dot import, the language.
    pub(super) fn go_outer(&self, file: FileId, name: Name) -> Resolution {
        let imports = self.go_imports_of(file);
        if let Some(target) = imports.named(name) {
            return self.go_package(target);
        }
        let Some(unit) = self.unit_of(file) else { return Resolution::Unresolved(Reason::IncompleteUnit) };
        if let Some(found) = self.go_package_name(unit, name) {
            return found;
        }
        let mut hidden = false;
        for target in imports.dotted() {
            match target {
                GoTarget::Package(unit, ..) => {
                    if let Some(found) = self.go_package_name(unit, name) {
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

    fn go_package_name(&self, unit: UnitId, name: Name) -> Option<Resolution> {
        let found = self.reader.names(unit, name).filter_map(|(_, found)| match found {
            FoundName::Decl(found) => Some(found),
            FoundName::Import(_) => None,
        });
        self.choose(unit, found.collect())
    }

    fn is_incomplete(&self, unit: UnitId) -> bool {
        self.reader.unit_files(unit).any(|(_, readable, _)| !readable)
    }

    /// The one declaration a use means. Several are right only when no build contains two of them; then a use in a file
    /// of the same build takes its own, and any other use takes the one in the first file.
    fn choose(&self, unit: UnitId, found: Vec<Found>) -> Option<Resolution> {
        let target = |found: &Found| Some(self.found(found));
        if let [only] = &found[..] {
            return target(only);
        }
        if let Some(own) = found.iter().find(|each| each.symbol.file == self.file) {
            return target(own);
        }
        let files: Vec<_> = self.reader.unit_files(unit).collect();
        let tag = |file: FileId| files.iter().find(|(each, ..)| *each == file).and_then(|(.., tag)| *tag);
        let own = self.facts.build_tag.as_ref();
        let excluded =
            |found: &Found| matches!((own, tag(found.symbol.file)), (Some(own), Some(tag)) if own.excludes(tag));
        let possible: Vec<_> = found.iter().filter(|each| !excluded(each)).collect();
        match possible[..] {
            [] => None,
            [only] => target(only),
            [first, second] => match (tag(first.symbol.file), tag(second.symbol.file)) {
                (Some(left), Some(right)) if left.excludes(right) => target(first),
                _ => Some(Resolution::Ambiguous(Reason::BuildVariants)),
            },
            _ => Some(Resolution::Ambiguous(Reason::BuildVariants)),
        }
    }

    pub(super) fn go_member(&self, receiver: &Ty<'g>, name: Name, from: FileId) -> Resolution {
        match receiver {
            Ty::Unknown | Ty::Results(..) => Resolution::Unresolved(Reason::UnknownReceiver),
            Ty::Outside(_) => Resolution::External,
            Ty::TypeName(ty) => self.go_member(ty, name, from),
            // One pointer is followed, and an interface has no members behind one.
            Ty::Pointer(ty) => match ty.as_ref() {
                Ty::Pointer(_) | Ty::Named { kind: DeclKind::Interface, .. } => {
                    Resolution::Unresolved(Reason::NoSuchMember)
                }
                ty => self.go_member(ty, name, from),
            },
            Ty::Module(Module::Package(unit)) => self.go_package_name(*unit, name).unwrap_or_else(|| {
                let incomplete = self.is_incomplete(*unit);
                Resolution::Unresolved(if incomplete { Reason::IncompleteUnit } else { Reason::NoSuchMember })
            }),
            Ty::Named { key, .. } | Ty::Inline(key) => self.go_member_of(*key, name, self.unit_of(from)),
            _ => Resolution::Unresolved(Reason::NoSuchMember),
        }
    }

    fn go_member_of(&self, key: TypeKey, name: Name, from: Option<UnitId>) -> Resolution {
        if let Some(&known) = self.members.borrow().get(&(key, name, from)) {
            return known;
        }
        let found = self.bounded(Resolution::Unresolved(Reason::Cycle), || self.go_promoted(key, name, from));
        self.members.borrow_mut().insert((key, name, from), found);
        found
    }

    /// Fields and methods level by level: a member of the type itself hides one that an embedded type promotes.
    fn go_promoted(&self, start: TypeKey, name: Name, from: Option<UnitId>) -> Resolution {
        // Another package's lower-case name is a different name, even if it is spelled the same.
        let visible = |each: &Found| each.flags.has(Flags::EXPORTED) || self.unit_of(each.symbol.file) == from;
        let mut level = vec![(start, true)];
        let mut seen = Vec::new();
        let mut gap = Gap::None;
        while !level.is_empty() {
            let mut found: Vec<Found> = Vec::new();
            let mut deeper = Vec::new();
            let mut gap_here = Gap::None;
            // The level grows while it is walked, because a type under another name is no further away.
            let mut at = 0;
            while let Some(&(key, methods)) = level.get(at) {
                at += 1;
                if seen.contains(&key) {
                    continue;
                }
                seen.push(key);
                let known = found.len();
                let direct = self.reader.members(key, name).filter(|each| methods || each.kind != DeclKind::Function);
                found.extend(direct.filter(visible));
                if found.len() > known {
                    continue;
                }
                for base in self.reader.bases(key) {
                    match (base.kind, self.eval_value(base.written).dereferenced()) {
                        (BaseKind::Embeds, Ty::Named { key, .. } | Ty::Inline(key)) => deeper.push((key, true)),
                        (BaseKind::Same, Ty::Named { key, .. }) => level.push((key, methods)),
                        // A new type takes over the fields; only an interface brings its methods along.
                        (_, Ty::Named { key, kind, .. }) => level.push((key, kind == DeclKind::Interface)),
                        (_, Ty::Inline(key)) => level.push((key, true)),
                        (_, Ty::Outside(_)) => gap_here = gap_here.max(Gap::Outside),
                        (_, Ty::Unknown) => gap_here = Gap::Unknown,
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
        let (key, structure) = match &written {
            Ty::Named { key, .. } => (Some(*key), self.structure(written.clone()).dereferenced()),
            Ty::Inline(key) => (Some(*key), written.clone()),
            other => (None, other.clone()),
        };
        match (structure, key) {
            (Ty::Inline(_), Some(key)) => self.go_member_of(key, name, Some(self.unit)),
            (Ty::Map(..) | Ty::Sequence(_) | Ty::Plain, _) => self.bare(id, name),
            (other, _) => {
                let as_name = self.bare(id, name);
                let is_name = !matches!(as_name, Resolution::Unresolved(_));
                match other {
                    Ty::Outside(_) if !is_name => Resolution::External,
                    // Another package can only name exported fields, so a lower-case key is an expression.
                    Ty::Outside(_) if !self.is_exported(id) => as_name,
                    Ty::Unknown if !is_name => Resolution::Unresolved(Reason::UnknownReceiver),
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
            match self.resolve(owner) {
                Resolution::Target(owner) => Some((id, owner)),
                _ => None,
            }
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
