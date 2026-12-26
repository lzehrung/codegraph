//! What JavaScript and TypeScript answer.

use std::collections::HashSet;
use std::sync::LazyLock;

use super::{Rules, Sharing};
use crate::engine::answers::{self, Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::{ecma, Decl, Flags, Kind, Usage};
use crate::engine::generation::Generation;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve;

static DEFAULT: LazyLock<HashedSet<Name>> = LazyLock::new(|| HashedSet::from_iter([Name::new("default")]));

pub(super) static RULES: Rules = Rules {
    lower: ecma::lower,
    skim: ecma::skim,
    kinds: &[
        (Kind::NO_NAME, &ecma::NOT_NAMES),
        (Kind::STRING, &["string", "template_string", "template_literal_type"]),
        (Kind::TEXT, &["string_fragment"]),
        (Kind::OF_PARENT, &["identifier", "type_identifier", "property_identifier"]),
        (Kind::DECLARATOR, &["variable_declarator"]),
        (Kind::EXPORT, &["export_statement"]),
        (Kind::ASSIGNMENT, &["assignment_expression"]),
        (Kind::STATEMENT, &["expression_statement"]),
    ],
    quoted: ecma::quoted,
    has_type_names: true,
    // Inference, defaults and conditional types decide as well, so nothing is known outside of the declaration.
    applies_types: false,
    sharing: Sharing::Scripts,
    conditions: |_, _| Vec::new(),
    can_meet: |_, _| true,
    telling_decls: 1,
    import_target: |resolver, import| resolver.ecma_import_target(import),
    export_target: |resolver, from| resolver.ecma_export_target(from),
    // The conditions of a package decide.
    module_versions: |resolver, at, id| resolver.ecma_module_versions(at, id),
    imported: |resolver, import, usage| resolver.ecma_import(import, usage),
    passes: |resolver| resolver.ecma_passes(),
    kept_from_stars: &DEFAULT,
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
    related: Some(answers::members::related),
    asks_for: answers::ecma::asks_for,
    unproven: answers::ecma::unproven,
    opaque_package_doubts: false,
    rename_twins: true,
    new_name_obstacle: Some(other_form),
    parted: Some(answers::members::alike),
    has_export_clauses: true,
    has_overloads: true,
    // AngularJS
    frameworks: &["angular"],
    files_behind: resolve::ecma_modules::files_behind,
    loads_any: resolve::ecma_modules::loads_any,
    may_be_outside: answers::ecma::may_be_declared_outside,
    global_objects: &resolve::ecma::GLOBAL_OBJECTS,
    platform_names: &resolve::ecma::PLATFORM_NAMES,
    spells_name: ecma::spells_name,
};

/// `<Button />` with a new name in lower case is an element of the page and no component, and a signature `new()` the
/// one of a constructor.
fn other_form(generation: &Generation, targets: &HashSet<Declared>, sites: &[Site], name: &str) -> Option<Doubt> {
    let is_signature = |decl: &Decl| decl.flags.has(Flags::MEMBER) && decl.flags.has(Flags::SIGNATURE);
    let mut signatures = targets.iter().filter(|each| name == "new" && each.get(generation).is_some_and(is_signature));
    if let Some(signature) = signatures.next() {
        let at = generation.facts(signature.file)?.declaring_use(signature.decl);
        return Some(Doubt { kind: DoubtKind::Captured, file: signature.file, at });
    }
    let is_element =
        |site: &&Site| generation.facts(site.file).is_some_and(|facts| facts.uses[site.at].usage == Usage::ElementName);
    let tag = sites.iter().filter(|_| ecma::is_intrinsic_element_name(name)).find(is_element)?;
    Some(Doubt { kind: DoubtKind::Tag, file: tag.file, at: Some(tag.at) })
}
