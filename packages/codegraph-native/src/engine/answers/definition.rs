use super::{qualifier, Declared, How, ModuleName, Through};
use crate::engine::facts::{DeclId, ExportTarget, FileFacts, ImportKind, Lexical, Place, UseId};
use crate::engine::generation::{Generation, Outcome};
use crate::engine::resolve::{ImportTarget, Module, Reason, Resolution, Target};
use crate::engine::rules::Sharing;
use crate::engine::tables::FileId;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Answer<'g> {
    Found(Declared, How, Option<Taken<'g>>),
    /// The name of a whole module.
    Module(ModuleName, Option<Taken<'g>>),
    /// The name stands for all that a file without code holds, such as JSON.
    Data(FileId),
    External,
    /// There is no identifier, or one that never names anything.
    Nothing,
    Open(Reason),
    /// The file itself could not be read, which says nothing about the name.
    Unavailable(Outcome),
}

/// Where a file takes a name from: the module that its import or export clause leads to, and the name there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Taken<'g> {
    pub from: FileId,
    pub name: &'g str,
}

fn taken<'g>(generation: &'g Generation, file: FileId, facts: &'g FileFacts, id: UseId) -> Option<Taken<'g>> {
    let (leads, results) = (generation.imports(file)?, generation.results(file)?);
    let own = facts.text(facts.uses[id].name);
    if let Some(module) = qualifier(facts, results, id) {
        return match results.modules(module).next()? {
            Module::File(from) | Module::Package(_, from) => Some(Taken { from, name: own }),
            Module::Globals | Module::Directory(_) => None,
        };
    }
    let (target, name) = match facts.uses[id].place {
        Place::ReExport(export) => match &facts.exports[export].target {
            ExportTarget::From { imported, .. } => (leads.exports[export.index()]?, facts.text(*imported)),
            _ => return None,
        },
        _ => {
            let Through { import, .. } = Through::of(facts, results, id)?;
            let name = match facts.imports[import].kind {
                ImportKind::Named(name) => facts.text(name),
                ImportKind::Default | ImportKind::Whole => "default",
                _ => own,
            };
            (leads.targets[import.index()], name)
        }
    };
    if let ImportTarget::File(from) = target {
        Some(Taken { from, name })
    } else {
        None
    }
}

/// What the identifier at a 1-based line and column refers to. A token with two roles answers for the one a reader
/// means, which is the first that has an answer: an embedded Go field leads to its type.
pub(crate) fn definition(generation: &Generation, file: FileId, line: u32, column: u32) -> Answer<'_> {
    let outcome = generation.file(file).outcome;
    let (Outcome::Read, Some((facts, results))) = (outcome, generation.facts(file).zip(generation.results(file)))
    else {
        return Answer::Unavailable(outcome);
    };
    let Some(offset) = facts.lines.offset(line, column) else { return Answer::Nothing };
    let is_found =
        |id: &UseId| matches!(results.uses[id.index()], Resolution::Several(_)) || results.open(*id).is_none();
    let answered = facts.uses_at(offset).find(is_found);
    // Nobody can open the type from outside that a literal is for, but its member here.
    let is_key = |id: UseId| matches!(facts.uses[id].place, Place::Key(_));
    let is_outside = answered.is_some_and(|id| is_key(id) && results.uses[id.index()] == Resolution::External);
    let own = facts.uses_at(offset).find(|id| is_outside && matches!(facts.uses[*id].place, Place::Declaration(_)));
    let Some(id) = own.or(answered).or_else(|| facts.uses_at(offset).next()) else { return Answer::Nothing };
    let shown = results.set(id).and_then(|set| set.targets.first());
    let module = ModuleName::all(file, facts, results, id).first().copied();
    if let Some(module) = module.filter(|_| !matches!(shown, Some(Target::Declaration(_)))) {
        let is_way = |way: &Taken| module.import.is_none() && way.from != module.file;
        return Answer::Module(module, taken(generation, file, facts, id).filter(is_way));
    }
    match results.uses[id.index()] {
        Resolution::External | Resolution::Module(_) => {
            data_behind(generation, file, facts, id).map_or(Answer::External, |data| Answer::Data(data.file))
        }
        Resolution::NotAReference => Answer::Nothing,
        Resolution::Ambiguous(_) | Resolution::Unresolved(_) | Resolution::OneOf(_) => {
            results.open(id).map_or(Answer::Nothing, Answer::Open)
        }
        Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_) => {
            let Some(target) = Declared::all(generation, file, results, id).next() else { return Answer::Nothing };
            let target = target.fitting(generation, facts.uses[id].usage);
            let via = taken(generation, file, facts, id).map(|mut taken| {
                // A package has no file of its own. Unlike a barrel, it takes its place from the declaration.
                if facts.rules().sharing == Sharing::Package {
                    taken.from = target.file;
                }
                taken
            });
            Answer::Found(target, How::of(generation, file, id, target), via)
        }
    }
}

/// The content of a file without code that an import binds to a name. All of it is one value, and nothing in it has a
/// number of its own.
pub(super) fn data_behind(generation: &Generation, file: FileId, facts: &FileFacts, id: UseId) -> Option<Declared> {
    let import = match (facts.uses[id].place, facts.uses[id].lexical) {
        (Place::Import(import) | Place::ImportAlias(import), _) | (Place::Bare, Lexical::Import(import)) => import,
        _ => return None,
    };
    let is_all = matches!(facts.imports[import].kind, ImportKind::Default | ImportKind::Namespace | ImportKind::Whole);
    let ImportTarget::File(file) = generation.imports(file)?.targets[import.index()] else { return None };
    (is_all && generation.facts(file).is_none()).then_some(Declared { file, decl: DeclId::new(0) })
}

/// The declaration whose name stands at a 1-based line and column, the first one if the token declares several.
pub(crate) fn declared_at(generation: &Generation, file: FileId, line: u32, column: u32) -> Option<DeclId> {
    let facts = generation.facts(file)?;
    let mut uses = facts.uses_at(facts.lines.offset(line, column)?).map(|id| facts.uses[id].place);
    uses.find_map(|place| if let Place::Declaration(decl) = place { Some(decl) } else { None })
}
