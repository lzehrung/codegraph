//! What C and C++ answer.

use super::Rules;
use crate::engine::facts::{cpp, Kind, Roles};

pub(super) static RULES: Rules = Rules {
    kinds: &[
        (Kind::NO_NAME, cpp::NOT_NAMES),
        // The body of a macro is one token, and each word in it can be a name.
        (Kind::STRING, &["preproc_arg"]),
        (Kind::TEXT, &["string_content", "raw_string_content"]),
    ],
    quoted: |body, _| Some(body.byte_range()),
    roles: |node, _, _| Some(if node.kind() == "preproc_arg" { Roles::WORDS } else { Roles::ANY }),
    ..Rules::OPEN
};
