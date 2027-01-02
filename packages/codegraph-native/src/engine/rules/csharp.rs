//! What C# answers.

use super::{At, MemberEdges, Reach, Rules, Sharing, Undeclared};
use crate::engine::answers;
use crate::engine::facts::{csharp, Kind, Meaning};
use crate::engine::resolve::csharp::relation;
use crate::engine::resolve::{ImportTarget, Lead, Reason, Resolution, Ty};
use crate::engine::tables::Passes;

pub(super) static RULES: Rules = Rules {
    lower: csharp::lower,
    presentation: None,
    declaration: |_, _| false,
    skim: csharp::skim,
    kinds: &[
        (Kind::NO_NAME, &csharp::NOT_NAMES),
        (Kind::OF_PARENT, &["identifier"]),
        (Kind::TEXT, &["raw_string_content", "string_literal_content"]),
        (Kind::HOLES, &["interpolation_format_clause"]),
        (Kind::ROLES, &["anonymous_object_creation_expression", "parameter", "tuple_expression"]),
    ],
    mended: None,
    symbols: Some(csharp::has_symbol),
    // No string is a name.
    quoted: |_, _| None,
    documented: Some(csharp::names_in_comment),
    known_as: Some(csharp::known_as),
    normal: Some(csharp::normal),
    // `new Size()` makes a type, also where a property has the name.
    type_names: Some(Meaning::TYPE),
    applies_types: true,
    takes_text: false,
    takes_found: false,
    lists_likely: false,
    runs_variables: true,
    sharing: Sharing::Program,
    build_marker: None,
    conditions: |_, _| Vec::new(),
    relation,
    variant: super::same_position,
    settles: |_, _, _, _| None,
    reaches: |_, _, _| None,
    constructor: Some(csharp::CONSTRUCTOR),
    // Each overload counts.
    telling_decls: usize::MAX,
    // A `using` is no import: it names a namespace or a type, whichever files have parts of it.
    import_target: |_, _, _| Lead::only(ImportTarget::Missing),
    loaded: |_, _, _| Ty::Unknown,
    imported: |_, _, _, _| Resolution::Unresolved(Reason::Unsupported),
    ordered: None,
    in_build: None,
    is_decided: None,
    brought: |_, _, _, _| None,
    module_name: |_, _| None,
    holds: None,
    globs: None,
    passes: |_| Passes::NOTHING,
    exported: None,
    has: |resolver, ask, of| resolver.csharp_has(ask, of),
    // The scopes around a name lead to everything in the project that it can mean.
    beyond: &[|resolver, ask| resolver.csharp_beyond(ask)],
    undeclared: Undeclared { alone: Resolution::External, ..Undeclared::UNKNOWN },
    picks: Some(|resolver, id, found| resolver.csharp_picked(id, found)),
    element: Some(|resolver, at, of, part| resolver.csharp_element(at, of, part)),
    key: |resolver, id, name, of| resolver.csharp_key(id, name, of),
    outside: |resolver, at, id, before, given| resolver.csharp_outside(at, id, before, given),
    built_in_call: |resolver, at, callee, args| Some(resolver.csharp_called(at, callee, args)),
    member_edges: MemberEdges::None,
    embeds: answers::EdgeLabel::Implements,
    exported_as: None,
    renames_imports: false,
    reach: &[(At::Key, &[Reach::Member]), (At::Label, &[Reach::Parameter])],
    parts: None,
    announcements: None,
    related: Some(answers::csharp::related),
    unlisted: None,
    unproven: answers::csharp::unproven,
    new_name_obstacle: answers::csharp::new_name_obstacle,
    parted: None,
    depends: super::is_no_namespace,
    depends_silently: false,
    overloads: Some(super::OverloadOwner::Scope),
    files_behind: |_, _, _| Vec::new(),
    held: None,
    taken_whole: None,
    global_objects: None,
    given_names: |_| &[],
    roles: csharp::roles,
};
