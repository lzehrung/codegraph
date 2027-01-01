//! Zig uses one room for types and values. Labels live only on the block they name.
use super::{At, MemberEdges, Rules};
use crate::engine::answers::{Doubt, DoubtKind};
use crate::engine::facts::{zig, Kind};
use crate::engine::resolve::Reason;

pub(super) static RULES: Rules = Rules {
    lower: zig::lower,
    kinds: &[
        (Kind::NO_NAME, &["builtin_type", "integer", "float", "boolean", "character", "multiline_string"]),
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
    exported: Some(|resolver, id| resolver.zig_export(id)),
    loaded: |resolver, at, import| resolver.zig_loaded(at, import),
    has: |resolver, ask, of| resolver.zig_has(ask, of),
    applies_types: true,
    element: Some(|resolver, _, ty, part| resolver.zig_element(ty, part)),
    member_edges: MemberEdges::Accesses,
    reach: &[(At::Bare, &[])],
    // Reflection and computed names may use a declaration without spelling it here.
    unlisted: Some(|generation, target| {
        let at = generation.facts(target.file)?.declaring_use(target.decl);
        Some(Doubt { kind: DoubtKind::OpenUse(Reason::Unsupported), file: target.file, at })
    }),
    ..Rules::OPEN
};
