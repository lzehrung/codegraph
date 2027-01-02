//! What C and C++ answer.

use std::ops::Range;

use tree_sitter::Node;

use super::{At, MemberEdges, ModuleName, OverloadOwner, Relation, Rules, Sharing, Undeclared};
use crate::engine::answers;
use crate::engine::facts::{cpp, DeclKind, Kind, Meaning, Roles};
use crate::engine::resolve::{Lead, Resolution};

pub(super) static RULES: Rules = Rules {
    lower: cpp::lower,
    // Lists have no word for a namespace.
    presentation: Some(|decl| super::DeclPresentation {
        kind: if decl.kind == DeclKind::Namespace { DeclKind::Class } else { decl.kind },
        ending: "",
        expression_local: false,
        own: 0,
    }),
    mended: Some(cpp::mended),
    kinds: &[
        (Kind::NO_NAME, cpp::NOT_NAMES),
        // The body of a macro is one token, and each word in it can be a name.
        (Kind::STRING, &["preproc_arg", "system_lib_string"]),
        (Kind::OF_PARENT, &["destructor_name", "field_identifier", "identifier", "namespace_identifier", "type_identifier"]),
        (Kind::DECLARATOR, &["function_declarator", "init_declarator", "qualified_identifier"]),
        (Kind::EXPORT, &["template_declaration"]),
        (Kind::STATEMENT, &["declaration", "field_declaration", "function_definition", "type_definition"]),
    ],
    quoted,
    parts: Some(answers::cpp::parts),
    announcements: Some(answers::cpp::announcements),
    is_decided: Some(|resolver, id, shown, _| resolver.cpp_is_decided(id, shown)),
    exported_as: Some(answers::cpp::exported_as),
    related: Some(answers::cpp_names::related),
    unproven: answers::cpp_names::unproven,
    new_name_obstacle: answers::cpp_names::new_name_obstacle,
    takes_text: true,
    files_behind: |path, _, _| vec![path.to_string()],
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
    element: Some(|resolver, _, of, part| resolver.cpp_element(of, part)),
    key: |resolver, id, name, of| resolver.cpp_key(id, name, of),
    outside: |resolver, at, id, before, given| resolver.cpp_outside(at, id, before, given),
    built_in_call: |resolver, at, callee, args| resolver.cpp_called(at, callee, args),
    member_edges: MemberEdges::Every,
    reach: &[(At::Label, &[])],
    overloads: Some(OverloadOwner::Scope),
    roles: |node, _, _| Some(if node.kind() == "preproc_arg" { Roles::WORDS } else { Roles::ANY }),
    ..Rules::OPEN
};

/// What stands between the quotes of a path behind `#include`. No other string is a name.
fn quoted(node: Node, _: &str) -> Option<Range<usize>> {
    let whole = node.byte_range();
    let is_path = || whole.len() > 1 && node.parent().is_some_and(|of| of.kind() == "preproc_include");
    match node.kind() {
        "preproc_arg" => Some(whole),
        "string_literal" | "system_lib_string" if is_path() => Some(whole.start + 1..whole.end - 1),
        _ => None,
    }
}
