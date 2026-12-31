//! What Ruby answers.

use super::Rules;
use crate::engine::facts::{ruby, Kind};

pub(super) static RULES: Rules = Rules {
    kinds: &[
        (Kind::NO_NAME, ruby::NOT_NAMES),
        (Kind::STRING, &["simple_symbol", "bare_symbol"]),
        (Kind::TEXT, &["string_content", "heredoc_content"]),
    ],
    quoted: ruby::symbol,
    ..Rules::OPEN
};
