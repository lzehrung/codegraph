//! What SQL answers.

use super::{Relation, Rules, Sharing};
use crate::engine::facts::{sql, Kind};

pub(super) static RULES: Rules = Rules {
    lower: sql::lower,
    presentation: Some(sql::shown),
    mended: Some(sql::mended),
    kinds: &[(Kind::NO_NAME, sql::NOT_NAMES), (Kind::LIST, sql::LISTS)],
    // Every file works on the same database.
    sharing: Sharing::Program,
    relation: |_, _, _| Relation::Together,
    key: |resolver, id, name, of| resolver.sql_key(id, name, of),
    ..Rules::OPEN
};
