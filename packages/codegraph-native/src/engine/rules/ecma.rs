//! What JavaScript and TypeScript answer.

use std::sync::LazyLock;

use super::{Rules, Sharing};
use crate::engine::answers::{self, Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::{
    ecma, DeclKind, FileFacts, Flags, Kind, Language, Lexical, Meaning, Place, ScopeId, Usage, UseId,
};
use crate::engine::generation::Generation;
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::resolve;
use crate::engine::tables::FileId;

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
    opaque_package_doubts: false,
    rename_twins: true,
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

fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    sites: &[Site],
    name: &str,
    mentions: &[(FileId, UseId)],
) -> Option<Doubt> {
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
    if ecma::is_intrinsic_element_name(name) {
        if let Some(tag) = sites.iter().find(|site| {
            generation.facts(site.file).is_some_and(|facts| facts.uses[site.at].usage == Usage::ElementName)
        }) {
            return Some(Doubt { kind, file: tag.file, at: Some(tag.at) });
        }
    }
    binding_collision(generation, target, sites, mentions)
}

/// The scope and meaning of a name that introduces a lexical binding at `at`.
fn binding(facts: &FileFacts, at: UseId) -> Option<(ScopeId, Meaning)> {
    let each = &facts.uses[at];
    match each.place {
        Place::Declaration(id) => {
            let decl = &facts.decls[id];
            let is_lexical = !decl.flags.has(Flags::MEMBER) && decl.kind != DeclKind::Label;
            is_lexical.then_some((decl.scope, decl.meaning))
        }
        Place::Import(id) | Place::ImportAlias(id) => {
            let import = &facts.imports[id];
            let meaning = if import.type_only { Meaning::TYPE | Meaning::NAMESPACE } else { Meaning::ANY };
            (import.local_span == Some(each.span)).then_some((import.scope, meaning))
        }
        _ => None,
    }
}

fn holder(facts: &FileFacts, lexical: Lexical) -> Option<ScopeId> {
    match lexical {
        Lexical::Local(id) => Some(facts.decls[id].scope),
        Lexical::Import(id) => Some(facts.imports[id].scope),
        Lexical::Free | Lexical::Unsure => None,
    }
}

fn binding_collision(
    generation: &Generation,
    target: Declared,
    sites: &[Site],
    mentions: &[(FileId, UseId)],
) -> Option<Doubt> {
    let decl = target.get(generation)?;
    if mentions.is_empty() || decl.flags.has(Flags::MEMBER) || decl.kind == DeclKind::Label {
        return None;
    }
    let doubt = |file, at| Some(Doubt { kind: DoubtKind::Collision, file, at: Some(at) });
    let mut renamed = HashedSet::from_iter([(target.file, decl.scope)]);
    for site in sites {
        let facts = generation.facts(site.file)?;
        if let Place::Import(_) = facts.uses[site.at].place {
            if let Some((scope, _)) = binding(facts, site.at) {
                renamed.insert((site.file, scope));
            }
        }
    }
    let mut taken = HashedMap::default();
    for &(file, at) in mentions {
        let facts = generation.facts(file)?;
        if let Some((scope, meaning)) = binding(facts, at) {
            if meaning.overlaps(decl.meaning) && renamed.contains(&(file, scope)) {
                return doubt(file, at);
            }
            for meaning in meaning.each() {
                taken.entry((file, scope, meaning.index())).or_insert(at);
            }
        }
        let each = &facts.uses[at];
        if each.place == Place::Bare && each.usage.meaning(facts.rules()).overlaps(decl.meaning) {
            let incumbent = holder(facts, each.lexical);
            let mut nearer = facts.scopes_from(each.scope).take_while(|(scope, _)| Some(*scope) != incumbent);
            if nearer.any(|(scope, _)| renamed.contains(&(file, scope))) {
                return doubt(file, at);
            }
        }
    }
    if taken.is_empty() {
        return None;
    }
    for site in sites {
        let facts = generation.facts(site.file)?;
        let each = &facts.uses[site.at];
        if each.place != Place::Bare {
            continue;
        }
        let incumbent = holder(facts, each.lexical);
        let meaning = each.usage.meaning(facts.rules());
        let nearer = facts.scopes_from(each.scope).take_while(|(scope, _)| Some(*scope) != incumbent);
        for (scope, _) in nearer {
            if let Some(&at) = meaning.each().find_map(|meaning| taken.get(&(site.file, scope, meaning.index()))) {
                return doubt(site.file, at);
            }
        }
    }
    None
}
