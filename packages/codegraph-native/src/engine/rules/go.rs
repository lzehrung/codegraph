//! What Go answers.

use super::{Rules, Sharing};
use crate::engine::answers;
use crate::engine::facts::go;
use crate::engine::resolve::{ImportTarget, Origin, Reason, Resolution, Ty};
use crate::engine::tables::go_condition::conditions_of;

pub(super) static RULES: Rules = Rules {
    lower: go::lower,
    skim: go::skim,
    not_names: &go::NOT_NAMES,
    has_type_names: false,
    // `T{name: value}` has a field if `T` is a struct, and any expression if it is a map.
    has_name_keys: true,
    applies_types: true,
    sharing: Sharing::Package,
    // A constraint, a platform in the file name, and `_test.go`.
    conditions: conditions_of,
    telling_decls: 2,
    // Without an alias it binds the name in the package clause of other files.
    spells_imports: false,
    import_target: |resolver, import| resolver.go_import_target(import),
    // Go has no export clauses, so nobody asks.
    export_target: |_, _| ImportTarget::Missing,
    imported: |resolver, import, _| resolver.go_import(import),
    exported: |_, _| Resolution::Unresolved(Reason::Unsupported),
    free: |resolver, id, name, _| resolver.go_free(id, name),
    outer: |resolver, file, name, _| resolver.go_outer(file, name).0,
    member: |resolver, receiver, name, _, from| resolver.go_member(receiver, name, from),
    key: |resolver, id, name, of| resolver.go_key(id, name, of),
    outside: |resolver, at, id, _| resolver.go_outside(at, id),
    outside_applied: |_, _, _| Ty::Outside(Origin::Carrier),
    built_in_call: |resolver, at, callee, args| resolver.go_built_in_call(at, callee, args),
    holds_types: false,
    calls_fields: true,
    renames_imports: false,
    // A lower-case name does as well. Nobody uses it yet, so such a name behind an unknown dot stays a doubt.
    hides_unexported: false,
    has_module_values: false,
    is_shown: Some(go::is_exported),
    twins: answers::go::twins,
    unproven: answers::go::unproven,
    has_export_clauses: false,
    has_overloads: false,
    frameworks: &[],
    // The engine finds packages among the files that it has, and never asks for another one.
    files_behind: |_| Vec::new(),
    is_global_object: |_| false,
    // No string of Go does.
    spells_name: |_, _| true,
};
