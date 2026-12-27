use crate::store::Kind;
use crate::store::Kind::*;

pub fn pick() -> Kind {
    Beta // @goto beta @not-ref decoy @known-gap missing_glob_imported_variant observed=not_found
}

pub fn again() -> Kind {
    Beta // @ref beta @known-gap missing_glob_imported_variant observed=none
}
