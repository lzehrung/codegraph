//! What Terraform answers.

use super::{At, Rules, Sharing, Undeclared};
use crate::engine::{answers, resolve};
use crate::engine::facts::{terraform, Kind};
use crate::engine::resolve::{Resolution, Resolver};

pub(super) static RULES: Rules = Rules {
    lower: terraform::lower,
    presentation: Some(terraform::shown),
    kinds: &[
        (Kind::NO_NAME, terraform::NOT_NAMES),
        (Kind::STRING, &["string_lit"]),
        (Kind::OF_PARENT, &["identifier", "string_lit"]),
    ],
    quoted: terraform::quoted,
    roles: terraform::roles,
    known_as: Some(terraform::known_as),
    // All files of a folder belong to one module, and none says so.
    sharing: Sharing::Package,
    relation: resolve::terraform::relation,
    telling_decls: 2,
    import_target: |resolver, _, from| resolver.terraform_import_target(from),
    loaded: |resolver, at, import| resolver.terraform_loaded(at, import),
    built_in_call: |resolver, at, callee, _| Some(resolver.terraform_call(at, callee)),
    has: |resolver, ask, of| resolver.terraform_has(ask, of),
    beyond: &[|resolver, ask| resolver.terraform_own(ask)],
    unproven: |_, _, decl| answers::terraform::unproven(decl),
    new_name_obstacle: |generation, target, _, _, name| answers::terraform::new_name_obstacle(generation, target, name),
    taken_whole: Some(answers::terraform::taken_whole),
    key: |resolver, _, name, of| resolver.terraform_key(name, of),
    element: Some(|_, _, of, part| Resolver::terraform_part(of, part)),
    // Terraform refuses a name that its module does not have.
    undeclared: Undeclared { behind_dot: Resolution::External, ..Undeclared::UNKNOWN },
    // A name that its module does not have means nothing in another one. A key can stand for any module.
    reach: &[(At::Bare, &[])],
    ..Rules::OPEN
};
