//! ECMAScript's rules for names, exports and members.
//!
//! Every lookup asks for one meaning, so a type never answers for a value of the same name.

use super::ecma_modules::EcmaTarget;
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{BaseKind, DeclKind, ExportId, ImportKind, WHOLE};
use crate::engine::tables::{Candidates, ExportRow, ImportKindRow};

/// The modules that a lookup went through, each with the name that was sought there.
type Seen = Vec<(FileId, Name)>;

impl<'g> Resolver<'g> {
    pub(super) fn ecma_import(&self, import: ImportId, usage: Usage) -> Resolution {
        let each = &self.facts.imports[import];
        let kind = match each.kind {
            ImportKind::Namespace => ImportKindRow::Namespace,
            ImportKind::Named(name) => ImportKindRow::Named(self.facts.name(name)),
            ImportKind::Default => ImportKindRow::Default,
            ImportKind::Whole => ImportKindRow::Whole,
            ImportKind::Star => ImportKindRow::Star,
            ImportKind::Effect => ImportKindRow::Effect,
            ImportKind::Dynamic => ImportKindRow::Dynamic,
        };
        let target = self.ecma_module(self.file, &each.from);
        self.each_meaning(usage, |meaning| self.imported(target, kind, meaning, &mut Vec::new()))
    }

    fn imported(&self, target: EcmaTarget, kind: ImportKindRow, meaning: Meaning, seen: &mut Seen) -> Resolution {
        match kind {
            ImportKindRow::Namespace => target.module(),
            ImportKindRow::Named(name) => self.export_of(target, name, meaning, seen),
            ImportKindRow::Default => self.export_of(target, Name::new("default"), meaning, seen),
            ImportKindRow::Whole => match self.export_of(target, Name::new(WHOLE), meaning, seen) {
                Resolution::Unresolved(Reason::UnknownName) => target.module(),
                found => found,
            },
            ImportKindRow::Star | ImportKindRow::Effect | ImportKindRow::Dynamic => Resolution::NotAReference,
        }
    }

    /// What an entry of an export clause stands for.
    pub(super) fn ecma_exported(&self, export: ExportId) -> Resolution {
        self.each_meaning(Usage::Either, |meaning| match &self.facts.exports[export].target {
            ExportTarget::Local(name) => self.module_name(self.file, self.facts.name(*name), meaning, &mut Vec::new()),
            ExportTarget::From { from, imported } => {
                let target = self.ecma_module(self.file, from);
                self.export_of(target, self.facts.name(*imported), meaning, &mut Vec::new())
            }
            ExportTarget::Namespace { from } => self.ecma_module(self.file, from).module(),
            ExportTarget::Star { .. } => Resolution::NotAReference,
        })
    }

    fn export_of(&self, target: EcmaTarget, name: Name, meaning: Meaning, seen: &mut Seen) -> Resolution {
        match target {
            EcmaTarget::File(file) => {
                self.exported(file, name, meaning, seen).unwrap_or(Resolution::Unresolved(Reason::UnknownName))
            }
            other => other.module(),
        }
    }

