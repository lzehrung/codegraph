//! All stylesheet selectors are open to uses outside the project.

use super::{At, Reach, Rules};
use crate::engine::answers::{Doubt, DoubtKind};
use crate::engine::facts::{scss, Kind};

pub(super) static RULES: Rules = Rules {
    lower: scss::lower,
    // HTML and script consumers, computed names and the set of Sass entry points are not known here.
    unlisted: Some(|_, target| Some(Doubt { file: target.file, at: None, kind: DoubtKind::Exposed })),
    import_target: |resolver, id, from| resolver.stylesheet(id, from),
    loaded: |resolver, at, id| resolver.sass_module(at, id),
    has: |resolver, ask, ty| resolver.sass_member(ask, ty),
    beyond: &[|resolver, ask| resolver.sass_bare(ask)],
    picks: Some(|resolver, id, found| resolver.sass_slot(id, found)),
    quoted: scss::selector_name,
    kinds: &[
        (Kind::NO_NAME, scss::VALUES),
        // Literal pieces around interpolation or dots are not separate names.
        (Kind::HOLES, &["class_selector", "id_selector", "placeholder_selector", "dotted_value", "color_value"]),
        (Kind::STRING, &["class_selector", "id_selector", "placeholder_selector"]),
    ],
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden]),
        (At::Label, &[Reach::Parameter]),
        (At::Dot, &[Reach::Shown]),
        (At::Clause, &[Reach::Shown]),
    ],
    ..Rules::OPEN
};
