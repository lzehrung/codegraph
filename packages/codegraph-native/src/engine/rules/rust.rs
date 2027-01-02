//! Rust has separate namespaces for types, expressions and macros.

use super::{At, MemberEdges, Reach, Relation, Rules, Sharing, Undeclared};
use crate::engine::answers::{Doubt, DoubtKind};
use crate::engine::facts::flags::rust as marks;
use crate::engine::facts::{rust, DeclKind, Flags, Kind, Meaning, Place, Roles};
use crate::engine::name::Name;
use crate::engine::resolve::{rust as paths, Said, Ty};
use unicode_normalization::UnicodeNormalization;

mod edits;

pub(super) static RULES: Rules = Rules {
    lower: rust::lower,
    presentation: Some(|decl| super::DeclPresentation { ending: "",
        kind: if marks::list_class(decl.flags) {
            DeclKind::Class
        } else if marks::list_variable(decl.flags) {
            DeclKind::Variable
        } else {
            decl.kind
        },
        expression_local: false,
        own: 0,
    }),
    declaration: |flags, role| match role {
        super::DeclRole::RootExport => marks::root_export(flags),
        super::DeclRole::Rebinds => marks::rebinds(flags),
        _ => false,
    },
    skim: |_, _| {},
    kinds: &[
        (Kind::NO_NAME, rust::NOT_NAMES),
        (Kind::STRING, &["lifetime", "label", "string_content"]),
        (Kind::HOLES, &["line_comment", "block_comment", "raw_string_literal"]),
        (Kind::ROLES, &["field_pattern", "shorthand_field_initializer"]),
        (Kind::OF_PARENT, &["identifier", "type_identifier", "field_identifier"]),
    ],
    mended: None,
    symbols: None,
    quoted: |node, _| Some(node.byte_range()),
    documented: None,
    known_as: None,
    normal: Some(|name| {
        let raw = name.strip_prefix("r#");
        // A format count ends in `$`, which the shared word reader accepts
        // inside a name. Even an unread macro must leave a doubt for `width`.
        if name.is_ascii() && raw.is_none() && !name.ends_with('$') {
            return name;
        }
        raw.unwrap_or(&name).trim_end_matches('$').nfc().collect::<String>().into()
    }),
    type_names: Some(Meaning::VALUE),
    applies_types: true,
    takes_text: false,
    takes_found: false,
    lists_likely: false,
    runs_variables: true,
    sharing: Sharing::File,
    build_marker: Some("Cargo.toml"),
    conditions: |_, _| Vec::new(),
    relation: |_, a, b| if a == b { Relation::Together } else { Relation::Separate },
    variant: super::same_position,
    settles: |_, _, _, _| None,
    reaches: |_, _, _| None,
    constructor: None,
    telling_decls: usize::MAX,
    import_target: |r, id, from| r.rust_target(id, from),
    // The walk through the clauses of a crate follows them itself.
    loaded: |_, _, _| Ty::Unknown,
    imported: |r, at, id, usage| r.rust_import(at, id, usage),
    ordered: Some(|r, at, each, found| r.rust_ordered(at, each, found)),
    in_build: Some(|r, at, all| r.rust_in_build(at, all)),
    is_decided: Some(|r, at, shown, is_only| r.rust_is_decided(at, shown, is_only)),
    brought: |r, id, name, usage| r.rust_glob(id, name, usage),
    module_name: |path, _| paths::module_name(path),
    holds: Some(|r, id| r.rust_holds(id)),
    globs: Some(paths::globs::globs),
    passes: |r| r.rust_passes(),
    exported: Some(|r, id| r.rust_export(id)),
    has: |r, ask, of| r.rust_behind(of, ask).into(),
    beyond: &[|r, ask| Said::Here(match ask.id {
        Some(id) => r.rust_free(id, ask.name, ask.usage),
        None => r.rust_outer(ask.file, ask.name, ask.usage),
    })],
    undeclared: Undeclared::UNKNOWN,
    picks: Some(|r, id, found| r.rust_picked(id, found)),
    key: |r, _, name, ty| r.rust_key(name, ty),
    outside: |r, at, id, receiver, args| r.rust_outside(at, id, receiver, args),
    built_in_call: |r, at, callee, args| r.rust_call(at, callee, args),
    element: Some(|r, at, of, part| r.rust_part(at, of, part)),
    member_edges: MemberEdges::InlineUnits,
    embeds: crate::engine::answers::EdgeLabel::Implements,
    exported_as: None,
    renames_imports: true,
    reach: &[
        (At::Key, &[Reach::Member]),
        (At::Label, &[]),
    ],
    parts: None,
    announcements: None,
    related: Some(edits::related),
    unlisted: None,
    unproven: edits::unproven,
    new_name_obstacle: |g, target, _, sites, text| {
        for site in sites {
            let facts = g.facts(site.file)?;
            let each = &facts.uses[site.at];
            if !matches!(each.place, Place::Member(_)) { continue; }
            for at in facts.uses_at(each.span.start) {
                if let Place::Declaration(id) = facts.uses[at].place {
                    if marks::prefixed(facts.decls[id].flags) {
                        return Some(Doubt { kind: DoubtKind::SharedToken, file: site.file, at: Some(site.at) });
                    }
                }
            }
        }
        // A fresh identifier may still be a pattern constant from the prelude.
        let special = matches!(text, "_" | "None" | "Some" | "Ok" | "Err") || text.starts_with("r#");
        let decl = target.get(g)?;
        let pattern = decl.kind == DeclKind::Variable && !decl.flags.has(Flags::MEMBER);
        // A tuple or unit constructor lives in the value namespace too.
        // Giving it the name of an existing pattern can invalidate the binding.
        let constructor = decl.kind == DeclKind::Class && decl.meaning.overlaps(Meaning::VALUE);
        let constant = || {
            let facts = g.facts(target.file).unwrap();
            let name = Name::new(&facts.rules().spelled(text.into()));
            if facts.names.iter().any(|(_, word)| word == name) {
                return true;
            }
            let capital = text.starts_with(char::is_uppercase);
            paths::pattern_taken(target.file, decl.scope, name, capital, g.reader(), |file| g.facts(file))
        };
        let taken = (pattern || constructor) && constant();
        (special || taken).then_some(Doubt { kind: DoubtKind::Taken, file: target.file, at: None })
    },
    parted: None,
    depends: super::is_no_namespace,
    depends_silently: false,
    overloads: None,
    files_behind: |_, _, _| Vec::new(),
    held: None,
    taken_whole: None,
    global_objects: None,
    given_names: |_| &[],
    roles: |node, around, source| Some(match node.kind() {
        // Even if we cannot parse a macro or its enclosing block, a format
        // capture in a token tree still prevents an exhaustive list.
        "string_content" => {
            let macro_text = around.nth(1).is_some_and(|parent| parent.kind() == "token_tree");
            // `{name}` and `{:width$}` read a variable. No other word of a text does.
            let reads = |hole: &str| hole.contains('$') || hole.starts_with(|c: char| c == '_' || c.is_alphabetic());
            let mut holes = source[node.byte_range()].split('{').skip(1).filter_map(|rest| rest.split('}').next());
            return (macro_text && holes.any(reads)).then_some(Roles::WORDS);
        }
        "shorthand_field_identifier" => Roles::KEY | Roles::VALUE,
        "identifier" if around.next().is_some_and(|p| p.kind() == "shorthand_field_initializer") => {
            Roles::KEY | Roles::VALUE
        }
        _ => Roles::ANY,
    }),
};
