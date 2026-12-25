//! What Go answers.

use super::Rules;
use crate::engine::facts::go;

pub(super) static RULES: Rules = Rules {
    lower: go::lower,
    skim: go::skim,
    not_names: &go::NOT_NAMES,
    has_type_names: false,
    // `T{name: value}` has a field if `T` is a struct, and any expression if it is a map.
    has_name_keys: true,
    applies_types: true,
};
