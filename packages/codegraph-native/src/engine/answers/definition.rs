use super::{Declared, How};
use crate::engine::generation::Generation;
use crate::engine::resolve::{Reason, Resolution};
use crate::engine::tables::FileId;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    Found(Declared, How),
    /// The place names a whole file or package.
    Module,
    External,
    /// There is no identifier, or one that never names anything.
    Nothing,
    Open(Reason),
}

/// What the identifier at a 1-based line and column refers to. A token with two roles answers for the one a reader
/// means, which is the first: an embedded Go field leads to its type.
pub(crate) fn definition(generation: &Generation, file: FileId, line: u32, column: u32) -> Answer {
    let Some(facts) = generation.facts(file) else { return Answer::Nothing };
    let at = facts.lines.offset(line, column).and_then(|offset| facts.uses_at(offset).next());
    let Some((id, results)) = at.zip(generation.results(file)) else { return Answer::Nothing };
    let resolution = results.uses[id.index()];
    match resolution {
        Resolution::Module(_) => Answer::Module,
        Resolution::External => Answer::External,
        Resolution::NotAReference => Answer::Nothing,
        Resolution::Ambiguous(reason) | Resolution::Unresolved(reason) => Answer::Open(reason),
        Resolution::Local(_) | Resolution::Target(_) => Declared::of(generation, file, resolution)
            .map_or(Answer::Nothing, |target| Answer::Found(target, How::of(generation, file, id, target))),
    }
}
