//! Rust has separate namespaces for types, expressions and macros.

use super::{At, MemberEdges, Reach, Relation, Rules, Sharing};
use crate::engine::answers::DoubtKind;
use crate::engine::facts::{rust, Kind, Roles};
use crate::engine::resolve::{rust as paths, Ty};
use unicode_normalization::UnicodeNormalization;

pub(super) static RULES: Rules = Rules {
    lower: rust::lower,
    skim: |_, _| {},
    kinds: &[
        (Kind::NO_NAME, rust::NOT_NAMES),
        (Kind::STRING, &["lifetime", "label"]),
        (Kind::HOLES, &["line_comment", "block_comment", "raw_string_literal"]),
        (Kind::ROLES, &["field_pattern", "shorthand_field_initializer"]),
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
    import_target: |r, id, from| r.rust_target(id, from),
    imported: |r, at, id, usage| r.rust_import(at, id, usage),
    brought: |r, id, name| r.rust_glob(id, name),
    module_name: paths::module_name,
    holds: Some(|r, id| r.rust_holds(id)),
    passes: |r| r.rust_passes(),
    exported: Some(|r, id| r.rust_export(id)),
    free: |r, id, name, usage| r.rust_free(id, name, usage),
    outer: |r, file, name, usage| r.rust_outer(file, name, usage),
    member: |r, ty, name, usage, _| r.rust_member(ty, name, usage),
    key: |r, _, name, ty| r.rust_key(name, ty),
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
    roles: |node, _, _| Some(match node.kind() {
        "identifier" | "shorthand_field_identifier" => Roles::KEY | Roles::VALUE,
        _ => Roles::ANY,
    }),
};
