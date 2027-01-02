use super::{qualifier, Declared, How, ModuleName, Through};
use crate::engine::facts::{DeclId, ExportTarget, FileFacts, Flags, ImportKind, Lexical, Manner, Opening, Place, UseId};
use crate::engine::generation::{Generation, Outcome};
use crate::engine::resolve::{self, FileResults, ImportTarget, Module, Reason, Resolution, Target};
use crate::engine::rules::{DeclRole, Sharing};
use crate::engine::tables::FileId;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Answer<'g> {
    Found(Declared, How, Option<Taken<'g>>),
    /// The name of a whole module.
    Module(ModuleName, How, Option<Taken<'g>>),
    /// The name stands for all that a file without code holds, such as JSON.
    Data(FileId),
    Directory,
    External,
    /// A local name given by the language with no declaration to open.
    Implicit,
    /// There is no identifier, or one that never names anything.
    Nothing,
    /// The declaration that it most likely means, which nobody can prove.
    Likely(Declared, How),
    /// A module that a search root outside the source text could select.
    LikelyModule(FileId),
    Open(Reason),
    /// Only another build reads the place. See [`Generation::elsewhere`].
    LeftOut,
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

/// A name has no more words in it than this.
const MOST_AROUND: usize = 8;

/// The role that a reader means of the identifier at a 1-based line and column, which is the first one that has an answer:
/// an embedded Go field leads to its type, and `{ name }` to the variable.
fn role_at(facts: &FileFacts, results: &FileResults, line: u32, column: u32) -> Option<UseId> {
    let offset = facts.lines.offset(line, column)?;
    let is_found = |id: &UseId| matches!(results.of(*id), Resolution::Several(_)) || results.open(*id).is_none();
    // The member that a tuple gets from what stands in it says nothing about that: `(box.Size, 1)`.
    let is_copy = |flags: Flags| flags.has(Flags::UNLISTED) && flags.has(Flags::OPTIONAL);
    let repeats = |id: &UseId| match facts.uses[*id].place {
        Place::Declaration(decl) if is_copy(facts.decls[decl].flags.shared) => {
            facts.uses_at(offset).any(|other| results.open(other).is_some())
        }
        _ => false,
    };
    let answered = facts.uses_at(offset).find(|id| is_found(id) && !repeats(id));
    // Nobody can open the type from outside that a literal is for, but its member here.
    let is_key = |id: UseId| matches!(facts.uses[id].place, Place::Key(_));
    let is_outside = answered.is_some_and(|id| is_key(id) && results.of(id) == Resolution::External);
    let own = facts.uses_at(offset).find(|id| is_outside && matches!(facts.uses[*id].place, Place::Declaration(_)));
    // One of several open roles can still have a likely answer, and so can a name around a word: `[a:b]`.
    let uses = facts.uses.as_slice();
    let before = uses.partition_point(|each| each.span.start <= offset);
    let around = (before.saturating_sub(MOST_AROUND)..before).rev().filter(|at| uses[*at].span.end >= offset).map(UseId::new);
    let mut inside_out = facts.uses_at(offset).chain(around);
    let likely = || inside_out.find(|id| facts.rules().takes_found && results.candidates(*id).is_some());
    own.or(answered).or_else(likely).or_else(|| facts.uses_at(offset).next())
}

/// What the identifier at a 1-based line and column refers to.
pub(crate) fn definition(generation: &Generation, file: FileId, line: u32, column: u32) -> Answer<'_> {
    let outcome = generation.file(file).outcome;
    let (Outcome::Read, Some((facts, results))) = (outcome, generation.facts(file).zip(generation.results(file)))
    else {
        return Answer::Unavailable(outcome);
    };
    let Some(id) = role_at(facts, results, line, column) else { return Answer::Nothing };
    let shown = results.set(id).and_then(|set| set.targets.first());
    let module = ModuleName::all(file, facts, results, id).first().copied();
    if let Some(module) = module.filter(|_| !matches!(shown, Some(Target::Declaration(_)))) {
        let is_way = |way: &Taken| module.import.is_none() && way.from != module.file;
        let how = if facts.uses[id].manner == Manner::Tentative { How::Tentative } else { How::Exact };
        return Answer::Module(module, how, taken(generation, file, facts, id).filter(is_way));
    }
    // A local implementation can illustrate a member declared outside the project, but is not its declaration.
    if let (Place::Member(_), Lexical::Local(decl)) = (facts.uses[id].place, facts.uses[id].lexical) {
        if !results.of(id).is_found() { return Answer::Likely(Declared { file, decl }, How::Member); }
    }
    match results.of(id) {
        Resolution::Module(Module::Directory(path)) if generation.reader().space_path(path).is_some() => {
            Answer::Directory
        }
        Resolution::External | Resolution::Module(_) => {
            data_behind(generation, file, facts, id).map_or(Answer::External, |data| Answer::Data(data.file))
        }
        Resolution::NotAReference => {
            let implicit = |(_, opening)| matches!(opening, Opening::Implicit(name) if name == facts.uses[id].name);
            if facts.openings(id).any(implicit) { Answer::Implicit } else { Answer::Nothing }
        }
        _ if facts.uses[id].is_unplaced_use() => {
            if facts.rules().symbols.is_some() { Answer::LeftOut } else { Answer::Open(Reason::Unsupported) }
        }
        Resolution::Ambiguous(_) | Resolution::Unresolved(_) | Resolution::OneOf(_) => {
            let Some(reason) = results.open(id) else { return Answer::Nothing };
            // Lists and renames keep the doubt. A reader is better off with the declaration that it is about.
            let roles = facts.uses_at(facts.uses[id].span.start);
            let mut led = roles.filter(|role| !matches!(facts.uses[*role].place, Place::Declaration(_)));
            let found = led.find_map(|role| generation.likely(file, role));
            if let Some(Resolution::Module(Module::File(to))) = found { return Answer::LikelyModule(to); }
            let target = found.and_then(|found| Declared::one(generation, file, found));
            // A write can reach a slot that stands elsewhere. Its own name leads to it all the same, and only as a likely
            // answer if somebody else declares the slot too.
            if let (None, Place::Declaration(decl)) = (target, facts.uses[id].place) {
                let own = Declared { file, decl };
                let how = How::of(generation, file, id, own);
                let is_shared = results.candidates(id).is_some();
                if facts.can_rebind(decl) { return if is_shared { Answer::Likely(own, how) } else { Answer::Found(own, how, None) }; }
            }
            target.map_or(Answer::Open(reason), |target| Answer::Likely(target, How::of(generation, file, id, target)))
        }
        Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_) => {
            let Some(target) = Declared::all(generation, file, results, id).next() else { return Answer::Nothing };
            // `using Near = Kit.Box;`: only there the name is something itself.
            let is_declared = matches!(facts.uses[id].place, Place::Declaration(_));
            let target = if is_declared { target } else { target.unaliased(generation) };
            let target = target.fitting(generation, facts.uses[id].usage).nearest(file, facts, id);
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

/// Whether only a flag of the build can tell that [`definition`] is right about a place.
pub(crate) fn is_undecided(generation: &Generation, file: FileId, line: u32, column: u32) -> bool {
    let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { return false };
    let asked = role_at(facts, results, line, column);
    asked.is_some_and(|id| resolve::is_undecided(file, facts, generation.reader(), results, id))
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

/// The declaration whose name stands at a 1-based line and column, the first one if the token declares several. Nothing if
/// the token leads a reader to something else, as in `{ name }`. An embedded field is asked for by its only name.
pub(crate) fn declared_at(generation: &Generation, file: FileId, line: u32, column: u32) -> Option<DeclId> {
    use Resolution::{Local, Module, Several, Target};
    let (facts, results) = generation.facts(file).zip(generation.results(file))?;
    let meant = role_at(facts, results, line, column)?;
    if let (Place::Declaration(decl), Target(to)) = (facts.uses[meant].place, results.of(meant)) {
        if to.file != file && facts.can_rebind(decl) { return None; }
    }
    let is_led = matches!(results.of(meant), Local(_) | Target(_) | Several(_) | Module(_));
    let uses = facts.uses_at(facts.lines.offset(line, column)?);
    let named = |id| if let Place::Declaration(decl) = facts.uses[id].place { Some((id, decl)) } else { None };
    let is_asked = |id: UseId, decl| !is_led || id == meant || facts.has_decl_role(&facts.decls[decl], DeclRole::TiedName)
        || matches!(results.of(meant), Module(_)) && facts.decls[decl].kind == crate::engine::facts::DeclKind::Namespace;
    uses.filter_map(named).find_map(|(id, decl)| is_asked(id, decl).then_some(decl))
}
