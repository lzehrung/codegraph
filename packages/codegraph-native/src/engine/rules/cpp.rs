//! What C and C++ answer.

use std::ops::Range;

use tree_sitter::Node;

use super::{At, MemberEdges, ModuleName, OverloadOwner, Relation, Rules, Sharing, Undeclared};
use crate::engine::facts::{cpp, Kind, Meaning, Roles};
use crate::engine::resolve::{Lead, Origin, Resolution, Ty};

pub(super) static RULES: Rules = Rules {
    lower: cpp::lower,
    mended: Some(cpp::mended),
    kinds: &[
        (Kind::NO_NAME, cpp::NOT_NAMES),
        // The body of a macro is one token, and each word in it can be a name.
        (Kind::STRING, &["preproc_arg", "string_literal", "system_lib_string"]),
        (Kind::TEXT, &["string_content", "raw_string_content"]),
    ],
    quoted,
    type_names: Some(Meaning::TYPE),
    applies_types: true,
    sharing: Sharing::Program,
    relation: |_, _, _| Relation::Together,
    // Declarations of one function in several places, but not two functions of one name.
    variant: |_, one, _, other| one.path == other.path && one.kind == other.kind,
    import_target: |resolver, import, from| Lead::only(resolver.cpp_include(import, from)),
    module_name: |path, _| {
        let name = path.rsplit('/').next().unwrap_or(path);
        Some(ModuleName::Directory { directory: "", name, rank: 0 })
    },
    passes: |resolver| resolver.cpp_passes(),
    has: |resolver, ask, of| resolver.cpp_has(ask, of),
    beyond: &[|resolver, ask| resolver.cpp_beyond(ask)],
    // What no file of the project declares comes from a library.
    undeclared: Undeclared { alone: Resolution::External, ..Undeclared::UNKNOWN },
    picks: Some(|resolver, id, found| resolver.cpp_picked(id, found)),
    element: Some(|resolver, _, of, _| resolver.cpp_element(of)),
    key: |resolver, id, name, of| resolver.cpp_key(id, name, of),
    // What a library holds or gives back can be of the project.
    outside: |_, _, _, before, given| {
        Ty::Outside(if before.is_none() && given.is_empty() { Origin::Unread } else { Origin::Handed })
    },
    member_edges: MemberEdges::Accesses,
    reach: &[(At::Label, &[])],
    overloads: Some(OverloadOwner::Scope),
    roles: |node, around, _| match node.kind() {
        "preproc_arg" => Some(Roles::WORDS),
        "string_literal" | "system_lib_string" => {
            around.next().filter(|of| of.kind() == "preproc_include").map(|_| Roles::ANY)
        }
        _ => Some(Roles::ANY),
    },
    ..Rules::OPEN
};

/// What stands between the quotes of a path. A string with a letter in front of it is none.
fn quoted(node: Node, source: &str) -> Option<Range<usize>> {
    let (whole, text) = (node.byte_range(), &source[node.byte_range()]);
    let is_path = node.kind() == "system_lib_string" || text.starts_with('"');
    match node.kind() {
        "preproc_arg" => Some(whole),
        "string_literal" | "system_lib_string" if is_path && text.len() > 1 => Some(whole.start + 1..whole.end - 1),
        _ => None,
    }
}