    /// What a file exports under a name, or nothing. `seen` ends a circle of files that export from each other; the way
    /// can lead through one file twice, under another name each time.
    fn exported(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Option<Resolution> {
        if seen.contains(&(file, name)) {
            return None;
        }
        if seen.len() >= MAX_STEPS as usize {
            return Some(Resolution::Unresolved(Reason::TooFar));
        }
        seen.push((file, name));
        let mut own = None;
        for row in self.reader.export(file, name) {
            let found = match row {
                ExportRow::Local(name) => self.module_name(file, *name, meaning, seen),
                ExportRow::From(from, name) => self.export_of(self.ecma_module(file, from), *name, meaning, seen),
                ExportRow::Namespace(from) => self.ecma_module(file, from).module(),
            };
            // A type and a value can be exported under one name by two clauses.
            let is_better = !matches!(own, Some(Resolution::Target(_) | Resolution::Module(_)));
            own = if is_better { Some(found) } else { own };
        }
        // `export *` leaves out the default export, and a name of the file itself comes first.
        if own.is_some() || name == Name::new("default") {
            return own;
        }
        let mut found = None;
        for from in self.reader.stars(file) {
            let next = match self.ecma_module(file, from) {
                EcmaTarget::File(next) => self.exported(next, name, meaning, seen),
                // The name could come from there.
                _ => Some(Resolution::Unresolved(Reason::IncompleteUnit)),
            };
            match (found, next) {
                (Some(Resolution::Unresolved(_)) | None, Some(_)) => found = next,
                (Some(known), Some(next)) if known != next && !matches!(next, Resolution::Unresolved(_)) => {
                    return Some(Resolution::Ambiguous(Reason::SeveralMembers));
                }
                _ => {}
            }
        }
        found
    }

    /// A bare name at the top of any file.
    pub(super) fn ecma_outer(&self, file: FileId, name: Name, usage: Usage) -> Resolution {
        self.each_meaning(usage, |meaning| self.module_name(file, name, meaning, &mut Vec::new()))
    }

    fn module_name(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Resolution {
        if let Some(unit) = self.unit_of(file) {
            let own = self.reader.names(unit, meaning, name);
            if let Some(found) = self.meant(&own.found) {
                return found;
            }
            if let Some(import) = self.reader.binding(unit, name) {
                return self.imported(self.ecma_module(file, &import.from), import.kind, meaning, seen);
            }
            if own.is_open {
                return Resolution::Unresolved(Reason::Unsupported);
            }
        }
        self.global_name(name, meaning)
    }

    pub(super) fn ecma_global(&self, name: Name, usage: Usage) -> Resolution {
        self.each_meaning(usage, |meaning| self.global_name(name, meaning))
    }

    /// A name that no module declares: one of a script file, which every file sees, or of the platform. Which of several
    /// scripts belongs to the program of a file is written in configuration that nothing here reads.
    fn global_name(&self, name: Name, meaning: Meaning) -> Resolution {
        let Candidates { found, is_open } = self.reader.names(UnitId::global(), meaning, name);
        if found.iter().any(|each| each.symbol.file != found[0].symbol.file) {
            return Resolution::Ambiguous(Reason::SeveralMembers);
        }
        self.meant(&found).unwrap_or_else(|| {
            // Only a project that was read as a whole proves that the platform declares the name.
            if is_open {
                Resolution::Unresolved(Reason::Unsupported)
            } else if self.reader.has_unread(&self.reader.rules().root) {
                Resolution::Unresolved(Reason::IncompleteUnit)
            } else {
                Resolution::External
            }
        })
    }

    /// The one that stands for all declarations of a name: the implementation behind overloads, or else the first.
    fn meant(&self, found: &[Found]) -> Option<Resolution> {
        let first = found.first()?;
        let is_whole = |each: &&Found| each.kind == first.kind && !each.flags.has(Flags::SIGNATURE);
        Some(self.found(found.iter().find(is_whole).unwrap_or(first)))
    }

    pub(super) fn ecma_member(&self, receiver: &Ty<'g>, name: Name, usage: Usage) -> Resolution {
        let find = |meaning| {
            let member =
                |key, members: fn(TypeKey) -> TypeKey| self.inherited(key, members, name, meaning, &mut Vec::new());
            match receiver {
                Ty::Unknown | Ty::Results(..) => Resolution::Unresolved(Reason::UnknownReceiver),
                Ty::Module(Module::File(file)) => {
                    self.export_of(EcmaTarget::File(*file), name, meaning, &mut Vec::new())
                }
                Ty::Module(Module::Globals) => self.global_name(name, meaning),
                Ty::TypeName(ty) => match ty.as_ref() {
                    Ty::Named { key, .. } | Ty::Inline(key) => member(*key, TypeKey::of_name),
                    Ty::Unknown => Resolution::Unresolved(Reason::UnknownReceiver),
                    _ => Resolution::External,
                },
                // Besides what every function has, there are the names that a namespace adds to it.
                Ty::Function(_, _, Some(key)) => match member(*key, TypeKey::of_name) {
                    Resolution::Unresolved(Reason::NoSuchMember) => Resolution::External,
                    found => found,
                },
                // The value of an enum is a number or a string.
                Ty::Named { kind: DeclKind::Enum, .. } => Resolution::External,
                Ty::Named { key, .. } | Ty::Inline(key) => member(*key, |key| key),
                // Arrays, promises and plain values only have members of the platform.
                _ => Resolution::External,
            }
        };
        self.each_meaning(usage, find)
    }

    /// A member of the type itself, or else of what it extends. `members` picks the side of each type.
    fn inherited(
        &self,
        key: TypeKey,
        members: fn(TypeKey) -> TypeKey,
        name: Name,
        meaning: Meaning,
        seen: &mut Vec<TypeKey>,
    ) -> Resolution {
        let missing = Resolution::Unresolved(Reason::NoSuchMember);
        if seen.contains(&key) {
            return missing;
        }
        if seen.len() >= MAX_STEPS as usize {
            return Resolution::Unresolved(Reason::TooFar);
        }
        seen.push(key);
        let own = self.reader.members(members(key), meaning, name);
        if let Some(found) = self.meant(&own.found) {
            return found;
        }
        if own.is_open {
            return Resolution::Unresolved(Reason::Unsupported);
        }
        let mut open = missing;
        for base in self.bases(key).into_iter().filter(|base| base.kind == BaseKind::Extends) {
            let found = match self.eval_value(base.written) {
                Ty::Named { key, .. } | Ty::Inline(key) => self.inherited(key, members, name, meaning, seen),
                Ty::Unknown => Resolution::Unresolved(Reason::UnknownReceiver),
                _ => Resolution::External,
            };
            match found {
                Resolution::Local(_) | Resolution::Target(_) => return found,
                _ if found != missing => open = found,
                _ => {}
            }
        }
        open
    }

    /// What applying an outside generic type to types of the project gives: `Promise<T>` and the array types are
    /// understood, and a class of the platform has members of its own. Everything else can pass on members of its
    /// arguments, so nothing is known: `Pick<T, K>`, or a type from a package.
    pub(super) fn ecma_applied(&self, file: FileId, name: Name, args: &[Ty<'g>]) -> Ty<'g> {
        const PASS_ON: [&str; 14] = [
            "Awaited",
            "ConstructorParameters",
            "Exclude",
            "Extract",
            "InstanceType",
            "NoInfer",
            "Omit",
            "OmitThisParameter",
            "Parameters",
            "Pick",
            "Record",
            "ReturnType",
            "ThisParameterType",
            "ThisType",
        ];
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name);
        let is_imported = self.unit_of(file).is_none_or(|unit| self.reader.binding(unit, name).is_some());
        if is_imported || is(&PASS_ON) {
            return Ty::Unknown;
        }
        let first = args.first().cloned().unwrap_or(Ty::Unknown);
        if is(&["Promise", "PromiseLike"]) {
            Ty::Promised(std::rc::Rc::new(first))
        } else if is(&["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable", "IterableIterator"]) {
            Ty::Sequence(std::rc::Rc::new(first))
        } else if is(&["Readonly", "Partial", "Required", "NonNullable"]) {
            first
        } else {
            Ty::Outside(Origin::Carrier)
        }
    }
}
