//! All stylesheet selectors are open to uses outside the project.

use super::{At, Reach, Rules};
use crate::engine::answers::scss as answers;
use crate::engine::facts::{scss, Kind};

pub(super) static RULES: Rules = Rules {
    lower: scss::lower,
    takes_text: true,
    declaration: |flags, role| matches!(role, super::DeclRole::Rebinds)
        && (crate::engine::facts::flags::scss::flow(flags) || !flags.has(crate::engine::facts::Flags::LOCAL)),
    module_name: |path, _| Some(super::ModuleName::Qualified(
        crate::engine::resolve::scss::published(path), crate::engine::facts::ROOT_PATH,
    )),
    // The public outline has always listed stylesheet selectors as variables.
    presentation: Some(|decl| super::DeclPresentation {
        kind: if decl.kind == crate::engine::facts::DeclKind::Class { crate::engine::facts::DeclKind::Variable } else { decl.kind },
        ending: "",
        expression_local: false,
        own: 0,
    }),
    globs: Some(answers::globs),
    files_behind: |path, _, _| vec![path.to_string()],
    passes: |resolver| resolver.ecma_passes(),
    key: |resolver, _, name, _| resolver.sass_extension(name),
    // An unclaimed legacy URL might bring any variable into scope. It is a name even
    // if no rule reached the directive. Interpolations still have their own names.
    roles: |node, around, source| {
        if node.kind() == "string_content" {
            let string = around.next()?;
            let statement = around.next()?;
            let direct = string.kind() == "string" && string.named_child_count() == 1 && statement.kind() == "query_statement";
            if !direct || &source[statement.child(0)?.byte_range()] != "@import" { return None; }
        }
        (!scss::pattern(node)).then_some(crate::engine::facts::Roles::ANY)
    },
    known_as: Some(answers::known_as),
    unlisted: Some(answers::unlisted),
    unproven: |_, _, decl| answers::unproven(decl),
    new_name_obstacle: |g, target, _, sites, name| answers::new_name(g, target, sites, name),
    import_target: |resolver, id, from| resolver.stylesheet(id, from),
    loaded: |resolver, at, id| resolver.sass_module(at, id),
    has: |resolver, ask, ty| resolver.sass_member(ask, ty),
    beyond: &[|resolver, ask| resolver.sass_bare(ask)],
    picks: Some(|resolver, id, found| resolver.sass_slot(id, found)),
    quoted: scss::selector_name,
    kinds: &[
        (Kind::NO_NAME, scss::VALUES),
        (Kind::OF_PARENT, &["function_name", "variable_name"]),
        // Literal pieces around interpolation or dots are not separate names.
        (Kind::HOLES, &["class_selector", "id_selector", "placeholder_selector", "parent_selector", "dotted_value", "color_value"]),
        (Kind::STRING, &["class_selector", "id_selector", "placeholder_selector", "parent_selector", "string_content"]),
    ],
    reach: &[
        (At::Bare, &[Reach::Shown, Reach::Hidden]),
        (At::Label, &[Reach::Parameter]),
        (At::Dot, &[Reach::Shown]),
        (At::Key, &[Reach::Shown, Reach::Hidden]),
        (At::Clause, &[Reach::Shown]),
    ],
    ..Rules::OPEN
};
