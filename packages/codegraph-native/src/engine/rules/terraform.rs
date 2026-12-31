//! What Terraform answers.

use super::{Relation, Rules, Sharing};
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
    relation: |_, _, _| Relation::Together,
    telling_decls: 2,
    import_target: |resolver, _, from| resolver.terraform_import_target(from),
    loaded: |resolver, at, import| resolver.terraform_loaded(at, import),
    has: |resolver, ask, of| resolver.terraform_has(ask, of),
    beyond: &[|resolver, ask| resolver.terraform_own(ask)],
    depends: Some(super::is_no_namespace),
    ..Rules::OPEN
};
