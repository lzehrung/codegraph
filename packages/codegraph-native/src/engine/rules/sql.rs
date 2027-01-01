//! What SQL answers.

use super::{At, Reach};
use super::{Relation, Rules, Sharing};
use crate::engine::answers;
use crate::engine::facts::{sql, Kind, Roles};

pub(super) static RULES: Rules = Rules {
    lower: sql::lower,
    presentation: Some(sql::shown),
    mended: Some(sql::mended),
    kinds: &[(Kind::NO_NAME, sql::NOT_NAMES), (Kind::LIST, sql::LISTS), (Kind::STRING, sql::ODD_NAMES)],
    quoted: |node, _| sql::ODD_NAMES.contains(&node.kind()).then(|| node.byte_range()),
    // The name of a language or a role is none of the project.
    roles: |_, around, _| around.next().is_none_or(|around| around.kind() != "NonReservedWord").then_some(Roles::ANY),
    // Every file works on the same database.
    sharing: Sharing::Program,
    relation: |_, _, _| Relation::Together,
    parts: Some(answers::sql::parts),
    // Most names ask a table or a place for what has them, which can be anything.
    reach: &[(At::Key, &[Reach::Shown, Reach::Hidden, Reach::Global, Reach::Member, Reach::Parameter])],
    normal: Some(sql::normal),
    known_as: Some(sql::known_as),
    unproven: |_, _, decl| answers::sql::unproven(decl),
    new_name_obstacle: answers::sql::new_name_obstacle,
    key: |resolver, id, name, of| resolver.sql_key(id, name, of),
    ..Rules::OPEN
};
