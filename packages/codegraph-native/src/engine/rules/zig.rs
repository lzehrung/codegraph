//! Zig uses one room for types and values. Labels live only on the block they name.
use super::{At, Rules};
use crate::engine::answers::{Doubt, DoubtKind};
use crate::engine::facts::{zig, Kind};
use crate::engine::resolve::Reason;

pub(super) static RULES: Rules = Rules {
    lower: zig::lower,
    kinds: &[
        (Kind::NO_NAME, &["builtin_type", "integer", "float", "boolean", "character", "multiline_string"]),
        (Kind::STRING, &["string", "multiline_string"]),
        (Kind::OF_PARENT, &["identifier"]),
    ],
    normal: Some(|name| {
        if let Some(bare) = name.strip_prefix("@\"").and_then(|s| s.strip_suffix('"')) {
            return bare.to_owned().into();
        }
        name
    }),
    reach: &[(At::Bare, &[])],
    // Reflection and computed names may use a declaration without spelling it here.
    unlisted: Some(|generation, target| {
        let at = generation.facts(target.file)?.declaring_use(target.decl);
        Some(Doubt { kind: DoubtKind::OpenUse(Reason::Unsupported), file: target.file, at })
    }),
    ..Rules::OPEN
};
