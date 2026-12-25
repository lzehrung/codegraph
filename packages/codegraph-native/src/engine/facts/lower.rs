//! The one way from a source text to its facts.

use super::builder::Builder;
use super::tokens::name_kinds;
use super::{ecma, go, Family, FileFacts, Language};
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// Why a file has no facts. The file stays in the project and every answer that needs it reports the gap.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LowerError {
    Parse,
    /// Nested deeper than any hand-written source; reading on could exhaust the thread's stack.
    TooDeep,
    /// The lowering itself broke.
    Failed,
}

pub(crate) fn lower(language: Language, source: &str) -> Result<FileFacts, LowerError> {
    let grammar = language_for_id(language.id()).ok_or(LowerError::Parse)?;
    let tree = parse_source(source, language.id(), &grammar).map_err(|_| LowerError::Parse)?;
    let mut builder = Builder::new(language, name_kinds(language, &grammar), source);
    match language.family() {
        Family::Go => go::lower(tree.root_node(), &mut builder),
        Family::Ecma => ecma::lower(tree.root_node(), &mut builder),
    }
    builder.account(tree.root_node());
    builder.finish()
}
