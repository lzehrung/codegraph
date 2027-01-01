//! A file is a struct. Its name in an expression is a type; an import never searches the
//! project for a same-named file, and a member never searches unrelated structs.

use super::*;
use crate::engine::facts::{Part, ROOT_PATH};
use crate::engine::tables::{directory_of, join};

impl<'g> Resolver<'g> {
    fn zig_file(&self, file: FileId, from: &str) -> ImportTarget {
        if !from.ends_with(".zig") {
            return ImportTarget::Outside;
        }
        let folder = directory_of(self.reader.path_of(file)).unwrap_or_default();
        match self.reader.file_at(&join(folder, from)) {
            Some((target, Some(_))) => ImportTarget::File(target),
            _ => ImportTarget::Missing,
        }
    }

    pub(crate) fn zig_import(&self, from: &str) -> Lead<ImportTarget> {
        Lead::only(self.zig_file(self.file, from))
    }

    // A file publishes its own top-level `pub` declarations, not every name in its scope.
    pub(crate) fn zig_export(&self, id: ExportId) -> Resolution {
        match self.facts.exports[id].target {
            ExportTarget::Own(decl) => self.declared(decl),
            _ => Resolution::Unresolved(Reason::Unsupported),
        }
    }

    pub(crate) fn zig_loaded(&self, at: Written<'g>, import: ImportId) -> Ty<'g> {
        let from = at.import(import).0;
        match self.zig_file(at.file(), from) {
            ImportTarget::Outside if matches!(from, "std" | "builtin") => Ty::Outside(Origin::Unread),
            ImportTarget::File(file) => Ty::Module(Module::File(file)).type_name(),
            _ => Ty::Unknown,
        }
    }

    pub(crate) fn zig_element(&self, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let value = match ty {
            Ty::TypeName(of) => of.as_ref(),
            _ => ty,
        };
        match (value, part) {
            // The key of a leading-dot expression belongs to the expected type.
            // A value can be coerced to the success payload of !?T.
            (_, Part::Key) => {
                let mut owner = value;
                for _ in 0..2 {
                    let Ty::Applied(_, args) = owner else { break };
                    let Some(inner) = args.first() else { return Ty::Unknown };
                    owner = inner;
                }
                owner.clone().type_name()
            }
            (Ty::Applied(_, args), Part::Value) => args.first().cloned().unwrap_or(Ty::Unknown),
            (Ty::Sequence(of), Part::Each) => of.as_ref().clone(),
            (Ty::Pointer(to), Part::Each) => match to.as_ref() {
                Ty::Sequence(of) => of.as_ref().clone(),
                _ => Ty::Unknown,
            },
            _ => Ty::Unknown,
        }
    }

    pub(crate) fn zig_has(&self, ask: &Ask, of: &Ty) -> Said {
        let (ty, is_type) = match of {
            Ty::TypeName(ty) => (ty.as_ref(), true),
            Ty::Pointer(ty) => (ty.as_ref(), false),
            _ => (of, false),
        };
        let visible = |item: &Found| item.symbol.file == ask.file || item.flags.has(Flags::EXPORTED);
        let method = |item: &Found| matches!(ask.usage, Usage::Call(_)) && item.flags.has(Flags::METHOD);
        let mut candidates = match ty {
            // Slice and array lengths and slice pointers cannot name a container declaration.
            Ty::Sequence(_) if ask.name == Name::new("len") || ask.name == Name::new("ptr") => return Said::Given,
            Ty::Module(Module::File(file)) => {
                let Some(unit) = self.unit_of(*file) else { return Said::Unread(Reason::MissingModule) };
                if !is_type {
                    let key = ThingKey::new(unit, *file, ROOT_PATH);
                    let fields = self.reader.members(key, Meaning::VALUE, ask.name);
                    if !fields.found.is_empty() {
                        return self.said(&fields);
                    }
                }
                let mut names = self.reader.names(unit, Meaning::VALUE, ask.name);
                names.found.retain(|item| is_type || method(item));
                names
            }
            ty => {
                let Some((key, _)) = ty.thing() else { return Said::No };
                let mut found = self.reader.members(key, Meaning::VALUE, ask.name);
                found.found.retain(|item| item.flags.has(Flags::STATIC) == is_type || method(item));
                found
            }
        };
        candidates.found.retain(visible);
        self.said(&candidates)
    }
}
