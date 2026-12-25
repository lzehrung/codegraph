//! What Go answers.

use super::{Rules, Sharing};
use crate::engine::facts::go;
use crate::engine::tables::conditions_of;

pub(super) static RULES: Rules = Rules {
    lower: go::lower,
    skim: go::skim,
    not_names: &go::NOT_NAMES,
    has_type_names: false,
    // `T{name: value}` has a field if `T` is a struct, and any expression if it is a map.
    has_name_keys: true,
    applies_types: true,
    sharing: Sharing::Package,
    // A constraint, a platform in the file name, and `_test.go`.
    conditions: conditions_of,
    telling_decls: 2,
    // Without an alias it binds the name in the package clause of other files.
    spells_imports: false,
};
