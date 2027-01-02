//! What Python answers.

use std::sync::LazyLock;

use unicode_normalization::UnicodeNormalization;

use super::{At, MemberEdges, Reach, Relation, Rules, Sharing, Undeclared};
use crate::engine::answers;
use crate::engine::facts::flags::python as marks;
use crate::engine::facts::{python, Kind};
use crate::engine::name::HashedSet;
use crate::engine::resolve::{python_modules, python_names, Reason, Resolution, Said, Ty};
use crate::engine::tables::Passes;

pub(super) static RULES: Rules = Rules {
    lower: python::lower,
    declaration: |_, _| false,
    presentation: Some(|decl| super::DeclPresentation {
        kind: decl.kind,
        ending: "",
        expression_local: marks::expression_local(decl.flags),
        own: u16::from(marks::class_method(decl.flags)),
    }),
    skim: python::skim,
    kinds: &[
        (Kind::NO_NAME, &python::NOT_NAMES),
        (Kind::STRING, &["string"]),
        (Kind::TEXT, &["string_content"]),
        (Kind::HOLES, &["format_specifier"]),
        (Kind::OF_PARENT, &["identifier"]),
        (Kind::EXPORT, &["decorated_definition"]),
        (Kind::ROLES, &["attribute"]),
        (Kind::STATEMENT, &["expression_statement"]),
    ],
    mended: None,
    symbols: None,
    quoted: |node, _| python::quoted(node),
    documented: None,
    // `\u{fb01}le` is `file`, and `account._Account__limit` is what the class calls `__limit`.
    known_as: None,
    normal: Some(|name| match python::behind_class(&name) {
        Some(at) => name[at..].to_string().into(),
        None if name.is_ascii() => name,
        None => name.nfkc().collect::<String>().into(),
    }),
    type_names: None,
    applies_types: true,
    takes_text: false,
    takes_found: false,
    lists_likely: false,
    runs_variables: true,
    sharing: Sharing::File,
    build_marker: None,
    conditions: |_, _| Vec::new(),
    relation: |_, one, other| if one == other { Relation::Together } else { Relation::Separate },
    variant: super::same_position,
    settles: |resolver, class, name, items| resolver.python_settles(class, name, items),
    reaches: |resolver, one, other| resolver.python_reaches(one, other),
    constructor: Some("__init__"),
    // Each definition of a name is one of its own.
    telling_decls: usize::MAX,
    import_target: |resolver, import, _| resolver.python_target(import),
    loaded: |_, _, _| Ty::Unknown,
    imported: |resolver, at, import, _| resolver.python_import(at, import),
    ordered: None,
    in_build: None,
    is_decided: None,
    brought: |resolver, import, name, _| resolver.python_brought(import, name),
    module_name: |path, _| python_modules::module_name(path),
    holds: Some(|resolver, import| resolver.python_holds(import)),
    globs: None,
    // A lookup goes from import to import itself, because their order decides.
    passes: |_| Passes::NOTHING,
    exported: None,
    has: |resolver, ask, of| resolver.python_member(of, ask.name).into(),
    beyond: &[|resolver, ask| {
        Said::Here(match ask.id {
            Some(id) => resolver.python_free(id, ask.name),
            None => resolver.python_outer(ask.file, ask.name),
        })
    }],
    undeclared: Undeclared::UNKNOWN,
    // The key in a dictionary is a value.
    picks: None,
    element: None,
    key: |_, _, _, _| Resolution::Unresolved(Reason::Unsupported),
    outside: |resolver, at, id, receiver, args| resolver.python_outside(at, id, receiver, args),
    built_in_call: |resolver, at, callee, args| resolver.python_built_in_call(at, callee, args),
    member_edges: MemberEdges::Accesses,
    embeds: answers::EdgeLabel::Implements,
    exported_as: None,
    renames_imports: true,
    reach: &[
        // Where nobody knows what `import *` brings along.
        (At::Bare, &[Reach::Shown]),
        (At::Clause, &[Reach::Shown]),
        (At::Dot, &[Reach::Member]),
        (At::Key, &[]),
        (At::Label, &[Reach::Parameter, Reach::Member]),
    ],
    parts: None,
    announcements: None,
    related: Some(answers::python::related),
    unlisted: None,
    unproven: answers::python::unproven,
    new_name_obstacle: answers::python::new_name_obstacle,
    parted: Some(answers::python::alike),
    depends: super::is_no_namespace,
    depends_silently: false,
    overloads: None,
    files_behind: |_, _, _| Vec::new(),
    held: Some(answers::python::held),
    // Code can use a module as a value, and no object holds the names of all files.
    taken_whole: None,
    global_objects: Some(&NO_OBJECTS),
    given_names: python_names::given,
    roles: python::roles,
};

static NO_OBJECTS: LazyLock<HashedSet<crate::engine::name::Name>> = LazyLock::new(HashedSet::default);
