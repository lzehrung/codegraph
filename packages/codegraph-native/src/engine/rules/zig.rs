//! Zig uses one room for types and values. Labels live only on the block they name.
use super::{At, MemberEdges, Reach, Rules};
use crate::engine::answers;
use crate::engine::facts::{flags::zig as marks, zig, DeclKind, Kind};

pub(super) static RULES: Rules = Rules {
    lower: zig::lower,
    declaration: |flags, role| matches!(role, super::DeclRole::CallAlias) && marks::call_alias(flags),
    presentation: Some(|decl| super::DeclPresentation {
        kind: if marks::type_value(decl.flags) { DeclKind::Type } else { decl.kind },
        ending: "",
        expression_local: false,
        own: u16::from(marks::receiver(decl.flags)),
    }),
    kinds: &[
        // Ordinary text never binds a name. Reflective builtins account for their own keys.
        (Kind::NO_NAME, &[
            "builtin_type", "integer", "float", "boolean", "character", "character_content", "multiline_string", "string_content",
        ]),
        // A quoted identifier is one token, not a string plus a second name inside it.
        (Kind::STRING, &["identifier"]),
        (Kind::OF_PARENT, &["identifier"]),
    ],
    quoted: |node, _| (node.kind() == "identifier").then(|| node.byte_range()),
    normal: Some(|name| {
        if let Some(bare) = name.strip_prefix("@\"").and_then(|s| s.strip_suffix('"')) {
            return bare.to_owned().into();
        }
        name
    }),
    import_target: |resolver, _, from| resolver.zig_import(from),
    files_behind: |path, _, _| vec![path.to_string()],
    exported: Some(|resolver, id| resolver.zig_export(id)),
    loaded: |resolver, at, import| resolver.zig_loaded(at, import),
    has: |resolver, ask, of| resolver.zig_has(ask, of),
    applies_types: true,
    element: Some(|resolver, _, ty, part| resolver.zig_element(ty, part)),
    member_edges: MemberEdges::Accesses,
    // A usingnamespace can bring a public declaration into bare lookup. Calls never name parameters.
    reach: &[(At::Bare, &[Reach::Member, Reach::Shown]), (At::Label, &[])],
    unlisted: Some(|g, target, _| answers::zig::unlisted(g, target)),
    unproven: |_, facts, decl| answers::zig::unproven(facts, decl),
    new_name_obstacle: |generation, target, _, sites, name| answers::zig::new_name(generation, target, sites, name),
    ..Rules::OPEN
};
