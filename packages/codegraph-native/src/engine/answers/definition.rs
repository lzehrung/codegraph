use super::{Declared, How};
use crate::engine::facts::{FileFacts, ImportKind, Lexical, Place, UseId};
use crate::engine::generation::{Generation, Outcome};
use crate::engine::resolve::{ImportTarget, Reason, Resolution};
use crate::engine::tables::FileId;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    Found(Declared, How),
    /// The place names a whole file or package.
    Module,
    /// The name stands for all that a file without code holds, such as JSON.
    Data(FileId),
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
        Resolution::External => data_behind(generation, file, facts, id).map_or(Answer::External, Answer::Data),
        Resolution::NotAReference => Answer::Nothing,
        Resolution::Ambiguous(reason) | Resolution::Unresolved(reason) => Answer::Open(reason),
        Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_) => {
            Declared::all(generation, file, results, id)
                .next()
                .map_or(Answer::Nothing, |target| Answer::Found(target, How::of(generation, file, id, target)))
        }
    }
}

/// The file without code whose content an import binds to a name.
fn data_behind(generation: &Generation, file: FileId, facts: &FileFacts, id: UseId) -> Option<FileId> {
    let import = match (facts.uses[id].place, facts.uses[id].lexical) {
        (Place::Import(import) | Place::ImportAlias(import), _) | (Place::Bare, Lexical::Import(import)) => import,
        _ => return None,
    };
    let is_all = matches!(facts.imports[import].kind, ImportKind::Default | ImportKind::Namespace | ImportKind::Whole);
    match generation.imports(file)?.targets[import.index()] {
        ImportTarget::File(data) if is_all && generation.facts(data).is_none() => Some(data),
        _ => None,
    }
}
