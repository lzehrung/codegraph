//! What JavaScript and TypeScript answer.

use super::{Rules, Sharing};
use crate::engine::answers;
use crate::engine::facts::ecma;
use crate::engine::resolve;

pub(super) static RULES: Rules = Rules {
    lower: ecma::lower,
    skim: ecma::skim,
    not_names: &ecma::NOT_NAMES,
    has_type_names: true,
    has_name_keys: false,
    // Inference, defaults and conditional types decide as well, so nothing is known outside of the declaration.
    applies_types: false,
    sharing: Sharing::Scripts,
    conditions: |_, _| Vec::new(),
    telling_decls: 1,
    spells_imports: true,
    import_target: |resolver, import| resolver.ecma_import_target(import),
    export_target: |resolver, from| resolver.ecma_export_target(from),
    imported: |resolver, import, usage| resolver.ecma_import(import, usage),
    exported: |resolver, export| resolver.ecma_exported(export),
    // The scopes of the file hold its own names and those of its imports.
    free: |resolver, _, name, usage| resolver.ecma_global(name, usage),
    outer: |resolver, file, name, usage| resolver.ecma_outer(file, name, usage),
    member: |resolver, receiver, name, usage, _| resolver.ecma_member(receiver, name, usage),
    key: |resolver, id, name, of| resolver.ecma_key(id, name, of),
    outside: |resolver, at, id, receiver| resolver.ecma_outside(at, id, receiver),
    outside_applied: |resolver, base, args| resolver.ecma_outside_applied(base, args),
    built_in_call: |_, _, _, _| None,
    // `const Alias = Class`
    holds_types: true,
    // A property may hold any of several functions.
    calls_fields: false,
    renames_imports: true,
    hides_unexported: true,
    has_module_values: true,
    is_shown: None,
    twins: answers::ecma::twins,
    unproven: answers::ecma::unproven,
    has_export_clauses: true,
    has_overloads: true,
    // AngularJS
    frameworks: &["angular"],
    files_behind: resolve::ecma_modules::files_behind,
    is_global_object: resolve::ecma::is_global_object,
    spells_name: ecma::spells_name,
};
