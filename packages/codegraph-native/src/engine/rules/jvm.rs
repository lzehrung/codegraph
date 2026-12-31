//! Java and Kotlin share the package tables, but not the grammar or the order of lookup.
use super::{At, Relation, Rules, Sharing, Undeclared};
use crate::engine::answers::{jvm as names, jvm_kotlin as kotlin_names};
use crate::engine::facts::{
    jvm::{self, kotlin},
    Kind, Meaning, Roles,
};
use crate::engine::resolve::{Reason, Resolution, Said};
use crate::engine::tables::Passes;

pub(super) const RULES: Rules = Rules {
    lower: jvm::lower,
    presentation: None,
    declaration: |_, _| false,
    skim: jvm::skim,
    kinds: &[
        (Kind::NO_NAME, jvm::NOT_NAMES),
        (Kind::LINKS, &["block_comment"]),
        (Kind::OF_PARENT, &["identifier"]),
        (Kind::DECLARATOR, &["variable_declarator"]),
        (Kind::TEXT, &["string_fragment", "multiline_string_fragment"]),
        (Kind::ROLES, &["formal_parameter", "string_literal"]),
    ],
    mended: None,
    symbols: None,
    quoted: |_, _| None,
    documented: Some(jvm::names_in_comment),
    normal: Some(jvm::normal),
    type_names: Some(Meaning::TYPE),
    applies_types: true,
    sharing: Sharing::Program,
    build_marker: Some(".build-directory"),
    conditions: |_, _| Vec::new(),
    relation: |reader, a, b| {
        let directory = |file| reader.build_directories(file, ".build-directory").next().map(|dir| reader.rules().key(dir));
        if a == b || directory(a) == directory(b) { Relation::Together } else { Relation::Separate }
    },
    variant: super::same_position,
    settles: |_, _, _, _| None,
    reaches: |_, _, _| None,
    constructor: None,
    telling_decls: usize::MAX,
    import_target: |resolver, id, from| resolver.jvm_import(id, from),
    imported: |resolver, at, id, usage| {
        if resolver.reads_kotlin(at.file()) {
            resolver.kotlin_imported(at, id, usage)
        } else {
            Resolution::Unresolved(Reason::Unsupported)
        }
    },
    ordered: None,
    in_build: None,
    is_decided: None,
    brought: |_, _, _, _| None,
    module_name: |_, _| None,
    holds: None,
    globs: None,
    passes: |_| Passes::NOTHING,
    exported: None,
    has: |resolver, ask, of| resolver.jvm_member(of, ask.name, ask.usage, ask.file).into(),
    beyond: &[|resolver, ask| {
        Said::Here(match ask.id {
            Some(id) => resolver.jvm_free(id, ask.name, ask.usage),
            // A value of a Kotlin file can stand for something in a Java file.
            None if resolver.reads_kotlin(ask.file) => resolver.kotlin_free(ask.name, ask.usage),
            None => Resolution::Unresolved(Reason::UnknownName),
        })
    }],
    undeclared: Undeclared::UNKNOWN,
    picks: Some(|resolver, id, found| resolver.jvm_selection(id, resolver.jvm_picked(id, found))),
    element: Some(|resolver, at, of, part| resolver.jvm_element(at, of, part)),
    key: |resolver, id, name, of| resolver.jvm_selection(id, resolver.jvm_qualified(id, name, of)),
    outside: |resolver, at, id, receiver, given| resolver.jvm_outside(at, id, receiver, given),
    built_in_call: |resolver, at, callee, args| Some(resolver.jvm_called(at, callee, args)),
    member_edges: super::MemberEdges::None,
    renames_imports: false,
    reach: &[(At::Label, &[])],
    related: Some(names::related),
    unproven: names::unproven,
    new_name_obstacle: names::new_name_obstacle,
    parted: None,
    overloads: Some(super::OverloadOwner::StaticImports),
    files_behind: |_, _, _| Vec::new(),
    held: None,
    global_objects: None,
    given_names: |_| &[],
    roles: |node, around, source| {
        if node.kind() == "string_fragment" {
            if around.nth(1)?.kind() != "argument_list" || jvm::is_message(around.next()?, source) {
                return None;
            }
        }
        let component =
            node.kind() == "identifier" && around.nth(2).is_some_and(|outer| outer.kind() == "record_declaration");
        Some(if component { Roles::VALUE | Roles::DECLARES } else { Roles::ANY })
    },
};

pub(crate) static KOTLIN: Rules = Rules {
    lower: kotlin::lower,
    kinds: &[
        (Kind::NO_NAME, kotlin::NOT_NAMES),
        (Kind::LINKS, &["block_comment"]),
        (Kind::OF_PARENT, &["identifier"]),
        (Kind::DECLARATOR, &["variable_declaration"]),
        (Kind::STRING, &["string_content", "identifier", "label", "this_expression"]),
        (Kind::TEXT, &["string_content"]),
        (Kind::HOLES, &["multi_dollar_string_literal"]),
        (Kind::ROLES, &["class_parameter"]),
    ],
    normal: Some(kotlin::normal),
    quoted: kotlin::token,
    documented: Some(kotlin::names_in_comment),
    roles: kotlin::roles,
    variant: kotlin::counterparts,
    reach: &[],
    renames_imports: true,
    module_name: kotlin::facade,
    import_target: |resolver, id, from| resolver.kotlin_import(id, from),
    imported: |resolver, at, id, usage| resolver.kotlin_imported(at, id, usage),
    has: |resolver, ask, of| resolver.kotlin_member(of, ask.name, ask.usage, ask.file).into(),
    beyond: &[|resolver, ask| Said::Here(resolver.kotlin_free(ask.name, ask.usage))],
    key: |resolver, id, name, of| resolver.kotlin_key(id, name, of),
    picks: Some(|resolver, id, found| resolver.kotlin_pick(id, found)),
    element: Some(|resolver, at, of, part| resolver.kotlin_element(at, of, part)),
    built_in_call: |resolver, at, callee, args| resolver.kotlin_called(at, callee, args),
    constructor: Some(jvm::CONSTRUCTOR),
    unproven: kotlin_names::unproven,
    new_name_obstacle: kotlin_names::new_name_obstacle,
    ..RULES
};
