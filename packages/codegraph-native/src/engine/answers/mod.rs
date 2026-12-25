//! Answers, read from the results of a generation. Nothing here looks up a name: whatever a rule decides, it decided
//! in `resolve`, so go-to-definition, references and the graph cannot disagree.

mod definition;
mod graph;
mod parts;
mod references;
mod renames;

use super::facts::{Decl, DeclId, DeclKind, Place, UseId};
use super::generation::Generation;
use super::resolve::{FileResults, Resolution};
use super::tables::{FileId, Symbol};
pub(crate) use definition::{definition, Answer};
pub(crate) use graph::{graph, EdgeLabel, Extent, Graph, Origin};
pub(crate) use references::{references, Doubt, Purpose, References};

/// A declaration of one generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Declared {
    pub file: FileId,
    pub decl: DeclId,
}

impl Declared {
    /// The declarations that the result of a use in `file` stands for.
    fn all<'g>(
        generation: &'g Generation,
        file: FileId,
        results: &'g FileResults,
        id: UseId,
    ) -> impl Iterator<Item = Self> + use<'g> {
        let (one, several) = match results.uses[id.index()] {
            Resolution::Local(decl) => (Some(Self { file, decl }), &[][..]),
            Resolution::Target(symbol) => (Self::of_symbol(generation, symbol), &[][..]),
            Resolution::Several(set) => (None, &results.sets[set as usize][..]),
            _ => (None, &[][..]),
        };
        one.into_iter().chain(several.iter().filter_map(|symbol| Self::of_symbol(generation, *symbol)))
    }

    pub(crate) fn of_symbol(generation: &Generation, symbol: Symbol) -> Option<Self> {
        let decl = generation.facts(symbol.file)?.decl_with_stable(symbol.stable)?;
        Some(Self { file: symbol.file, decl })
    }

    pub(crate) fn get(self, generation: &Generation) -> Option<&Decl> {
        generation.facts(self.file).map(|facts| &facts.decls[self.decl])
    }
}

/// How an identifier reaches its declaration, for the provenance of an answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum How {
    Exact,
    Import,
    StarImport,
    Member,
}

impl How {
    fn of(generation: &Generation, file: FileId, id: UseId, target: Declared) -> Self {
        let Some(facts) = generation.facts(file) else { return Self::Exact };
        match facts.uses[id].place {
            Place::Member(_) | Place::Key(_) => Self::Member,
            Place::Import(_) | Place::ReExport(_) => Self::Import,
            Place::Bare if target.file != file => {
                // A bare name from another file came through an import, unless both files are one unit.
                let imported = matches!(facts.uses[id].lexical, super::facts::Lexical::Import(_));
                let same_unit = generation.unit(file) == generation.unit(target.file);
                match (imported, same_unit) {
                    (true, _) => Self::Import,
                    (false, true) => Self::Exact,
                    (false, false) => Self::StarImport,
                }
            }
            _ => Self::Exact,
        }
    }
}

fn is_type(kind: DeclKind) -> bool {
    matches!(kind, DeclKind::Class | DeclKind::Interface | DeclKind::Type | DeclKind::Enum)
}
