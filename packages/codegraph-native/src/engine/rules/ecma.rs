//! What JavaScript and TypeScript answer.

use std::collections::HashSet;

use super::{At, MemberEdges, Reach, Relation, Rules, Sharing, Undeclared};
use crate::engine::answers::{self, Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::flags::ecma as marks;
use crate::engine::facts::{ecma, Decl, Flags, Kind, Meaning, Usage};
use crate::engine::generation::Generation;
use crate::engine::resolve::{self, Said};

pub(super) static RULES: Rules = Rules {
    lower: ecma::lower,
    presentation: None,
    declaration: |flags, role| match role {
        super::DeclRole::NominalOwner => marks::nominal(flags),
        super::DeclRole::ComputedHead => marks::computed_key(flags),
        _ => false,
    },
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
    mended: Some(ecma::mended),
    symbols: None,
    quoted: |node, _| ecma::quoted(node),
    documented: None,
    known_as: None,
    normal: None,
    type_names: Some(Meaning::VALUE),
    // Inference, defaults and conditional types decide as well, so nothing is known outside of the declaration.
    applies_types: false,
    takes_text: false,
    takes_found: false,
    lists_likely: false,
    runs_variables: true,
    sharing: Sharing::Scripts,
    build_marker: None,
    conditions: |_, _| Vec::new(),
    // Which scripts run in one program is written in configuration that nothing here reads.
    relation: |_, one, other| if one == other { Relation::Together } else { Relation::Unknown },
    variant: super::same_position,
    settles: |_, _, _, _| None,
    reaches: |_, _, _| None,
    constructor: None,
    telling_decls: 1,
    import_target: |resolver, import, from| resolver.ecma_import_target(import, from),
    loaded: |resolver, at, import| resolver.loaded(at, import),
    imported: |resolver, at, import, usage| resolver.ecma_import(at, import, usage),
    // `export *` gives names to other files, and none to this one.
    ordered: None,
    in_build: None,
    is_decided: None,
    brought: |_, _, _, _| None,
    module_name: |_, _| None,
    holds: None,
    globs: None,
    passes: |resolver| resolver.ecma_passes(),
    exported: Some(|resolver, export| resolver.ecma_exported(export)),
    // The scopes of the file hold its own names and those of its imports.
    has: |resolver, ask, of| resolver.ecma_member(of, ask.name, ask.usage).into(),
    beyond: &[|resolver, ask| {
        Said::Here(match ask.id {
            Some(_) => resolver.ecma_global(ask.name, ask.usage),
            None => resolver.ecma_outer(ask.file, ask.name, ask.usage),
        })
    }],
    undeclared: Undeclared::UNKNOWN,
    picks: None,
    element: Some(|resolver, at, ty, part| resolver.ecma_element(at, ty, part)),
    key: |resolver, id, name, of| resolver.ecma_key(id, name, of),
    outside: |resolver, at, id, receiver, args| match args {
        [] => resolver.ecma_outside(at, id, receiver),
        _ => resolver.ecma_applied(at, id, args),
    },
    built_in_call: |resolver, at, callee, args| resolver.ecma_call(at.at(callee), args),
    // A property may hold any of several functions.
    member_edges: MemberEdges::None,
    embeds: crate::engine::answers::EdgeLabel::Implements,
    exported_as: None,
    renames_imports: true,
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global]),
        // An import that finds nothing asked for a name that the module does not export.
        (At::Clause, &[Reach::Shown, Reach::Member]),
        // Whatever stands before the dot can be a module as a whole, from `await import("./other")`, or the global object.
        (At::Dot, &[Reach::Shown, Reach::Global, Reach::Member]),
        (At::Key, &[Reach::Member]),
        // No call has labels, but the markup of a component sets and reads its properties by their names.
        (At::Label, &[Reach::Member]),
    ],
    parts: None,
    announcements: None,
    related: Some(answers::members::related),
    unlisted: None,
    unproven: answers::ecma::unproven,
    new_name_obstacle: |generation, _, targets, sites, name| other_form(generation, targets, sites, name),
    parted: Some(answers::members::alike),
    depends: super::is_no_namespace,
    depends_silently: false,
    overloads: Some(super::OverloadOwner::Scope),
    files_behind: resolve::ecma_modules::files_behind,
    held: None,
    taken_whole: None,
    global_objects: Some(&resolve::ecma::GLOBAL_OBJECTS),
    // Node runs a file inside of a function with these parameters, unless its end says that it is a module.
    given_names: |path| match path.rsplit('.').next() {
        Some("mjs" | "mts") => &[],
        _ => &["__dirname", "__filename", "exports", "module", "require"],
    },
    roles: |node, around, _| ecma::roles(node, around),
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
