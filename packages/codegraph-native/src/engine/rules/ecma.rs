//! What JavaScript and TypeScript answer.

use std::collections::HashSet;

use super::{At, Reach, Relation, Rules, Sharing};
use crate::engine::answers::{self, Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::{ecma, Decl, Flags, Kind, Usage};
use crate::engine::generation::Generation;
use crate::engine::resolve;

pub(super) static RULES: Rules = Rules {
    lower: ecma::lower,
    skim: ecma::skim,
    kinds: &[
        (Kind::NO_NAME, &ecma::NOT_NAMES),
        (Kind::STRING, &["string", "template_string", "template_literal_type"]),
        (Kind::TEXT, &["string_fragment"]),
        (Kind::OF_PARENT, &["identifier", "type_identifier", "property_identifier"]),
        (Kind::DECLARATOR, &["nested_identifier", "variable_declarator"]),
        (Kind::EXPORT, &["export_statement"]),
        (Kind::ASSIGNMENT, &["assignment_expression"]),
        (Kind::STATEMENT, &["expression_statement"]),
        (Kind::ROLES, &["literal_type", "method_definition", "object", "object_assignment_pattern", "object_pattern"]),
        (Kind::ROLES, &["optional_parameter", "pair", "required_parameter"]),
        (Kind::BLOCK, &["ambient_declaration", "module"]),
    ],
    quoted: ecma::quoted,
    has_type_names: true,
    // Inference, defaults and conditional types decide as well, so nothing is known outside of the declaration.
    applies_types: false,
    sharing: Sharing::Scripts,
    conditions: |_, _| Vec::new(),
    // Which scripts run in one program is written in configuration that nothing here reads.
    relation: |_, one, other| if one == other { Relation::Together } else { Relation::Unknown },
    constructor: None,
    telling_decls: 1,
    import_target: |resolver, import| resolver.ecma_import_target(import),
    export_target: |resolver, from| resolver.ecma_export_target(from),
    imported: |resolver, import, usage| resolver.ecma_import(import, usage),
    written_import: |resolver, at, import, usage| resolver.ecma_written_import(at, import, usage),
    passes: |resolver| resolver.ecma_passes(),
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
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global]),
        // An import that finds nothing asked for a name that the module does not export.
        (At::Clause, &[Reach::Shown, Reach::Member]),
        // Whatever stands before the dot can be a module as a whole, from `await import("./other")`, or the global object.
        (At::Dot, &[Reach::Shown, Reach::Global, Reach::Member]),
        (At::Key, &[Reach::Member]),
        (At::Label, &[]),
    ],
    has_module_values: true,
    is_shown: None,
    related: Some(answers::members::related),
    unproven: answers::ecma::unproven,
    opaque_package_doubts: false,
    new_name_obstacle: Some(other_form),
    parted: Some(answers::members::alike),
    has_export_clauses: true,
    has_overloads: true,
    // AngularJS
    frameworks: &["angular"],
    files_behind: resolve::ecma_modules::files_behind,
    global_objects: &resolve::ecma::GLOBAL_OBJECTS,
    // Node runs a file inside of a function with these parameters, unless its end says that it is a module.
    given_names: |path| match path.rsplit('.').next() {
        Some("mjs" | "mts") => &[],
        _ => &["__dirname", "__filename", "exports", "module", "require"],
    },
    roles: ecma::roles,
};

/// `<Button />` with a new name in lower case is an element of the page and no component, and a signature `new()` the
/// one of a constructor.
fn other_form(generation: &Generation, targets: &HashSet<Declared>, sites: &[Site], name: &str) -> Option<Doubt> {
    let is_signature = |decl: &Decl| decl.flags.has(Flags::MEMBER) && decl.flags.has(Flags::SIGNATURE);
    let signatures = targets.iter().filter(|each| name == "new" && each.get(generation).is_some_and(is_signature));
    if let Some(signature) = signatures.min_by_key(|each| (each.file, each.decl.index())) {
        let at = generation.facts(signature.file)?.declaring_use(signature.decl);
        return Some(Doubt { kind: DoubtKind::Captured, file: signature.file, at });
    }
    let is_element =
        |site: &&Site| generation.facts(site.file).is_some_and(|facts| facts.uses[site.at].usage == Usage::ElementName);
    let tag = sites.iter().filter(|_| ecma::is_intrinsic_element_name(name)).find(is_element)?;
    Some(Doubt { kind: DoubtKind::Tag, file: tag.file, at: Some(tag.at) })
}
