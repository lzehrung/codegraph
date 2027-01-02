//! Every name of PHP is known by its full name, so one table of the program answers for all of them.
use super::{At, MemberEdges, Reach, Rules, Sharing};
use crate::engine::answers;
use crate::engine::facts::{flags::php as marks, php, DeclKind, Kind};

pub(super) static RULES: Rules = Rules {
    lower: php::lower,
    skim: php::skim,
    presentation: Some(|decl| super::DeclPresentation {
        kind: if marks::is_enum(decl.flags) { DeclKind::Enum } else { decl.kind },
        expression_local: false,
        own: 0,
        ending: "",
    }),
    kinds: &[
        (Kind::NO_NAME, php::NOT_NAMES),
        (Kind::STRING, &[
            "variable_name", "dynamic_variable_name", "relative_scope", "string", "encapsed_string", "heredoc_body", "nowdoc_body",
            "shell_command_expression",
        ]),
        (Kind::OF_PARENT, &["name", "variable_name"]),
        (Kind::DECLARATOR, &["property_element", "const_element"]),
        (Kind::LINKS, &["comment"]),
    ],
    quoted: php::token,
    roles: php::roles,
    documented: Some(php::names::in_comment),
    known_as: Some(php::known_as),
    normal: Some(php::names::normal),
    sharing: Sharing::Program,
    lists_likely: true,
    import_target: |resolver, id, from| resolver.php_target(id, from),
    files_behind: |path, _, _| vec![path.to_string()],
    imported: |resolver, at, import, _| resolver.php_imported(at, import),
    beyond: &[|resolver, ask| resolver.php_named(ask)],
    has: |resolver, ask, of| resolver.php_has(ask, of),
    constructor: Some("__construct()"),
    member_edges: MemberEdges::Calls,
    embeds: answers::EdgeLabel::Trait,
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global]),
        (At::Clause, &[Reach::Shown, Reach::Hidden, Reach::Global]),
        (At::Dot, &[Reach::Member]),
        (At::Key, &[]),
        (At::Label, &[Reach::Parameter]),
    ],
    unlisted: Some(answers::php::unlisted),
    related: Some(answers::php::related),
    unproven: answers::php::unproven,
    new_name_obstacle: |generation, target, _, sites, name| answers::php::new_name(generation, target, sites, name),
    ..Rules::OPEN
};
