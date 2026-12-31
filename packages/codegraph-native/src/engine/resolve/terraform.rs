//! What a name means in Terraform: something of its own folder, or of the folder that a module call loads.

use super::*;
use crate::engine::tables::{directory_of, join};

/// Terraform reads `override.tf` and `main_override.tf` last, and puts what they say into the blocks of the other files.
pub(crate) fn relation(reader: &Reader, one: FileId, other: FileId) -> Relation {
    let is_override = |file| {
        let name = reader.path_of(file).rsplit('/').next().and_then(|name| name.strip_suffix(".tf"));
        name.is_some_and(|name| name == "override" || name.ends_with("_override"))
    };
    if is_override(one) != is_override(other) { Relation::Paired } else { Relation::Together }
}

impl<'g> Resolver<'g> {
    /// What the folder of a file has under a name.
    pub(crate) fn terraform_own(&self, ask: &Ask) -> Said {
        self.unit_of(ask.file).map_or(Said::No, |folder| self.terraform_in(folder, ask.file, ask.name))
    }

    /// An output or a variable of the module behind a call.
    pub(crate) fn terraform_has(&self, ask: &Ask, of: &Ty) -> Said {
        match of {
            Ty::Module(Module::Package(folder, file)) => self.terraform_in(*folder, *file, ask.name),
            _ => Said::No,
        }
    }

    fn terraform_in(&self, folder: UnitId, file: FileId, name: Name) -> Said {
        let said = self.said(&self.reader.names(folder, Meaning::VALUE, name));
        let has_unread = || {
            let directory = directory_of(self.reader.path_of(file)).unwrap_or_default();
            self.reader.is_damaged(folder) || self.reader.has_unread(directory)
        };
        if said == Said::No && has_unread() { Said::Unread(Reason::IncompleteUnit) } else { said }
    }

    /// The files of the folder that a module call loads. Nothing if the address leads out of the project.
    fn terraform_folder(&self, file: FileId, from: &str) -> Option<impl Iterator<Item = (FileId, UnitId)> + use<'g>> {
        let is_drive = from.as_bytes().get(1) == Some(&b':');
        let is_local = is_drive || ["./", "../", "/"].iter().any(|start| from.starts_with(start));
        let directory = directory_of(self.reader.path_of(file)).unwrap_or_default();
        is_local.then(|| self.reader.importable(&join(directory, from)).map(|(file, unit, ..)| (file, unit)))
    }

    /// A call depends on every file of the folder.
    pub(crate) fn terraform_import_target(&self, from: &str) -> Lead<ImportTarget> {
        let Some(folder) = self.terraform_folder(self.file, from) else { return Lead::only(ImportTarget::Outside) };
        let mut files = folder.map(|(file, _)| ImportTarget::File(file));
        let Some(target) = files.next() else { return Lead::only(ImportTarget::Missing) };
        let others: Rc<[_]> = files.collect();
        Lead { others: Some(others), ..Lead::only(target) }
    }

    pub(crate) fn terraform_loaded(&self, at: Written<'g>, import: ImportId) -> Ty<'g> {
        let Some(mut folder) = self.terraform_folder(at.file(), at.import(import).0) else {
            // A module from elsewhere has nothing of this project.
            return Ty::Outside(Origin::Closed);
        };
        folder.next().map_or(Ty::Unknown, |(file, folder)| Ty::Module(Module::Package(folder, file)))
    }
}
