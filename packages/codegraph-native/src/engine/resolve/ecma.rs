//! ECMAScript's rules for names, exports and members.

use super::ecma_modules::EcmaTarget;
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{names_kind, BaseKind, DeclKind, ExportId, ImportKind, Usage};
use crate::engine::tables::{ExportRow, FoundName, ImportKindRow, ImportRow};

/// Which half of a class a member belongs to; everything else has only one.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Any,
    Static,
    Instance,
}

impl<'g> Resolver<'g> {
    pub(super) fn ecma_import(&self, import: ImportId, usage: Usage) -> Resolution {
        let each = &self.facts.imports[import];
        let kind = match each.kind {
            ImportKind::Namespace => ImportKindRow::Namespace,
            ImportKind::Named(name) => ImportKindRow::Named(self.facts.name(name)),
            ImportKind::Default => ImportKindRow::Default,
            ImportKind::Star => ImportKindRow::Star,
            ImportKind::Effect => ImportKindRow::Effect,
            ImportKind::Dynamic => ImportKindRow::Dynamic,
        };
        self.imported(self.ecma_module(self.file, &each.from), kind, usage, &mut Vec::new())
    }

    fn imported(&self, target: EcmaTarget, kind: ImportKindRow, usage: Usage, seen: &mut Vec<FileId>) -> Resolution {
        match kind {
            ImportKindRow::Namespace => target.module(),
            ImportKindRow::Named(name) => self.export_of(target, name, usage, seen),
            ImportKindRow::Default => self.export_of(target, Name::new("default"), usage, seen),
            ImportKindRow::Star | ImportKindRow::Effect | ImportKindRow::Dynamic => Resolution::NotAReference,
        }
    }

    /// What an entry of an export clause stands for.
    pub(super) fn ecma_exported(&self, export: ExportId) -> Resolution {
        match &self.facts.exports[export].target {
            ExportTarget::Local(name) => self.ecma_outer(self.file, self.facts.name(*name), Usage::Either),
            ExportTarget::From { from, imported } => {
                let target = self.ecma_module(self.file, from);
                self.export_of(target, self.facts.name(*imported), Usage::Either, &mut Vec::new())
            }
            ExportTarget::Namespace { from } => self.ecma_module(self.file, from).module(),
            ExportTarget::Star { .. } => Resolution::NotAReference,
        }
    }

    fn export_of(&self, target: EcmaTarget, name: Name, usage: Usage, seen: &mut Vec<FileId>) -> Resolution {
        match target {
            EcmaTarget::File(file) => {
                self.exported(file, name, usage, seen).unwrap_or(Resolution::Unresolved(Reason::UnknownName))
            }
            other => other.module(),
        }
    }

