//! What JavaScript and TypeScript answer.

use std::sync::LazyLock;

use super::{Rules, Sharing};
use crate::engine::answers::{self, Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::{ecma, DeclKind, Kind, Language, Usage};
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
        (Kind::OF_PARENT, &["identifier", "type_identifier", "property_identifier"]),
        (Kind::DECLARATOR, &["variable_declarator"]),
        (Kind::EXPORT, &["export_statement"]),
    ],
    quoted: ecma::quoted,
    has_type_names: true,
    // Inference, defaults and conditional types decide as well, so nothing is known outside of the declaration.
    applies_types: false,
    sharing: Sharing::Scripts,
    conditions: |_, _| Vec::new(),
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
    unproven: answers::ecma::unproven,
    new_name_obstacle: Some(new_name_obstacle),
    // `unproven` already keeps every member from a new name.
    parted: None,
    has_export_clauses: true,
    has_overloads: true,
    // AngularJS
    frameworks: &["angular"],
    files_behind: resolve::ecma_modules::files_behind,
    global_objects: &resolve::ecma::GLOBAL_OBJECTS,
    spells_name: ecma::spells_name,
};

fn new_name_obstacle(generation: &Generation, target: Declared, sites: &[Site], name: &str) -> Option<Doubt> {
    let facts = generation.facts(target.file)?;
    let decl = target.get(generation)?;
    let declares_type = matches!(decl.kind, DeclKind::Class | DeclKind::Enum | DeclKind::Interface | DeclKind::Type);
    let is_type_keyword = matches!(
        name,
        "any" | "bigint" | "boolean" | "never" | "number" | "object" | "string" | "symbol" | "undefined" | "unknown"
    );
    let kind = DoubtKind::Fixed;
    if declares_type && is_type_keyword && matches!(facts.language, Language::TypeScript | Language::Tsx) {
        return Some(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) });
    }
    if !ecma::is_intrinsic_element_name(name) {
        return None;
    }
    let tag = sites.iter().find(|site| {
        generation.facts(site.file).is_some_and(|facts| facts.uses[site.at].usage == Usage::ElementName)
    })?;
    Some(Doubt { kind, file: tag.file, at: Some(tag.at) })
}
