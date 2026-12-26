//! What Go answers.

use std::sync::LazyLock;

use super::{At, Reach, Rules, Sharing};
use crate::engine::answers;
use crate::engine::facts::{go, Kind};
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::{ImportTarget, Lead, Origin, Reason, Resolution, Ty};
use crate::engine::tables::go_condition::{can_meet, conditions_of};
use crate::engine::tables::Passes;

static NO_NAMES: LazyLock<HashedSet<Name>> = LazyLock::new(HashedSet::default);

pub(super) static RULES: Rules = Rules {
    lower: go::lower,
    skim: go::skim,
    kinds: &[
        (Kind::NO_NAME, &go::NOT_NAMES),
        (Kind::OF_PARENT, &["identifier", "type_identifier"]),
        (Kind::TEXT, &["interpreted_string_literal_content", "raw_string_literal_content"]),
        (Kind::ROLES, &["field_declaration", "generic_type", "qualified_type"]),
    ],
    // No string is a name.
    quoted: |_| None,
    has_type_names: false,
    applies_types: true,
    sharing: Sharing::Package,
    // A constraint, a platform in the file name, and `_test.go`.
    conditions: conditions_of,
    can_meet,
    constructor: None,
    telling_decls: 2,
    import_target: |resolver, import| Lead::only(resolver.go_import_target(import)),
    // Go has no export clauses, so nobody asks.
    export_target: |_, _| Lead::only(ImportTarget::Missing),
    // An import means the package with the files of all builds.
    module_versions: |_, _, _| None,
    imported: |resolver, import, _| resolver.go_import(import),
    // Every import counts for the whole file, and no second one can have its name.
    written_import: |_, _, _, _| Resolution::Unresolved(Reason::Unsupported),
    // A package gives away nothing but its own declarations.
    passes: |_| Passes::NOTHING,
    exported: |_, _| Resolution::Unresolved(Reason::Unsupported),
    free: |resolver, id, name, usage| resolver.go_free(id, name, usage),
    outer: |resolver, file, name, usage| resolver.go_outer(file, name, usage).0,
    member: |resolver, receiver, name, _, from| resolver.go_member(receiver, name, from),
    key: |resolver, id, name, of| resolver.go_key(id, name, of),
    outside: |resolver, at, id, _| resolver.go_outside(at, id),
    outside_applied: |_, _, _| Ty::Outside(Origin::Carrier),
    built_in_call: |resolver, at, callee, args| resolver.go_built_in_call(at, callee, args),
    holds_types: false,
    calls_fields: true,
    renames_imports: false,
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global]),
        (At::Label, &[]),
        // A lower-case name of another package is out of reach behind a dot. Nobody uses that yet, so it stays a doubt.
    ],
    has_module_values: false,
    is_shown: Some(go::is_exported),
    twins: answers::go::twins,
    related: None,
    unproven: answers::go::unproven,
    opaque_package_doubts: true,
    rename_twins: false,
    new_name_obstacle: None,
    parted: Some(answers::go_structs::parted),
    has_export_clauses: false,
    has_overloads: false,
    frameworks: &[],
    // The engine finds packages among the files that it has, and never asks for another one.
    files_behind: |_, _| Vec::new(),
    global_objects: &NO_NAMES,
    roles: go::roles,
};
