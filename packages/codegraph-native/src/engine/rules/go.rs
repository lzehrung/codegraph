//! What Go answers.

use super::{At, MemberEdges, Reach, Rules, Sharing, Undeclared};
use crate::engine::answers;
use crate::engine::facts::flags::go as marks;
use crate::engine::facts::{go, Kind};
use crate::engine::resolve::{ImportTarget, Lead, Origin, Ty};
use crate::engine::tables::go_condition::{conditions_of, relation};
use crate::engine::tables::Passes;

pub(super) static RULES: Rules = Rules {
    lower: go::lower,
    presentation: None,
    declaration: |flags, role| matches!(role, super::DeclRole::TiedName) && marks::embedded(flags),
    skim: go::skim,
    kinds: &[
        (Kind::NO_NAME, &go::NOT_NAMES),
        (Kind::OF_PARENT, &["identifier", "type_identifier"]),
        (Kind::TEXT, &["interpreted_string_literal_content", "raw_string_literal_content"]),
        (Kind::ROLES, &["field_declaration", "generic_type", "qualified_type"]),
    ],
    mended: None,
    symbols: None,
    // No string is a name.
    quoted: |_, _| None,
    documented: None,
    known_as: None,
    normal: None,
    type_names: None,
    applies_types: true,
    takes_text: false,
    takes_found: false,
    lists_likely: false,
    runs_variables: true,
    sharing: Sharing::Package,
    build_marker: None,
    // A constraint, a platform in the file name, and `_test.go`.
    conditions: conditions_of,
    relation: |reader, one, other| relation(reader.conditions(one), reader.conditions(other)),
    variant: super::same_position,
    settles: |_, _, _, _| None,
    reaches: |_, _, _| None,
    constructor: None,
    telling_decls: 2,
    import_target: |resolver, import, _| {
        Lead::only(import.map_or(ImportTarget::Missing, |import| resolver.go_import_target(import)))
    },
    loaded: |_, _, _| Ty::Unknown,
    imported: |resolver, at, import, _| resolver.go_import(at, import),
    // No order decides between the file and a dot import, so nobody asks.
    ordered: None,
    in_build: None,
    is_decided: None,
    brought: |_, _, _, _| None,
    module_name: |_, _| None,
    holds: None,
    globs: None,
    // A package gives away nothing but its own declarations.
    passes: |_| Passes::NOTHING,
    exported: None,
    has: |resolver, ask, of| resolver.go_has(ask, of),
    beyond: &[
        |resolver, ask| resolver.go_imported(ask),
        |resolver, ask| resolver.go_own(ask),
        |resolver, ask| resolver.go_dotted(ask),
        |resolver, ask| resolver.go_word(ask),
    ],
    undeclared: Undeclared::UNKNOWN,
    picks: None,
    element: None,
    key: |resolver, id, name, of| resolver.go_key(id, name, of),
    outside: |resolver, at, id, _, args| match args {
        [] => resolver.go_outside(at, id),
        _ => Ty::Outside(Origin::Carrier),
    },
    built_in_call: |resolver, at, callee, args| resolver.go_built_in_call(at, callee, args),
    embeds: answers::EdgeLabel::Implements,
    member_edges: MemberEdges::Calls,
    exported_as: None,
    renames_imports: false,
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global]),
        (At::Label, &[]),
        // A lower-case name of another package is out of reach behind a dot. Nobody uses that yet, so it stays a doubt.
    ],
    parts: None,
    announcements: None,
    related: None,
    unlisted: None,
    unproven: answers::go::unproven,
    new_name_obstacle: |generation, target, _, sites, name| answers::go::hidden(generation, target, sites, name),
    parted: Some(answers::go_structs::parted),
    depends: super::is_no_namespace,
    depends_silently: false,
    overloads: None,
    // The engine finds packages among the files that it has, and never asks for another one.
    files_behind: |_, _, _| Vec::new(),
    held: None,
    taken_whole: None,
    global_objects: None,
    given_names: |_| &[],
    roles: |node, around, _| go::roles(node, around),
};
