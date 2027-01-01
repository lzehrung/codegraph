//! All stylesheet selectors are open to uses outside the project.

use super::{At, Reach, Rules};
use crate::engine::facts::{scss, Kind};

pub(super) static RULES: Rules = Rules {
    lower: scss::lower,
    quoted: scss::selector_name,
    kinds: &[(Kind::NO_NAME, scss::VALUES)],
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden]),
        (At::Label, &[Reach::Parameter]),
        (At::Dot, &[Reach::Shown]),
        (At::Clause, &[Reach::Shown]),
    ],
    ..Rules::OPEN
};
