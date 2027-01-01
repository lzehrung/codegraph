//! A file is a struct. Its name in an expression is a type; an import never searches the
//! project for a same-named file, and a member never searches unrelated structs.

use super::*;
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

    pub(crate) fn zig_loaded(&self, at: Written<'g>, import: ImportId) -> Ty<'g> {
        match self.zig_file(at.file(), at.import(import).0) {
            ImportTarget::File(file) => Ty::Module(Module::File(file)).type_name(),
            _ => Ty::Unknown,
        }
    }

    pub(crate) fn zig_has(&self, ask: &Ask, of: &Ty) -> Said {
        let Ty::TypeName(ty) = of else { return Said::No };
        let mut candidates = match ty.as_ref() {
            Ty::Module(Module::File(file)) => {
                let Some(unit) = self.unit_of(*file) else { return Said::Unread(Reason::MissingModule) };
                self.reader.names(unit, Meaning::VALUE, ask.name)
            }
            ty => {
                let Some((key, _)) = ty.thing() else { return Said::No };
                let mut found = self.reader.members(key, Meaning::VALUE, ask.name);
                found.found.retain(|item| item.flags.has(Flags::STATIC));
                found
            }
        };
        candidates.found.retain(|item| item.symbol.file == ask.file || item.flags.has(Flags::EXPORTED));
        self.said(&candidates)
    }
}
