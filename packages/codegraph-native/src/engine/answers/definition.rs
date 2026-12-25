use super::{Declared, How};
use crate::engine::facts::UseId;
use crate::engine::generation::{Generation, Outcome};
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
    /// The file itself could not be read, which says nothing about the name.
    Unavailable(Outcome),
}

/// What the identifier at a 1-based line and column refers to. A token with two roles answers for the one a reader
/// means, which is the first that has an answer: an embedded Go field leads to its type.
pub(crate) fn definition(generation: &Generation, file: FileId, line: u32, column: u32) -> Answer {
    let outcome = generation.file(file).outcome;
    let (Outcome::Read, Some((facts, results))) = (outcome, generation.facts(file).zip(generation.results(file)))
    else {
        return Answer::Unavailable(outcome);
    };
    let Some(offset) = facts.lines.offset(line, column) else { return Answer::Nothing };
    let is_open = |id: &UseId| matches!(results.uses[id.index()], Resolution::Unresolved(_) | Resolution::Ambiguous(_));
    let answered = facts.uses_at(offset).find(|id| !is_open(id));
    let Some(id) = answered.or_else(|| facts.uses_at(offset).next()) else { return Answer::Nothing };
    match results.uses[id.index()] {
        Resolution::Module(_) => Answer::Module,
        Resolution::External => Answer::External,
        Resolution::NotAReference => Answer::Nothing,
        Resolution::Ambiguous(reason) | Resolution::Unresolved(reason) => Answer::Open(reason),
        Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_) => {
            Declared::all(generation, file, results, id)
                .next()
                .map_or(Answer::Nothing, |target| Answer::Found(target, How::of(generation, file, id, target)))
        }
    }
}
