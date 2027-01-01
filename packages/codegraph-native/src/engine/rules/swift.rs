//! Modules share declarations, and extension bodies share the nominal owner's members.
use super::{At, ImportTarget, Lead, MemberEdges, Reach, Relation, Rules, Sharing};
use crate::engine::answers;
use crate::engine::facts::{swift, Kind, Meaning};

pub(super) static RULES: Rules = Rules {
    lower: swift::lower,
    kinds: &[
        (Kind::OF_PARENT, &["simple_identifier", "type_identifier"]),
        (Kind::NO_NAME, &[
            "*_literal", "*_modifier", "*_keyword", "*_specifier", "value_binding_pattern", "self_expression",
            "super_expression", "else", "directive", "wildcard_pattern", "getter_specifier", "setter_specifier",
        ]),
        (Kind::TEXT, &["line_str_text", "multi_line_str_text", "raw_str_part"]),
    ],
    normal: Some(swift::normal),
    declaration: |flags, role| matches!(role, super::DeclRole::DerivedNames) && crate::engine::facts::flags::swift::generated(flags),
    sharing: Sharing::Program,
    type_names: Some(Meaning::TYPE),
    relation: |_, _, _| Relation::Together,
    reach: &[(At::Label, &[Reach::Member, Reach::Parameter])],
    // An extension adds members; it never makes two declarations of
    // the same name into one symbol, even in the same file.
    parts: Some(|_, _| super::Related::default()),
    related: Some(answers::swift::related),
    unproven: answers::swift::unproven,
    new_name_obstacle: |g, target, _, sites, name| answers::swift::new_name(g, target, sites, name),
    constructor: Some("init"),
    has: |r, ask, of| r.swift_has(ask, of),
    element: Some(|r, at, of, part| r.swift_element(at, of, part)),
    built_in_call: |r, at, callee, _| r.swift_collection_call(at.at(callee)),
    beyond: &[|r, ask| r.swift_module(ask), |r, ask| r.swift_imports(ask)],
    picks: Some(|r, id, found| r.swift_picked(id, found)),
    // The file graph records a dependency on the imported module by name,
    // never on an arbitrary file or a synthetic namespace directory.
    import_target: |_, _, _| Lead::only(ImportTarget::Outside),
    depends: |_, _, _, _| false,
    member_edges: MemberEdges::Accesses,
    ..Rules::OPEN
};
