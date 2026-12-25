//! Which file an ECMAScript specifier means.

use super::ty::Module;
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EcmaTarget {
    File(FileId),
    Outside,
    Missing,
}

impl EcmaTarget {
    pub(super) fn file(self) -> ImportTarget {
        match self {
            Self::File(file) => ImportTarget::File(file),
            Self::Outside => ImportTarget::Outside,
            Self::Missing => ImportTarget::Missing,
        }
    }
}

impl<'g> Resolver<'g> {
    pub(super) fn ecma_module(&self, _from: FileId, _specifier: &str) -> EcmaTarget {
        let _ = Module::File;
        EcmaTarget::Outside
    }
}
