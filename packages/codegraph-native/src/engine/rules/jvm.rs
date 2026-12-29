//! The JVM family. Kotlin projects stay with the other engine until both sides can be read.
use super::{At, Relation, Rules, Sharing};
use crate::engine::answers::jvm as names;
use crate::engine::facts::{jvm, Kind, Meaning, Roles};
use crate::engine::resolve::{Origin, Reason, Resolution, Ty};
use crate::engine::tables::Passes;

pub(super) static RULES: Rules = Rules {
    lower: jvm::lower,
    skim: |_, _| {},
    kinds: &[
        (Kind::NO_NAME, jvm::NOT_NAMES),
        (Kind::OF_PARENT, &["identifier"]),
        (Kind::DECLARATOR, &["variable_declarator"]),
        (Kind::TEXT, &["string_fragment", "multiline_string_fragment"]),
        (Kind::ROLES, &["formal_parameter", "string_literal"]),
    ],
    symbols: None,
    quoted: |_| None,
    documented: Some(jvm::names_in_comment),
    normal: Some(jvm::normal),
    type_names: Some(Meaning::TYPE),
    applies_types: true,
    sharing: Sharing::Program,
    conditions: |_, _| Vec::new(),
    relation: |_, _, _| Relation::Together,
    settles: |_, _, _, _| None,
    reaches: |_, _, _| None,
    exposed: Some(|resolver| resolver.jvm_exposed()),
    constructor: None,
    telling_decls: usize::MAX,
    import_target: |resolver, id, from| resolver.jvm_import(id, from),
    imported: |_, _, _, _| Resolution::Unresolved(Reason::Unsupported),
    brought: |_, _, _| None,
    module_name: |_| None,
    holds: None,
    passes: |_| Passes::NOTHING,
    exported: None,
    free: |resolver, id, name, usage| resolver.jvm_free(id, name, usage),
    outer: |_, _, _, _| Resolution::Unresolved(Reason::UnknownName),
    member: |resolver, of, name, usage, from| resolver.jvm_member(of, name, usage, from),
    picks: Some(|resolver, id, found| resolver.jvm_accessible(resolver.jvm_picked(id, found))),
    element: Some(|resolver, at, of, part| resolver.jvm_element(at, of, part)),
    key: |resolver, id, name, of| resolver.jvm_accessible(resolver.jvm_qualified(id, name, of)),
    outside: |_, at, id, _, given| {
        let ty = Ty::Outside(Origin::Named(at.name(id).name));
        if given.is_empty() {
            ty.type_name()
        } else {
            Ty::Applied(ty.into(), given.into()).type_name()
        }
    },
    built_in_call: |resolver, at, callee, args| Some(resolver.jvm_called(at, callee, args)),
    calls_fields: false,
    renames_imports: false,
    reach: &[(At::Label, &[])],
    related: Some(names::related),
    unproven: names::unproven,
    new_name_obstacle: names::new_name_obstacle,
    parted: None,
    has_overloads: true,
    files_behind: |_, _, _| Vec::new(),
    held: None,
    global_objects: None,
    given_names: |_| &[],
    roles: |node, around, source| {
        if node.kind() == "string_fragment"
            && around.nth(1).is_some_and(|n| n.kind() == "argument_list")
            && around.next().is_some_and(|call| jvm::is_message(call, source))
        {
            return None;
        }
        let component =
            node.kind() == "identifier" && around.nth(2).is_some_and(|outer| outer.kind() == "record_declaration");
        Some(if component { Roles::VALUE | Roles::DECLARES } else { Roles::ANY })
    },
};
