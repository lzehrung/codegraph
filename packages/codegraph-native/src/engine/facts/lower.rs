//! The one way from a source text to its facts.

use std::ops::Range;

use super::builder::Builder;
use super::language::grammar_for_id;
use super::tokens::{known_kinds, Tokens};
use super::{arms, FileFacts, Language, ScopeKind};
use crate::engine::text::Span;
use crate::parser_pool::parse_source;

/// The size the TypeScript side accepts too (`DEFAULT_NATIVE_SOURCE_MAX_BYTES`). It bounds every count and offset of
/// the facts far below 32 bits.
pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;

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

/// What a file holds as script between other things.
#[derive(Clone, Debug)]
pub(crate) struct Script {
    pub language: Language,
    /// The text of the file with blanks in place of everything else, so that each place is the one in the file.
    pub text: String,
    /// A part of it with a scope of its own, which sees the names around it and shows nothing that it declares.
    pub part: Option<Span>,
    /// The names that the rest of the file uses, in their order.
    pub beside: Vec<Beside>,
    /// See [`FileFacts::note`].
    pub note: Option<Box<str>>,
}

/// A name that the text around a script uses. Nobody reads that text, so the name may stand for something and proves
/// nothing. If it can be nothing of what is below, nobody knows what it is.
#[derive(Clone, Debug)]
pub(crate) struct Beside {
    pub name: String,
    pub span: Span,
    /// Whether it can be what the script binds to it.
    pub is_bare: bool,
    /// Whether it can be the member of some object, as behind a dot.
    pub is_member: bool,
    /// Whether it can be a property of the object that the file stands for, or the key of a literal. No module has those.
    pub is_key: bool,
    /// The same for a name that is nothing of the kind unless the script writes it: `<label>` with `components: { label }`.
    pub is_own_key: bool,
    /// Whether it sets a property of another such file, which that one may export.
    pub is_set: bool,
    /// Whether it stands behind a `$`, and so is nothing if the script has no such name or makes it of the same `$name`.
    pub is_stored: bool,
    /// The start of the `#if` of which another build reads this arm. There it can be anything. It declares nothing in this
    /// one.
    pub left_out_of: Option<u32>,
}

impl Beside {
    /// A name that nobody knows more about.
    pub(super) fn new(name: &str, span: Span) -> Self {
        let (is_bare, is_member, is_key, is_own_key, is_set, is_stored, left_out_of) = Default::default();
        Self { name: name.into(), span, is_bare, is_member, is_key, is_own_key, is_set, is_stored, left_out_of }
    }
}

/// The facts of a text, together with the reason if they are no more than its words. If the text holds script between other
/// things, nothing else of it has the language.
pub(crate) fn lower(language: Language, path: &str, source: &str, script: Option<&Script>) -> (FileFacts, Option<LowerError>) {
    let language = language.of_text(source);
    if let Some(lower) = language.secretive() {
        let mut builder = Builder::new(language, source);
        builder.path = path;
        lower(source, &mut builder);
        return (builder.finish(), None);
    }
    let read = match script {
        Some(script) => read(script.language, path, &script.text, Some(script)),
        None => read(language, path, source, None),
    };
    match read {
        Ok(facts) => (facts, None),
        Err(error) => (words_of(language, source, script), Some(error)),
    }
}

/// A text that the parser reads in place of one that it fails on, with everything at its old place.
pub(crate) struct Mended {
    pub text: String,
    /// The names that are not in it any more.
    pub names: Vec<Range<usize>>,
}

fn read(language: Language, path: &str, source: &str, script: Option<&Script>) -> Result<FileFacts, LowerError> {
    #[cfg(test)]
    if let Some(facts) = super::testing::read_by_rules(source) {
        return Ok(facts);
    }
    if source.len() > MAX_BYTES {
        return Err(LowerError::TooLarge);
    }
    let grammar = grammar_for_id(language.grammar()).ok_or(LowerError::Parse)?;
    let raw = |source: &str| parse_source(source, language.grammar(), &grammar).map_err(|_| LowerError::Parse);
    let parse = |source: &str| {
        let tree = raw(source)?;
        match language.rules().mended.and_then(|mended| mended(source, tree.root_node())) {
            Some(Mended { text, names }) => Ok((raw(&text)?, names)),
            None => Ok((tree, Vec::new())),
        }
    };
    let (mut tree, mut hidden) = parse(source)?;
    let active = language.rules().symbols.and_then(|has| arms::active(source, tree.root_node(), &has));
    let (source, left_out) = active.as_ref().map_or((source, &[][..]), |(text, left_out)| (text, left_out));
    if active.is_some() {
        (tree, hidden) = parse(source)?;
    }
    let root = tree.root_node();
    let tokens = Tokens::of_tree(root, source, known_kinds(language, &grammar), language.rules())?;
    let mut builder = Builder::new(language, source);
    builder.path = path;
    if let Some(span) = script.and_then(|script| script.part) {
        builder.part = Some(builder.enter(ScopeKind::Block, span));
        builder.leave();
    }
    builder.read_tree(tokens, |builder| (language.rules().lower)(root, builder));
    let word = |at: &Range<usize>| Beside { is_bare: true, ..Beside::new(&source[at.clone()], builder.byte_span(at)) };
    let hidden: Vec<_> = hidden.iter().map(word).collect();
    builder.beside(&hidden);
    builder.beside(left_out);
    if let Some(script) = script {
        builder.surround(script);
    }
    Ok(builder.finish())
}

/// The text as a build has it in which every symbol is the other way round, so that it reads what the usual one leaves out.
pub(crate) fn in_other_build(language: Language, text: &str) -> Option<String> {
    let language = language.of_text(text);
    let has = language.rules().symbols?;
    let tree = parse_source(text, language.id(), &grammar_for_id(language.id())?).ok()?;
    arms::active(text, tree.root_node(), &|symbol| !has(symbol)).map(|(text, _)| text)
}

/// What is known about a text that nobody could read: each of its words can be a name for anything. So a list stays
/// open for the names that occur in it, and for no others.
pub(crate) fn words_of(language: Language, source: &str, script: Option<&Script>) -> FileFacts {
    let mut builder = Builder::new(script.map_or(language, |script| script.language), source);
    builder.facts.note = script.and_then(|script| script.note.clone());
    builder.facts.is_opaque = true;
    if language.secretive().is_none() {
        (language.rules().skim)(source, &mut builder);
        builder.read_tree(Tokens::of_text(source), |_| {});
    }
    builder.finish()
}
