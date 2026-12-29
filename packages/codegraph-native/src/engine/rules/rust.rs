//! Rust has separate namespaces for types, expressions and macros.

use super::{At, MemberEdges, Reach, Relation, Rules, Sharing};
use crate::engine::answers::DoubtKind;
use crate::engine::facts::{rust, Kind, Roles};
use crate::engine::resolve::{ImportTarget, Lead, Reason, Resolution, Ty};
use crate::engine::tables::Passes;
use unicode_normalization::UnicodeNormalization;

pub(super) static RULES: Rules = Rules {
    lower: rust::lower,
    skim: |_, _| {},
    kinds: &[
        (Kind::NO_NAME, rust::NOT_NAMES),
        (Kind::STRING, &["lifetime", "label"]),
        (Kind::TEXT, &["string_content"]),
        (Kind::OF_PARENT, &["identifier", "type_identifier", "field_identifier"]),
    ],
    quoted: |node| matches!(node.kind(), "lifetime" | "label").then(|| node.byte_range()),
    normal: Some(|name| {
        let raw = name.strip_prefix("r#");
        if name.is_ascii() && raw.is_none() {
            return name;
        }
        raw.unwrap_or(&name).nfc().collect::<String>().into()
    }),
    has_type_names: true,
    applies_types: true,
    sharing: Sharing::File,
    conditions: |_, _| Vec::new(),
    relation: |_, a, b| if a == b { Relation::Together } else { Relation::Separate },
    settles: |_, _, _, _| None,
    reaches: |_, _, _| None,
    constructor: None,
    telling_decls: usize::MAX,
    import_target: |_, _, _| Lead::only(ImportTarget::Missing),
    imported: |_, _, _, _| Resolution::Unresolved(Reason::MissingModule),
    brought: |_, _, _| None,
    module_name: |_| None,
    holds: None,
    passes: |_| Passes::NOTHING,
    exported: None,
    free: |_, _, _, _| Resolution::Unresolved(Reason::UnknownName),
    outer: |_, _, _, _| Resolution::Unresolved(Reason::UnknownName),
    member: |_, _, _, _, _| Resolution::Unresolved(Reason::UnknownReceiver),
    key: |_, _, _, _| Resolution::Unresolved(Reason::UnknownReceiver),
    outside: |_, _, _, _, _| Ty::Unknown,
    built_in_call: |_, _, _, _| None,
    member_edges: MemberEdges::Accesses,
    renames_imports: true,
    reach: &[
        (At::Bare, &[Reach::Hidden, Reach::Shown]),
        (At::Key, &[Reach::Member]),
        (At::Label, &[]),
    ],
    related: None,
    unproven: |_, _, _| Some(DoubtKind::Outside),
    new_name_obstacle: |_, _, _, _, _| None,
    parted: None,
    has_overloads: false,
    files_behind: |_, _, _| Vec::new(),
    held: None,
    global_objects: None,
    given_names: |_| &[],
    roles: |_, _, _| Some(Roles::ANY),
};
