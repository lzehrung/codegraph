//! ECMAScript's rules for names and members.

use super::ty::Ty;
use super::*;
use crate::engine::facts::ExportId;

impl<'g> Resolver<'g> {
    pub(super) fn ecma_import(&self, _import: ImportId) -> Resolution {
        Resolution::External
    }

    pub(super) fn ecma_reexport(&self, _export: ExportId) -> Resolution {
        Resolution::External
    }

    pub(super) fn ecma_global(&self, _name: Name) -> Resolution {
        Resolution::External
    }

    pub(super) fn ecma_outer(&self, _file: FileId, _name: Name) -> Resolution {
        Resolution::External
    }

    pub(super) fn ecma_member(&self, _receiver: &Ty<'g>, _name: Name) -> Resolution {
        Resolution::Unresolved(Reason::UnknownReceiver)
    }
}
