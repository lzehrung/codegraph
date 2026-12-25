//! What JavaScript and TypeScript answer.

use super::{Rules, Sharing};
use crate::engine::facts::ecma;

pub(super) static RULES: Rules = Rules {
    lower: ecma::lower,
    skim: ecma::skim,
    not_names: &ecma::NOT_NAMES,
    has_type_names: true,
    has_name_keys: false,
    // Inference, defaults and conditional types decide as well, so nothing is known outside of the declaration.
    applies_types: false,
    sharing: Sharing::Scripts,
    conditions: |_, _| Vec::new(),
    telling_decls: 1,
    spells_imports: true,
};
