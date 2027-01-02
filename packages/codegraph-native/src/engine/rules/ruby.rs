//! What Ruby answers.

use super::{At, Reach, Relation, Rules, Sharing, Undeclared};
use crate::engine::answers;
use crate::engine::facts::flags::ruby as marks;
use crate::engine::facts::{ruby, Kind, Meaning};
use crate::engine::resolve::{Lead, Resolution};

pub(super) static RULES: Rules = Rules {
    lower: ruby::lower,
    presentation: Some(|decl| super::DeclPresentation {
        kind: decl.kind,
        ending: if marks::sets(decl.flags) || marks::only_writes(decl.flags) { "=" } else { "" },
        expression_local: false,
        own: 0,
    }),
    runs_variables: false,
    kinds: &[
        (Kind::NO_NAME, ruby::NOT_NAMES),
        (Kind::OF_PARENT, &["constant", "identifier", "simple_symbol"]),
        // What stands above `private def size` or `attr_reader :size` is about the method.
        (Kind::ASSIGNMENT, &["argument_list"]),
        (Kind::STATEMENT, &["call"]),
        (Kind::DECLARATOR, &["scope_resolution", "setter"]),
        (Kind::BODY, &["body_statement"]),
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
    has: |resolver, ask, of| resolver.ruby_guess(ask, of),
    beyond: &[|resolver, ask| resolver.ruby_inherited(ask), |resolver, ask| resolver.ruby_top(ask)],
    outside: |resolver, at, id, _, _| resolver.ruby_outside(at, id),
    undeclared: Undeclared { alone: Resolution::External, behind_dot: Resolution::External },
    reach: &[(At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global, Reach::Member]), (At::Key, &[Reach::Parameter]), (At::Label, &[Reach::Parameter])],
    unlisted: Some(|g, target, _| answers::ruby::unlisted(g, target)),
    unproven: |_, _, _| None,
    new_name_obstacle: answers::ruby::new_name_obstacle,
    key: |resolver, _, name, of| resolver.ruby_label(name, of),
    built_in_call: |resolver, at, callee, args| Some(resolver.ruby_call(at, callee, args)),
    depends: crate::engine::resolve::ruby::depends,
    depends_silently: true,
    embeds: answers::EdgeLabel::Mixin,
    exported_as: Some(answers::ruby::exported_as),
    ..Rules::OPEN
};