    /// What a file exports under a name, or nothing. `seen` ends a circle of files that export from each other.
    fn exported(&self, file: FileId, name: Name, usage: Usage, seen: &mut Vec<FileId>) -> Option<Resolution> {
        if seen.contains(&file) {
            return None;
        }
        seen.push(file);
        let mut own = None;
        for row in self.reader.export(file, name) {
            let found = match row {
                ExportRow::Local(name) => self.module_name(file, *name, usage, seen),
                ExportRow::From(from, name) => self.export_of(self.ecma_module(file, from), *name, usage, seen),
                ExportRow::Namespace(from) => self.ecma_module(file, from).module(),
            };
            own = own.or(Some(found));
        }
        // `export *` leaves out the default export, and a name of the file itself comes first.
        if own.is_some() || name == Name::new("default") {
            return own;
        }
        let mut found = None;
        for from in self.reader.stars(file) {
            let next = match self.ecma_module(file, from) {
                EcmaTarget::File(next) => self.exported(next, name, usage, seen),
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
        self.module_name(file, name, usage, &mut Vec::new())
    }

    fn module_name(&self, file: FileId, name: Name, usage: Usage, seen: &mut Vec<FileId>) -> Resolution {
        let mut found = Vec::new();
        for (_, each) in self.unit_of(file).into_iter().flat_map(|unit| self.reader.names(unit, name)) {
            match each {
                FoundName::Decl(decl) => found.push(decl),
                FoundName::Import(ImportRow { from, kind, .. }) => {
                    return self.imported(self.ecma_module(file, from), *kind, usage, seen);
                }
            }
        }
        self.meant(&found, usage).unwrap_or_else(|| self.ecma_global(name, usage))
    }

    /// A name that no module declares: one of a script file, which every file sees, or of the platform. Which of several
    /// scripts belongs to the program of a file is written in configuration that nothing here reads.
    pub(super) fn ecma_global(&self, name: Name, usage: Usage) -> Resolution {
        let global = self.reader.names(UnitId::global(), name);
        let found: Vec<_> = global.filter_map(|(_, each)| matches_decl(each)).collect();
        if found.iter().any(|each| each.symbol.file != found[0].symbol.file) {
            return Resolution::Ambiguous(Reason::SeveralMembers);
        }
        self.meant(&found, usage).unwrap_or(Resolution::External)
    }

    /// The declaration among those of one name that a use means: a type or a value, and the implementation before the
    /// overloads that stand for it.
    fn meant(&self, found: &[Found], usage: Usage) -> Option<Resolution> {
        let fits = |each: &&Found| names_kind(usage, each.kind);
        let is_whole = |each: &&Found| fits(each) && !each.flags.has(Flags::SIGNATURE);
        found.iter().find(is_whole).or_else(|| found.iter().find(fits)).map(|each| self.found(each))
    }

    pub(super) fn ecma_member(&self, receiver: &Ty<'g>, name: Name, usage: Usage) -> Resolution {
        let (key, side) = match receiver {
            Ty::Unknown | Ty::Results(..) => return Resolution::Unresolved(Reason::UnknownReceiver),
            Ty::Module(Module::File(file)) => {
                return self.export_of(EcmaTarget::File(*file), name, usage, &mut Vec::new())
            }
            Ty::TypeName(ty) => match ty.as_ref() {
                Ty::Named { key, kind: DeclKind::Class, .. } | Ty::Inline(key) => (*key, Side::Static),
                Ty::Named { key, .. } => (*key, Side::Any),
                Ty::Unknown => return Resolution::Unresolved(Reason::UnknownReceiver),
                _ => return Resolution::External,
            },
            // The value of an enum is a number or a string.
            Ty::Named { kind: DeclKind::Enum, .. } => return Resolution::External,
            Ty::Named { key, .. } | Ty::Inline(key) => (*key, Side::Instance),
            // Arrays, functions, promises and plain values only have members of the platform.
            _ => return Resolution::External,
        };
        self.inherited(key, name, usage, side, &mut Vec::new())
    }

    /// A member of the type itself, or else of what it extends.
    fn inherited(&self, key: TypeKey, name: Name, usage: Usage, side: Side, seen: &mut Vec<TypeKey>) -> Resolution {
        let missing = Resolution::Unresolved(Reason::NoSuchMember);
        if seen.contains(&key) || seen.len() >= MAX_STEPS as usize {
            return missing;
        }
        seen.push(key);
        let on_side = |each: &Found| {
            let is_static = each.flags.has(Flags::STATIC);
            side == Side::Any || each.flags.has(Flags::PRIVATE) || is_static == (side == Side::Static)
        };
        let own: Vec<_> = self.reader.members(key, name).filter(on_side).collect();
        if let Some(found) = self.meant(&own, usage) {
            return found;
        }
        let mut open = missing;
        for base in self.reader.bases(key).filter(|base| base.kind == BaseKind::Extends) {
            let found = match self.eval_value(base.written) {
                Ty::Named { key, .. } | Ty::Inline(key) => self.inherited(key, name, usage, side, seen),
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

    /// What applying an outside generic type to arguments gives: `Promise<T>` and the array types are understood.
    pub(super) fn ecma_applied(&self, name: Name, args: &[Ty<'g>]) -> Ty<'g> {
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name);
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

fn matches_decl(found: FoundName) -> Option<Found> {
    match found {
        FoundName::Decl(found) => Some(found),
        FoundName::Import(_) => None,
    }
}
