//! The one way from a source text to its facts.

use super::builder::Builder;
use super::tokens::{known_kinds, Tokens};
use super::{ecma, go, Family, FileFacts, Language};
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// The size the TypeScript side accepts too (`DEFAULT_NATIVE_SOURCE_MAX_BYTES`). It bounds every count and offset of
/// the facts far below 32 bits.
const MAX_BYTES: usize = 8 * 1024 * 1024;

/// Why only the words of a text are known.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LowerError {
    Parse,
    /// Nested deeper than any hand-written source; reading on could exhaust the thread's stack.
    TooDeep,
    TooLarge,
    /// The lowering itself broke.
    Failed,
}

/// The facts of a text, together with the reason if they are no more than its words.
pub(crate) fn lower(language: Language, source: &str) -> (FileFacts, Option<LowerError>) {
    match read(language, source) {
        Ok(facts) => (facts, None),
        Err(error) => (words_of(language, source), Some(error)),
    }
}

fn read(language: Language, source: &str) -> Result<FileFacts, LowerError> {
    if source.len() > MAX_BYTES {
        return Err(LowerError::TooLarge);
    }
    let grammar = language_for_id(language.id()).ok_or(LowerError::Parse)?;
    let tree = parse_source(source, language.id(), &grammar).map_err(|_| LowerError::Parse)?;
    let root = tree.root_node();
    let tokens = Tokens::of_tree(root, source, known_kinds(language, &grammar))?;
    let mut builder = Builder::new(language, source);
    builder.read_tree(tokens, |builder| match language.family() {
        Family::Go => go::lower(root, builder),
        Family::Ecma => ecma::lower(root, builder),
    });
    Ok(builder.finish())
}

/// What is known about a text that nobody could read: each of its words can be a name for anything. So a list stays
/// open for the names that occur in it, and for no others.
pub(crate) fn words_of(language: Language, source: &str) -> FileFacts {
    let mut builder = Builder::new(language, source);
    builder.facts.is_opaque = true;
    match language.family() {
        Family::Go => builder.facts.package = go::written_package(source).map(|name| builder.name(name)),
        Family::Ecma => builder.facts.is_module = ecma::is_written_as_module(source),
    }
    builder.read_tree(Tokens::of_text(source), |_| {});
    builder.finish()
}
