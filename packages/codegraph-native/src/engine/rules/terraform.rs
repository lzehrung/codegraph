//! What Terraform answers.

use super::{At, Rules, Sharing};
use crate::engine::{answers, resolve};
use crate::engine::facts::{terraform, Kind};

pub(super) static RULES: Rules = Rules {
    lower: terraform::lower,
    presentation: Some(terraform::shown),
    kinds: &[(Kind::NO_NAME, terraform::NOT_NAMES), (Kind::STRING, &["string_lit"])],
    quoted: terraform::quoted,
    roles: terraform::roles,
    known_as: Some(terraform::known_as),
    // All files of a folder belong to one module, and none says so.
    sharing: Sharing::Package,
    relation: resolve::terraform::relation,
    telling_decls: 2,
    import_target: |resolver, _, from| resolver.terraform_import_target(from),
    loaded: |resolver, at, import| resolver.terraform_loaded(at, import),
    has: |resolver, ask, of| resolver.terraform_has(ask, of),
    beyond: &[|resolver, ask| resolver.terraform_own(ask)],
    unproven: |_, _, decl| answers::terraform::unproven(decl),
    new_name_obstacle: |generation, target, _, sites, name| {
        answers::terraform::new_name_obstacle(generation, target, sites, name)
    },
    taken_whole: Some(answers::terraform::taken_whole),
    key: |resolver, _, name, _| resolver.terraform_key(name),
    // A name that its module does not have means nothing in another one. A key can stand for any module.
    reach: &[(At::Bare, &[])],
    ..Rules::OPEN
};
