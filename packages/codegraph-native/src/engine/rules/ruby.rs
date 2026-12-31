//! What Ruby answers.

use super::{At, Reach, Relation, Rules, Sharing, Undeclared};
use crate::engine::answers::{Doubt, DoubtKind};
use crate::engine::facts::{ruby, Kind, Meaning};
use crate::engine::resolve::{Lead, Reason, Resolution};

pub(super) static RULES: Rules = Rules {
    lower: ruby::lower,
    runs_variables: false,
    kinds: &[
        (Kind::NO_NAME, ruby::NOT_NAMES),
        (Kind::OF_PARENT, &["constant", "identifier"]),
        (Kind::STRING, &["simple_symbol", "bare_symbol"]),
        (Kind::TEXT, &["string_content", "heredoc_content"]),
    ],
    quoted: ruby::symbol,
    // Constants are names apart: `def Row(of)` can stand beside `class Row`.
    type_names: Some(Meaning::TYPE),
    // Whatever opens a module adds to it.
    sharing: Sharing::Program,
    relation: |_, _, _| Relation::Together,
    import_target: |resolver, import, from| Lead::only(resolver.ruby_import_target(import, from)),
    has: |resolver, ask, of| resolver.ruby_has(ask, of),
    beyond: &[|resolver, ask| resolver.ruby_inherited(ask), |resolver, ask| resolver.ruby_top(ask)],
    outside: |resolver, at, id, _, _| resolver.ruby_outside(at, id),
    undeclared: Undeclared { alone: Resolution::External, behind_dot: Resolution::External },
    reach: &[(At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global]), (At::Label, &[Reach::Parameter])],
    // Nothing says yet what else depends on a name.
    new_name_obstacle: |_, target, _, _, _| {
        Some(Doubt { kind: DoubtKind::OpenUse(Reason::Unsupported), file: target.file, at: None })
    },
    key: |resolver, _, name, of| resolver.ruby_label(name, of),
    built_in_call: |resolver, at, callee, args| Some(resolver.ruby_call(at, callee, args)),
    depends: crate::engine::resolve::ruby::depends,
    ..Rules::OPEN
};
