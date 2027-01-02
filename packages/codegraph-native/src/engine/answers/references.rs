//! Every use of a declaration, every place that keeps the list from being called complete, and whatever stands against
//! a new name although the list is complete. The last two are different questions.

use std::cell::OnceCell;
use std::collections::HashSet;

use super::labels::called_as;
use super::members::{are_wanted, files_that_see, form, Form};
use super::renames::{new_name_obstacles, obstacles};
use super::things::{block_name, keep_way, other_names, same, together};
use super::{is_type, name_in, qualifier, Declared, How, Through};
use crate::engine::facts::{
    is_inner, of_values, Decl, DeclId, ExportTarget, FileFacts, Flags, ImportId, ImportKind, Lexical, Manner, Meaning, Opening, Place,
    ProjectedSpelling, Term, Usage, Use, UseId, EXPORTS_PATH, WHOLE,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::{renames, About};
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::resolve::{self, FileResults, ImportTarget, Module, Reason, Resolution, Set};
use crate::engine::rules::{At, DeclRole, Reach, Sharing, Spellings};
use crate::engine::tables::{FileId, Given, Modules, ThingKey, UnitId};
use crate::engine::text::Span;
use crate::engine::work::{count, Work};

/// One use of the declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Site {
    pub file: FileId,
    pub at: UseId,
    pub how: How,
    pub through: Option<Through>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum DoubtKind {
    /// Nobody could read a file, and it contains the name or may contain it.
    UnreadableFile,
    /// The name stands in text the parser could not read.
    SyntaxError,
    /// An import or an export that could lead to the declaration leads nowhere.
    UnresolvedImport,
    /// A use of the same name without a certain target.
    OpenUse(Reason),
    /// Another declaration can be one thing with this one, although no use connects them.
    Linked,
    /// One token stands for this declaration and for another one.
    SharedToken,
    /// The language itself looks for the name.
    Fixed,
    /// A type from outside the project can have the member as well.
    Outside,
    /// A comment that the compiler reads as code has the name.
    Documented,
    /// The module of the declaration is used as a value, which makes its names members.
    HandedOn,
    /// Another package uses the declaration, and could not see it under the new name.
    Hidden,
    /// Another type can stand for the type of a member as long as both write the same.
    Alike,
    /// The new name means something else where a use stands, or a use of it would mean the declaration.
    Captured,
    /// Another declaration in the same place has the new name.
    Taken,
    /// A type makes other names out of this one.
    Derived,
    /// A string says the name, so code can look for the member by it.
    Quoted(Span),
    /// An element with the new name is one of the page.
    Tag,
    /// A module that exports the declaration exports the new name already.
    Exported,
    /// The settings of a project have the name in them.
    Configured,
    /// Code that finds members by their names, whichever types it is given.
    Exposed,
    /// A framework or serializer may find a member by its name.
    Framework,
    /// Another tool generates methods from this declaration.
    Generated,
    /// A public type has to keep the name of its source file.
    FileName,
    /// The language gives the new name a meaning of its own where a use stands.
    Reserved,
    /// Something that has run the code keeps the name, and an edit of the text does not reach it there.
    Kept,
    /// The program reads this spelling as data.
    Observed,
    /// A jump and its block share a namespace separate from values.
    Label,
    /// A selector also matches names outside the indexed source files.
    Selector,
    /// A statement that the parser could not read has the name.
    Unread,
}

impl DoubtKind {
    /// The doubt about a name that leads nowhere for this reason.
    pub(super) fn of(reason: Reason) -> Self {
        if reason == Reason::MissingModule {
            Self::UnresolvedImport
        } else {
            Self::OpenUse(reason)
        }
    }

    /// Its number on the other side of the boundary. An open use carries its reason.
    pub(crate) fn code(self) -> u32 {
        match self {
            Self::UnreadableFile => 0,
            Self::SyntaxError => 1,
            Self::UnresolvedImport => 2,
            Self::Linked => 3,
            Self::SharedToken => 4,
            Self::Fixed => 5,
            Self::Outside => 6,
            Self::Documented => 7,
            Self::HandedOn => 8,
            Self::Hidden => 9,
            Self::Alike => 10,
            Self::Captured => 11,
            Self::Taken => 12,
            Self::Derived => 13,
            Self::Quoted(_) => 14,
            Self::Tag => 15,
            Self::Exported => 16,
            Self::Configured => 17,
            Self::Exposed => 18,
            Self::Framework => 19,
            Self::Generated => 20,
            Self::FileName => 21,
            Self::Reserved => 22,
            Self::Kept => 23,
            Self::Observed => 24,
            Self::Label => 25,
            Self::Selector => 26,
            Self::Unread => 27,
            Self::OpenUse(reason) => 32 + reason as u32,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Doubt {
    pub kind: DoubtKind,
    pub file: FileId,
    pub at: Option<UseId>,
}

#[derive(Default)]
pub(crate) struct References {
    pub sites: Vec<Site>,
    /// What keeps the list from being complete.
    pub doubts: Vec<Doubt>,
    /// What the steps of the search gave. Without all of them no list is complete.
    pub(super) steps: Option<(Ways, Walked, Unread)>,
    /// For a rename: what depends on the name without being a use, or could. A rename is safe only without any.
    pub obstacles: Vec<Doubt>,
    /// Declarations that belong to the same name, such as the twin for another build.
    pub twins: Vec<Declared>,
    /// For a rename: each name to change that stands for a property and a variable at once, by its start, and whether
    /// the property gets the new name.
    pub shorthands: Vec<(FileId, u32, bool)>,
    /// For a rename: whether something without an owner takes the new name, such as the parameter that declares a field.
    pub is_variable: bool,
}

/// The steps of a search: the declarations that belong to the name and the ways to them that nobody follows, the uses
/// that could mean one of them, and the files that nobody could read. Each leaves its doubts in the list and gives one of
/// these.
pub(super) struct Ways;
pub(super) struct Walked;
pub(super) struct Unread;

impl References {
    /// Whether nothing else can be a use.
    pub(crate) fn is_complete(&self) -> bool {
        self.steps.is_some() && self.doubts.is_empty()
    }
}

/// Whether the caller wants to read about the uses or to change them all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Purpose {
    Read,
    Rename,
}

pub(crate) fn references(generation: &Generation, asked: Declared, purpose: Purpose, threads: usize) -> References {
    let target = asked.first(generation);
    if target != asked {
        let mut found = references(generation, target, purpose, threads);
        found.twins.push(target);
        return found;
    }
    let ty = spelled_like(generation, target);
    let found = find(generation, ty.unwrap_or(target), purpose, threads, None, OnceCell::new());
    match ty {
        Some(ty) => constructing(generation, target, ty, found),
        None => found,
    }
}

/// Of the places that name a type, those that run one of its constructors, and those that name the constructor itself. It is
/// open which one runs if several take as many arguments, or none. One can stand in the head of the type.
fn constructing(generation: &Generation, own: Declared, ty: Declared, mut found: References) -> References {
    let Some((facts, decl)) = generation.facts(own.file).zip(own.get(generation)) else { return found };
    let holder = generation.unit(own.file).map(|unit| ThingKey::new(unit, own.file, of_values(decl.container)));
    let members = |ty| generation.reader().members(ty, Meaning::VALUE, facts.name(decl.name)).found;
    let written = holder.map(members).into_iter().flatten();
    let written = written.filter_map(|each| Declared::of_symbol(generation, each.symbol)).filter(|each| *each != own);
    // The other parts of the type are no parts of the constructor.
    let others: Vec<_> = written.chain([ty]).chain(std::mem::take(&mut found.twins)).collect();
    let takes = |each: &Declared, count: Option<u16>| {
        let Some((facts, decl)) = generation.facts(each.file).zip(each.get(generation)) else { return false };
        let signature = decl.signature.filter(|_| !decl.flags.has(Flags::STATIC)).map(|id| &facts.signatures[id]);
        signature.is_some_and(|signature| count.is_none_or(|count| signature.takes(count)))
    };
    // No code runs a static one, or one that cleans up.
    // A rule for calls with named arguments can distinguish a constructor from
    // a destructor. Without one, the constructor already matched by spelling.
    let is_constructor = facts.rules().constructor.is_none_or(|name| facts.name(decl.name) == Name::new(name));
    let is_run = is_constructor && !decl.flags.has(Flags::STATIC);
    for site in std::mem::take(&mut found.sites).into_iter().filter(|_| is_run) {
        let usage = generation.facts(site.file).map(|facts| facts.uses[site.at].usage);
        let Some(Usage::Construct(count)) = usage else { continue };
        match (takes(&own, count), others.iter().any(|other| takes(other, count))) {
            (true, false) => found.sites.push(site),
            (false, true) => {}
            _ => {
                let kind = DoubtKind::OpenUse(Reason::SeveralMembers);
                found.doubts.push(Doubt { kind, file: site.file, at: Some(site.at) });
            }
        }
    }
    found.sites.extend(places(generation, own));
    let mut files: Vec<_> = found.sites.iter().map(|site| site.file).collect();
    generation.mentions().sort(&mut files);
    found.sites.sort_by_key(|site| (files.iter().position(|file| *file == site.file), site.at.index()));
    found
}

/// The places alone. Whether they are all is left open, so that this asks nothing about other declarations.
pub(super) fn places(generation: &Generation, target: Declared) -> Vec<Site> {
    find(generation, target, Purpose::Read, 1, None, OnceCell::from(false)).sites
}

pub(crate) fn rename_references(generation: &Generation, asked: Declared, name: &str, threads: usize) -> References {
    let first = asked.first(generation);
    let target = spelled_like(generation, first).unwrap_or(first);
    let mut found = find(generation, target, Purpose::Rename, threads, Some(name), OnceCell::new());
    if target != asked {
        found.twins.retain(|twin| *twin != asked);
        found.twins.push(target);
    }
    found
}

/// The type of a constructor that is spelled like it. Code writes the name of the type to run one, so both have the same uses
/// and only get another name together.
fn spelled_like(generation: &Generation, asked: Declared) -> Option<Declared> {
    let (facts, decl) = generation.facts(asked.file).zip(asked.get(generation))?;
    let owner = facts.scopes[decl.scope].decl.filter(|_| decl.flags.has(Flags::MEMBER))?;
    let is_own = facts.name(decl.name) == Name::new(facts.text(decl.name));
    let is_like = !is_own && facts.text(facts.decls[owner].name) == facts.text(decl.name);
    is_like.then_some(Declared { decl: owner, ..asked })
}

/// The declarations among some that are known by a name. The constructors of a type go with it under one of their own.
fn named<'g>(generation: &'g Generation, among: &[Declared], name: Name) -> Vec<&'g Decl> {
    let known = among.iter().filter_map(|each| generation.facts(each.file).zip(each.get(generation)));
    known.filter(|(facts, decl)| facts.name(decl.name) == name).map(|(_, decl)| decl).collect()
}

fn find(
    generation: &Generation,
    target: Declared,
    purpose: Purpose,
    threads: usize,
    new_name: Option<&str>,
    wanted: OnceCell<bool>,
) -> References {
    let mut found = References::default();
    let Some(facts) = generation.facts(target.file) else { return found };
    if !facts.rules().confines(&facts.decls[target.decl]) {
        generation.mentions_with(threads);
    }
    let name = facts.name(facts.decls[target.decl].name);
    let new_name = new_name.filter(|proposed| Name::new(proposed) != name);
    let family = facts.language.family();
    let mut fixed = Vec::new();
    let (mut targets, decls, one_file, known_as, public, imported_by, way, ways) = {
        let mut one = same(generation, target);
        let way = if purpose == Purpose::Read { keep_way(generation, target, &mut one.members) } else { None };
        // Whoever asks for one of them asks for all: `constructor(private store: Store)` is a parameter and a field.
        let mut targets: Vec<_> = std::iter::once(target).chain(one.members.iter().copied()).collect();
        (found.twins, found.doubts, found.obstacles) = (one.members, one.doubts, one.obstacles);
        if facts.decls[target.decl].flags.has(Flags::OPEN_USES) {
            let kind = DoubtKind::OpenUse(Reason::Unsupported);
            found.doubts.push(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) });
        }
        let mut visible = Spellings { names: HashedSet::from_iter([name]), imported_by: None };
        found.doubts.extend(facts.rules().unlisted.and_then(|unlisted| unlisted(generation, target, &mut visible)));
        let Spellings { names: mut public, imported_by } = visible;
        if purpose == Purpose::Rename {
            let others = together(generation, &targets, new_name.map(Name::new), threads);
            found.twins.extend(&others.members);
            targets.extend(others.members);
            found.doubts.extend(others.doubts);
            found.obstacles.extend(others.obstacles);
        }
        // The uses of `import { box as near }` lead to `box` by themselves, unlike those of `using Near = Kit.Box;`.
        let aliases = facts.rules().renames_imports || imported_by.is_some_and(|other| other.rules().renames_imports);
        let has_others = purpose == Purpose::Read && !aliases;
        let others = if has_others { other_names(generation, &targets) } else { Vec::new() };
        let decls = named(generation, &targets, name);
        let one_file = decls.iter().all(|decl| facts.rules().confines(decl));
        found.doubts.extend(decls.iter().find(|decl| decl.flags.has(Flags::HANDED_OUT)).map(|own| {
            // `exports.run = function run() {}`: others find the function under the name of the export, and a constructor
            // under the one of its type.
            let is_same =
                |other: &Decl| own.signature.is_some() && other.signature == own.signature && other.span != own.span;
            let export = facts.decls.iter().find(|(_, other)| other.flags.has(Flags::EXPORTED) && is_same(other));
            let class = facts.scopes[own.scope].decl.filter(|_| own.flags.has(Flags::UNLISTED));
            let at = export.map(|(decl, _)| decl).or(class).and_then(|decl| facts.declaring_use(decl));
            let several = DoubtKind::OpenUse(Reason::SeveralMembers);
            let kind = if at.is_some() { several } else { DoubtKind::UnresolvedImport };
            Doubt { kind, file: target.file, at }
        }));
        let mut known_as = public.clone();
        // A call can name a parameter in another way than its function does: `func send(to port: Int)`.
        let own = facts.tags.iter().filter(|(_, tag)| tag.parameter == Some(target.decl));
        known_as.extend(own.filter_map(|(_, tag)| tag.label).map(|label| facts.name(label)));
        known_as.extend(facts.also.iter().filter(|(decl, _)| *decl == target.decl).map(|(_, word)| facts.name(*word)));
        let spelled = |each: &Declared| Some(generation.facts(each.file)?.name(each.get(generation)?.name));
        known_as.extend(others.iter().filter_map(spelled));
        // Where no rule reads the text, only the plain word of another name is there.
        for other in &others {
            let words = generation.facts(other.file).into_iter().flat_map(|facts| {
                facts.also.iter().filter(|(decl, _)| *decl == other.decl).map(|(_, word)| facts.name(*word))
            });
            known_as.extend(words);
        }
        targets.extend(others);
        for each in &targets {
            let Some(source) = generation.facts(each.file) else { continue };
            for view in
                source.projections.iter().filter(|p| p.decl == each.decl && p.spelling != ProjectedSpelling::Source)
            {
                fixed.push((source.language, source.name(view.name), view.spelling));
            }
        }
        if aliases && !one_file {
            let modules = targets.iter().map(|each| each.file).collect();
            spellings(generation, name, modules, &mut known_as, &mut public);
            let is_exported = decls.iter().any(|decl| decl.flags.has(Flags::EXPORTED));
            if is_exported {
                found.doubts.extend(unfollowed(generation, target.file));
            }
        }
        let whole = facts.rules().taken_whole.filter(|_| !one_file);
        found.doubts.extend(whole.and_then(|whole| whole(generation, target)));
        (targets, decls, one_file, known_as, public, imported_by, way, Ways)
    };
    if purpose == Purpose::Rename {
        found.obstacles.extend(obstacles(generation, &targets, threads));
    }
    let files = if one_file {
        vec![target.file]
    } else {
        let names = known_as.iter().copied().chain(fixed.iter().map(|&(_, word, _)| word));
        let mut files = generation.mentions().of(names.map(About::Name));
        files.retain(|file| generation.facts(*file).is_some_and(|other| {
            let author = other.language.family();
            author == family || Some(author) == imported_by
        }));
        // The index leaves out local uses of a parameter, even when it
        // shares a label with a declaration in another file.
        if targets.len() > 1 && decls.iter().any(|decl| is_inner(decl)) {
            files.extend(targets.iter().map(|at| at.file));
            generation.mentions().sort(&mut files);
        } else if !files.contains(&target.file) {
            files.insert(0, target.file);
        }
        files
    };
    generation.resolve(&files, threads);
    let has_beside = |decl: &&Decl| is_type(decl.kind) || decl.flags.has(Flags::MEMBER);
    if purpose == Purpose::Rename && decls.iter().any(has_beside) {
        let (fields, others) = beside(generation, &files, name, &targets);
        // Two structs with fields of one name and one type convert into each other, also if one names an alias.
        found.obstacles.extend(others.into_iter().filter(|_| !fields.is_empty()));
        targets.extend(fields);
    }
    let is_global = !facts.is_module && !one_file;
    let unlike = unlike(generation, &targets, name);
    let targets: HashSet<_> = targets.into_iter().collect();
    let form_of = |each: &Declared| form(generation.facts(each.file)?, each.get(generation)?);
    // Where a key can mean anything that a file shows, it is none of a literal.
    let is_any = facts.rules().lists(At::Key, Reach::Shown);
    let is_in_literal = !is_any && targets.iter().all(|each| form_of(each) == Some(Form::Object));
    let is_member = |(_, decl): &(FileId, &Decl)| decl.flags.has(Flags::MEMBER) && decl.container != EXPORTS_PATH;
    let is_in_type = facts.rules().sharing == Sharing::Scripts && unlike.iter().any(is_member);
    let search = Search {
        generation,
        purpose,
        targets,
        unlike,
        name,
        known_as,
        fixed,
        public,
        target,
        is_global,
        is_in_literal,
        is_in_type,
        way,
        seeing: OnceCell::new(),
        called: OnceCell::new(),
        held: OnceCell::new(),
        wanted,
    };
    let walked = search.walk(&files, &mut found);
    if purpose == Purpose::Rename {
        let mut decls = search.targets.iter().filter_map(|each| each.get(generation));
        // `const { name } = require("./module")` gives a property a variable of the same name.
        let is_binding = |site: &Site| {
            generation.facts(site.file).is_some_and(|facts| {
                let each = &facts.uses[site.at];
                match each.place {
                    Place::Bare => true,
                    Place::Import(import) => facts.imports[import].local_span == Some(each.span),
                    _ => false,
                }
            })
        };
        found.is_variable = decls.any(|decl| !decl.flags.has(Flags::MEMBER)) || found.sites.iter().any(is_binding);
        let parted = facts.rules().parted.map(|parted| parted(generation, &search.targets, &files, threads));
        found.obstacles.extend(parted.into_iter().flatten());
        if let Some(name) = new_name {
            let is_taken = found.obstacles.iter().any(|obstacle| obstacle.kind == DoubtKind::Taken);
            let own = new_name_obstacles(generation, target, &search.targets, &found.sites, name, is_taken);
            found.obstacles.extend(own);
        }
    }
    let unread = search.unread(facts, &files, &decls, &mut found);
    found.steps = Some((ways, walked, unread));
    if purpose == Purpose::Read {
        found.obstacles.clear();
    }
    found
}

/// What can spell one of these names, or a module that gives out what this one exports, although nobody could read more
/// than the words: a whole file, or a path that no rule took.
pub(super) fn lost_takers(generation: &Generation, module: FileId, mut names: HashedSet<Name>) -> Vec<Doubt> {
    let last_word = |part: &str| {
        let mut words = part.rsplit(|each: char| !each.is_alphanumeric() && each != '_' && each != '$');
        words.find(|word| !word.is_empty()).map(Name::new)
    };
    for way in ways_out(generation, &[module], About::PassesOn) {
        let mut parts = generation.file(way).path.rsplit('/');
        let stem = parts.next().and_then(|file| file.split('.').next()).unwrap_or_default();
        names.extend(last_word(stem));
        // `import kit from "./kit"` leads to `kit/index.ts`.
        names.extend(parts.next().filter(|_| stem == "index").and_then(last_word));
    }
    let lost = |file: FileId| {
        let facts = generation.facts(file)?;
        if facts.is_opaque {
            return Some(Doubt { kind: DoubtKind::UnreadableFile, file, at: None });
        }
        count(Work::UsesSeen, facts.uses.len());
        let is_lost = |each: &Use| each.is_unplaced() && names.contains(&facts.name(each.name));
        let (at, _) = facts.uses.iter().find(|(_, each)| is_lost(each))?;
        Some(Doubt { kind: DoubtKind::OpenUse(Reason::Unsupported), file, at: Some(at) })
    };
    generation.mentions().of(names.iter().map(|name| About::Lost(*name))).into_iter().filter_map(lost).collect()
}

/// The module whose public spelling an edit would change.
fn source_module(generation: &Generation, site: &Site) -> Option<FileId> {
    let (facts, results) = (generation.facts(site.file)?, generation.results(site.file)?);
    if let Some(module) = qualifier(facts, results, site.at) {
        if let Some(Module::File(file)) = results.modules(module).next() {
            return Some(file);
        }
    }
    let imports = generation.imports(site.file)?;
    let lead = match facts.uses[site.at].place {
        Place::ReExport(export) => imports.exports[export.index()]?,
        Place::Member(of) => match facts.terms[of] {
            Term::Loaded(import) => imports.targets[import.index()],
            // `exports.name` in the module itself.
            Term::Exports => return Some(site.file),
            _ => return None,
        },
        _ => imports.targets[site.through?.import.index()],
    };
    if let ImportTarget::File(file) = lead {
        Some(file)
    } else {
        None
    }
}

/// The units whose code can get at what a file declares: its own, and step by step all that import from one of them. An
/// import that leads nowhere can lead there.
fn units_that_see(generation: &Generation, file: FileId, decls: &[&Decl]) -> HashSet<Option<UnitId>> {
    let own = generation.unit(file);
    let mut units = HashSet::from([own]);
    // In a package every declaration says itself whether others see it, also a member.
    let hides_members = generation.facts(file).is_some_and(|facts| facts.rules().sharing == Sharing::Package);
    let shown = Flags::EXPORTED | Flags::PARAMETER | if hides_members { Flags::default() } else { Flags::MEMBER };
    if !decls.iter().any(|decl| decl.flags.has(shown)) {
        return units;
    }
    let importers = generation.importers();
    units.extend(&importers.anywhere);
    let mut open: Vec<_> = units.iter().copied().collect();
    while let Some(unit) = open.pop() {
        open.extend(importers.of.get(&unit).into_iter().flatten().filter(|unit| units.insert(**unit)));
    }
    units
}

/// What tokens declare beside naming one of the targets: the field of a Go struct that embeds a type, and the property of
/// a literal that is written for another type. With them comes a doubt for each embedded type of the same name that could
/// be the same one under an alias.
fn beside(generation: &Generation, files: &[FileId], name: Name, targets: &[Declared]) -> (Vec<Declared>, Vec<Doubt>) {
    let (mut fields, mut others) = (Vec::new(), Vec::new());
    let is_alias = |each: &Declared| each.get(generation).is_some_and(|decl| decl.flags.has(Flags::ALIAS));
    for &file in files {
        let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { continue };
        count(Work::UsesSeen, facts.uses.len());
        let named = facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name);
        for (id, field) in named.filter_map(|(id, _)| Some((id, declared_beside(facts, id)?))) {
            // The token is a use first.
            let written = UseId::new(id.index() - 1);
            let mut meant = Declared::all(generation, file, results, written).peekable();
            if meant.peek().is_some_and(|other| targets.contains(other)) {
                fields.push(Declared { file, decl: field });
            } else if meant.any(|other| is_alias(&other)) || targets.iter().any(is_alias) {
                others.push(Doubt { kind: DoubtKind::Linked, file, at: Some(written) });
            }
        }
    }
    (fields, others)
}

/// The field that a token declares by embedding a type, or the property of a literal by the key of another type.
fn declared_beside(facts: &FileFacts, id: UseId) -> Option<DeclId> {
    let Place::Declaration(decl) = facts.uses[id].place else { return None };
    let before = id.index().checked_sub(1).map(|before| &facts.uses.as_slice()[before]);
    let is_key = |before: &Use| before.span == facts.uses[id].span && matches!(before.place, Place::Key(_));
    (facts.has_decl_role(&facts.decls[decl], DeclRole::TiedName) || before.is_some_and(is_key)).then_some(decl)
}

/// Files that can lead to what a module exports on a way that nobody follows.
pub(super) fn unfollowed(generation: &Generation, module: FileId) -> Vec<Doubt> {
    let Some(own) = generation.facts(module) else { return Vec::new() };
    let mentions = generation.mentions();
    let mut files = Vec::new();
    // What `export = value` gives to `import * as value from` depends on the compiler's options.
    if own.exports.iter().any(|(_, export)| export.name.is_some_and(|name| own.text(name) == WHOLE)) {
        files = mentions.of([About::Holds(module)]);
        files.retain(|file| binds_all_names(generation, *file, module));
    }
    // Behind `export * from "./missing"` could be the same name, and then nobody gets either.
    let starred = ways_out(generation, &[module], About::PassesOnAll);
    files.extend(starred.into_iter().filter(|file| passes_on_the_unknown(generation, *file)));
    mentions.sort(&mut files);
    files.into_iter().map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file, at: None }).collect()
}

/// Whether a file has `import * as name from` a module.
fn binds_all_names(generation: &Generation, file: FileId, module: FileId) -> bool {
    let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return false };
    count(Work::ClausesSeen, facts.imports.len());
    let mut all = facts.imports.iter().filter(|(_, import)| import.kind == ImportKind::Namespace);
    all.any(|(id, _)| leads.targets_of(id).any(|target| target == ImportTarget::File(module)))
}

/// Whether a file has `export * from` a module that is not there.
fn passes_on_the_unknown(generation: &Generation, file: FileId) -> bool {
    let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return false };
    count(Work::ClausesSeen, facts.exports.len());
    let mut stars = facts.exports.iter().filter(|(_, export)| matches!(export.target, ExportTarget::Star { .. }));
    stars.any(|(id, _)| leads.exports_of(id).any(|target| target == ImportTarget::Missing))
}

/// The modules from which others can take what these modules have: they themselves, and step by step those that export
/// from one of them in the given way.
pub(super) fn ways_out(
    generation: &Generation,
    modules: &[FileId],
    exports: fn(FileId) -> About<'static>,
) -> HashSet<FileId> {
    let mut ways = modules.iter().copied().collect::<HashSet<_>>();
    let mut open = modules.to_vec();
    while let Some(from) = open.pop() {
        open.extend(generation.mentions().of([exports(from)]).into_iter().filter(|file| ways.insert(*file)));
    }
    ways
}

/// Adds the names that ECMAScript imports and exports give a declaration of these modules on its way, and to `public`
/// those that exports give it.
pub(super) fn spellings(
    generation: &Generation,
    own: Name,
    modules: Vec<FileId>,
    names: &mut HashedSet<Name>,
    public: &mut HashedSet<Name>,
) {
    let (default, whole) = (Name::new("default"), Name::new(WHOLE));
    let mut open = vec![own];
    while let Some(name) = open.pop() {
        // `import value from` takes the one value that a module exports in place of names.
        let mut given = if name == whole { vec![(default, true)] } else { Vec::new() };
        for file in generation.mentions().of([About::Renames(name)]) {
            let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
            let known = renames(facts, leads).filter(|(known, ..)| *known == name);
            given.extend(known.map(|(_, given, is_public)| (given, is_public)));
        }
        if name == default || name == whole {
            let kind = if name == default { ImportKind::Default } else { ImportKind::Whole };
            let ways = ways_out(generation, &modules, About::PassesOn);
            for file in generation.mentions().of(ways.iter().map(|way| About::TakesValue(*way))) {
                let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
                count(Work::ClausesSeen, facts.imports.len());
                let is_way = |id: ImportId| {
                    let mut targets = leads.targets_of(id);
                    targets.any(|target| matches!(target, ImportTarget::File(module) if ways.contains(&module)))
                };
                let taken = facts.imports.iter().filter(|(id, import)| import.kind == kind && is_way(*id));
                given.extend(taken.filter_map(|(_, import)| Some((facts.name(import.local?), false))));
            }
        }
        for (to, is_public) in given {
            if is_public {
                public.insert(to);
            }
            if names.insert(to) {
                open.push(to);
            }
        }
    }
}

/// Leaves out declarations that every place treats like one of the others: a generated file can merge thousands.
fn unlike<'g>(g: &'g Generation, targets: &[Declared], name: Name) -> Vec<(FileId, &'g Decl)> {
    let mut known = HashSet::new();
    targets.iter().filter_map(|at| {
        let decl = at.get(g)?;
        if g.facts(at.file)?.name(decl.name) != name { return None; }
        let kinds = [Flags::MEMBER, Flags::EXPORTED, Flags::LOCAL, Flags::PARAMETER].map(|flag| decl.flags.has(flag));
        // The scopes of parameters linked across files are local to their respective files.
        let scope = is_inner(decl).then_some((at.file, decl.scope));
        known.insert((kinds, decl.meaning, scope)).then_some((at.file, decl))
    }).collect()
}

/// One walk over the uses of the files that could mean a declaration.
struct Search<'g> {
    generation: &'g Generation,
    purpose: Purpose,
    /// The declaration and everything that belongs to the same name.
    targets: HashSet<Declared>,
    /// Some of them, one for each way in which a place can rule them out.
    unlike: Vec<(FileId, &'g Decl)>,
    name: Name,
    known_as: HashedSet<Name>,
    /// A use from another language can be bound but not editable, even if
    /// the two spellings happen to coincide before the edit.
    fixed: Vec<(crate::engine::facts::Language, Name, ProjectedSpelling)>,
    /// Without those that only an import gives it, which no other file knows.
    public: HashedSet<Name>,
    target: Declared,
    /// Declared by a script, whose names and types every file sees.
    is_global: bool,
    /// Whether all of them are properties of object literals.
    is_in_literal: bool,
    /// Whether a type declares them that comes with an import. What a module exports is a member of no type.
    is_in_type: bool,
    /// See [`keep_way`].
    way: Option<FileId>,
    /// The files that can have a value of the types around the targets, or nothing if all can.
    seeing: OnceCell<Option<HashSet<FileId>>>,
    /// The names with which code calls the functions of the target parameters. Nothing if they can have any other one.
    called: OnceCell<Option<HashSet<Name>>>,
    /// Whether a key in another literal can mean a target that stands in one.
    wanted: OnceCell<bool>,
    /// Whether code uses a module as a value that gives the targets to others.
    held: OnceCell<bool>,
}

/// What only all files together decide.
#[derive(Default)]
struct Gathered {
    /// Whether a clause gives a target to others under a name that it keeps.
    is_kept: bool,
    /// The names of targets that are keys as well, for a value of a type that nobody knows.
    own_keys: Vec<Doubt>,
    /// Whether a type declares another member of the name, which such a key can mean.
    is_in_type: bool,
}

impl Search<'_> {
    fn walk(&self, files: &[FileId], found: &mut References) -> Walked {
        let (generation, name) = (self.generation, self.name);
        let mut gathered = Gathered::default();
        for &file in files {
            self.collect(file, found, &mut gathered);
        }
        if gathered.is_in_type {
            found.doubts.extend(gathered.own_keys);
        }
        if let Some(way) = self.way {
            found.sites.retain(|site| source_module(generation, site).unwrap_or(site.file) == way);
        }
        if gathered.is_kept {
            let own: Vec<_> = self.targets.iter().map(|each| each.file).collect();
            let (mut known, mut unsure) = (HashedMap::default(), None);
            found.sites.retain(|site| {
                let follows = match source_module(generation, site) {
                    Some(module) => {
                        let ask = || generation.passed().follows(generation, Given { module, name }, &own);
                        *known.entry(module).or_insert_with(ask)
                    }
                    None => (site.file == self.target.file).then_some(true),
                };
                if follows.is_none() {
                    unsure = unsure.or(Some(*site));
                }
                follows != Some(false)
            });
            let doubt = |site: Site| Doubt { kind: DoubtKind::Linked, file: site.file, at: Some(site.at) };
            found.obstacles.extend(unsure.map(doubt));
        }
        Walked
    }

    /// Takes note of the files that nobody could read, or not all of it, and that can hold a use.
    fn unread(&self, facts: &FileFacts, files: &[FileId], decls: &[&Decl], found: &mut References) -> Unread {
        let Self { generation, target, is_global, .. } = *self;
        let family = facts.language.family();
        let one_file = decls.iter().all(|decl| facts.rules().confines(decl));
        if !one_file {
            let unread = generation.mentions().of([About::Unread(family)]).into_iter();
            // Whoever imports one of these names gives it another one.
            let is_unnamed = ["default", WHOLE].iter().any(|name| self.public.contains(&Name::new(name)));
            let lost = if is_unnamed { lost_takers(generation, target.file, HashedSet::default()) } else { Vec::new() };
            found.doubts.extend(lost.into_iter().filter(|doubt| doubt.at.is_some() || !files.contains(&doubt.file)));
            found.doubts.extend(unread.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
            if facts.rules().sharing == Sharing::Package {
                // A skim cannot see embedded owners or implicit interface satisfaction; keep exact witnesses where it can.
                let named: HashSet<_> = found
                    .doubts
                    .iter()
                    .filter(|each| each.kind == DoubtKind::UnreadableFile)
                    .map(|each| each.file)
                    .collect();
                let is_exported = decls.iter().any(|decl| decl.flags.has(Flags::EXPORTED));
                let unit = generation.unit(target.file);
                let opaque = generation.mentions().of([About::Opaque(family)]).into_iter();
                let visible =
                    opaque.filter(|file| !named.contains(file) && (is_exported || generation.unit(*file) == unit));
                found.doubts.extend(visible.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
            }
        }
        // Where bytes were replaced, the name itself can have stood, so there its spelling says nothing about a file.
        let replaced = if one_file {
            Some(target.file).filter(|file| !generation.file(*file).is_utf8).into_iter().collect()
        } else {
            generation.mentions().of([About::Replaced(family)])
        };
        if !replaced.is_empty() {
            let can_see = if one_file { HashSet::new() } else { units_that_see(generation, target.file, decls) };
            let is_near = |file: &FileId| {
                one_file || files.contains(file) || is_global || can_see.contains(&generation.unit(*file))
            };
            let near = replaced.into_iter().filter(is_near);
            found.doubts.extend(near.map(|file| Doubt { kind: DoubtKind::UnreadableFile, file, at: None }));
        }
        Unread
    }

    fn collect(&self, file: FileId, found: &mut References, gathered: &mut Gathered) {
        let (Some(facts), Some(results)) = (self.generation.facts(file), self.generation.results(file)) else { return };
        count(Work::UsesSeen, facts.uses.len());
        // Looking up each name once is much faster than looking up every use.
        let known = |(_, name)| {
            self.known_as.contains(&name)
                || self.fixed.iter().any(|&(from, word, _)| from != facts.language && word == name)
        };
        let mut is_known: Vec<_> = facts.names.iter().map(known).collect();
        for &(word, other) in &facts.use_names {
            if is_known[other.index()] {
                is_known[word.index()] = true;
            }
        }
        let mut named = facts.uses.iter().filter(|(_, each)| is_known[each.name.index()]);
        if facts.is_opaque {
            let first = named.next().map(|(id, _)| Doubt { kind: DoubtKind::UnreadableFile, file, at: Some(id) });
            return found.doubts.extend(first);
        }
        // A documented name of another file can only be one that this file can name.
        let is_parameter = self.unlike.iter().any(|(_, decl)| decl.flags.has(Flags::PARAMETER));
        let mut documented = facts.documented.iter().filter(|(_, of_parameter)| is_parameter || !of_parameter);
        let is_documented =
            self.purpose == Purpose::Rename && documented.any(|(name, _)| facts.name(*name) == self.name);
        let documented = Doubt { kind: DoubtKind::Documented, file, at: None };
        found.obstacles.extend(is_documented.then_some(documented));
        let is_of_type = self.unlike.iter().any(|(_, decl)| decl.flags.has(Flags::MEMBER));
        if self.purpose == Purpose::Rename && is_of_type {
            // Where a name has no case, `'USER'` is hardly the one of `user`.
            let is_spelled = |text: &str| {
                let own = |(of, decl): &(FileId, &Decl)| {
                    self.generation.facts(*of).is_some_and(|facts| facts.text(decl.name) != text && facts.text(decl.name).eq_ignore_ascii_case(text))
                };
                !self.unlike.iter().any(own)
            };
            let own = facts.quotes.iter().filter(|(name, _)| facts.name(*name) == self.name && is_spelled(facts.text(*name)));
            found.obstacles.extend(own.map(|(_, at)| Doubt { kind: DoubtKind::Quoted(*at), file, at: None }));
        }
        let is_rename = self.purpose == Purpose::Rename;
        let is_keeping = is_rename && self.generation.passes(file).keeps(self.name);
        for (id, each) in named.filter(|(_, each)| is_rename || each.usage != Usage::Listed) {
            let doubt = |kind| Doubt { kind, file, at: Some(id) };
            if let Place::Declaration(decl) = each.place {
                let is_member = matches!(form(facts, &facts.decls[decl]), Some(Form::Shape | Form::Class { .. }));
                gathered.is_in_type |= is_member && !self.targets.contains(&Declared { file, decl });
            }
            if let Some(part) = facts.declared_with(id) {
                // The token of a part declares it, and is no use of the others.
                let is_part = self.targets.contains(&Declared { file, decl: part });
                let mut others = Declared::all(self.generation, file, results, id);
                // An export can give the thing another name, and nothing looks for blocks under that one.
                let is_other = !is_part && others.any(|other| self.targets.contains(&other));
                // Nobody knows to which type a lost block adds, but only one of its name can have its members.
                let block = block_name(facts, part);
                let is_held_alike = |each: &Declared| {
                    self.generation.facts(each.file).is_some_and(|there| block_name(there, each.decl) == block)
                };
                let is_member = facts.decls[part].flags.has(Flags::MEMBER);
                // `self.name = value` in a class that has the name from another one is a use of that.
                let is_inherited =
                    matches!(each.place, Place::Also(of) if is_of_type && matches!(facts.terms[of], Term::This { .. }));
                let can_be = !is_member || is_inherited || self.targets.iter().any(is_held_alike);
                if is_other && !is_inherited || can_be && results.open(id).is_some() {
                    found.doubts.push(doubt(DoubtKind::Linked));
                }
                if !is_other {
                    continue;
                }
            }
            // The parser guessed what stands here, so whatever a rule made of it is a guess as well.
            let is_broken = facts.is_broken(each.span);
            let is_near = |&(owner, decl): &(FileId, &Decl)| {
                !facts.rules().confines(decl) || owner == file && Self::is_in_scope(decl, facts, each)
            };
            if is_broken && self.unlike.iter().any(is_near) {
                found.doubts.push(doubt(DoubtKind::SyntaxError));
            }
            if each.manner == Manner::Tentative && self.unlike.iter().any(is_near) {
                found.doubts.push(doubt(DoubtKind::OpenUse(Reason::Unsupported)));
            }
            let mut meant = None;
            let mut is_shared = false;
            for reached in Declared::all(self.generation, file, results, id) {
                if self.targets.contains(&reached) {
                    meant = meant.or(Some(reached));
                } else {
                    is_shared = true;
                }
            }
            is_shared |= results.modules(id).next().is_some();
            // An outside type can hold what every file gets: `declare global { interface Window { app: App } }`.
            let is_held = self.is_in_type && results.of(id) == Resolution::External && self.seeing().is_none();
            let open = results.open(id).or(is_held.then_some(Reason::UnknownReceiver));
            if meant.is_some() {
                gathered.is_kept |= is_keeping && matches!(each.place, Place::Bare | Place::ExportAlias(_));
                if is_rename
                    && self.fixed.iter().any(|&(from, word, spelling)| {
                        from != facts.language && word == facts.name(each.name) && spelling == ProjectedSpelling::Pinned
                    })
                {
                    continue;
                }
                if is_rename && self.fixed_spelling(facts, each) {
                    found.obstacles.push(doubt(DoubtKind::Fixed));
                }
                let is_renamed = !is_rename || self.takes_new_name(facts, results, id);
                let Some(reached) = meant.filter(|_| is_renamed) else { continue };
                let defines = matches!(each.place, Place::Declaration(decl) if file == reached.file || !facts.can_rebind(decl));
                if !defines {
                    let how = How::of(self.generation, file, id, reached);
                    let site = Site { file, at: id, how, through: Through::of(facts, results, id) };
                    // `size += 1` runs both methods that one word makes.
                    let is_same = |last: &Site| last.file == file && facts.uses[last.at].span == each.span;
                    if !found.sites.last().is_some_and(is_same) {
                        found.sites.push(site);
                    }
                }
                // One of several bindings can keep the old name, or belong to an alias. Where a build decides, only what
                // some build means is left.
                let is_one = matches!(each.lexical, Lexical::Among(_)) && facts.rules().ordered.is_none();
                // Whichever a build means, the list has it.
                let is_any = !is_shared && results.set(id).is_some_and(|set| set.is_one);
                let is_more = is_one || results.set(id).is_some_and(|set| set.rest.is_some());
                if open == Some(Reason::MayBeHidden) {
                    found.doubts.push(doubt(DoubtKind::OpenUse(Reason::MayBeHidden)));
                } else if !is_any
                    && facts.rules().is_decided.is_some()
                    && resolve::is_undecided(file, facts, self.generation.reader(), results, id)
                {
                    found.doubts.push(doubt(DoubtKind::OpenUse(Reason::BuildVariants)));
                }
                match self.other_name(file, facts, id) {
                    _ if is_shared || is_more => found.obstacles.push(doubt(DoubtKind::SharedToken)),
                    Some(OtherName::Tied) => found.obstacles.push(doubt(DoubtKind::SharedToken)),
                    Some(OtherName::Shorthand) => {
                        found.shorthands.push((file, each.span.start, is_property(facts, each.place)));
                    }
                    None => {}
                }
                continue;
            }
            let Some(reason) = open else { continue };
            let is_candidate = |set: &Set| {
                let mut each = set.targets.iter().filter_map(|target| Declared::of_target(self.generation, *target));
                each.any(|each| self.targets.contains(&each))
            };
            if !results.candidates(id).is_none_or(is_candidate) {
                continue;
            }
            let is_key = matches!(each.place, Place::Key(_)) && self.is_in_literal;
            if is_key && self.purpose != Purpose::Rename {
                // Another literal has a property of its own. The one here can also be a member of the type that is wanted.
                let is_target = |role: &Use| matches!(role.place, Place::Declaration(decl) if self.targets.contains(&Declared { file, decl }));
                let is_own = roles(facts, id).iter().any(is_target);
                gathered.own_keys.extend(is_own.then(|| doubt(DoubtKind::OpenUse(reason))));
                if is_own || !*self.wanted.get_or_init(|| are_wanted(self.generation, &self.targets)) {
                    continue;
                }
            }
            // A bare name can be a member after all, if an enum has parts in several files.
            let is_part = each.place == Place::Bare && results.candidates(id).is_some();
            let is_ruled_out = !is_part && self.unlike.iter().all(|&decl| self.is_ruled_out(decl, file, facts, each));
            // A new name goes to what is certain, and to what another reader has found.
            let is_shown = facts.rules().lists_likely && (!is_rename || facts.rules().takes_found) && !is_ruled_out;
            if is_shown && matches!(self.generation.likely(file, id), Some(Resolution::Target(symbol))
                if Declared::of_symbol(self.generation, symbol).is_some_and(|likely| self.targets.contains(&likely)))
            {
                let how = if facts.rules().takes_found { How::Tentative } else { How::Likely };
                found.sites.push(Site { file, at: id, how, through: None });
            }
            if is_broken || is_ruled_out {
                continue;
            }
            found.doubts.push(doubt(DoubtKind::of(reason)));
        }
    }

    /// These spellings are visible to other files, but a source rename cannot
    /// be applied to them. An unknown receiver may still denote the target.
    fn fixed_spelling(&self, facts: &FileFacts, each: &Use) -> bool {
        let name = facts.name(each.name);
        self.fixed.iter().any(|&(from, word, _)| from != facts.language && word == name)
            || name != self.name && facts.use_names.iter().any(|(word, _)| *word == each.name)
                && !self.is_spelled_alike(facts, each)
    }

    /// Whether a use changes with the name of the declaration. One that goes through an alias keeps its spelling, also
    /// when the alias happens to be spelled the same.
    fn takes_new_name(&self, facts: &FileFacts, results: &FileResults, id: UseId) -> bool {
        let each = &facts.uses[id];
        // What a class inherits can come before an import that gives something else the name.
        let is_other = |import: ImportId| {
            let imported = facts.imports[import].imported_span.and_then(|span| facts.uses_at(span.start).next());
            let (own, other) = (results.of(id), imported.map(|imported| results.of(imported)));
            matches!((own, other), (Resolution::Target(own), Some(Resolution::Target(other))) if own != other)
        };
        let is_alias = match (each.place, each.lexical) {
            (Place::ImportAlias(_) | Place::ExportAlias(_), _) => true,
            (Place::Bare, Lexical::Import(id)) => {
                facts.imports[id].imported_span != facts.imports[id].local_span && !is_other(id)
            }
            _ => false,
        };
        let name = facts.name(each.name);
        let is_public = !facts.rules().renames_imports && self.public.contains(&name);
        !is_alias && (name == self.name || is_public || self.is_spelled_alike(facts, each))
    }

    /// Whether a use under another name that leads to the target is written like it: every table of SQL is a type as well.
    fn is_spelled_alike(&self, facts: &FileFacts, each: &Use) -> bool {
        let own = self.generation.facts(self.target.file).zip(self.target.get(self.generation));
        let rules = facts.rules();
        let is_own = |(home, decl): (&FileFacts, &Decl)| {
            if home.has_decl_role(decl, DeclRole::DerivedNames) {
                let word = facts.name(each.name);
                if home.also.iter().any(|&(id, name)| id == self.target.decl && home.name(name) == word) {
                    return true;
                }
            }
            rules.spelled(home.text(decl.name).into()) == rules.spelled(facts.text(each.name).into())
        };
        self.known_as.contains(&facts.name(each.name)) && own.is_some_and(is_own)
    }

    /// Whether code in a file can have a value of one of the types that declare the targets: [`files_that_see`] says why.
    /// Untyped code can have any value, and a new name also breaks typed code that has it as `any`.
    fn is_seen_from(&self, file: FileId, facts: &FileFacts) -> bool {
        let is_open = self.purpose == Purpose::Rename || facts.is_untyped || !facts.errors.is_empty();
        is_open || self.seeing().is_none_or(|seeing| seeing.contains(&file))
    }

    fn seeing(&self) -> Option<&HashSet<FileId>> {
        self.seeing.get_or_init(|| files_that_see(self.generation, self.targets.iter().map(|each| each.file))).as_ref()
    }

    /// Whether the place of a name without a target proves that the declaration is not meant. Only proof keeps the name
    /// from being a doubt.
    fn is_ruled_out(&self, (owner, decl): (FileId, &Decl), file: FileId, facts: &FileFacts, each: &Use) -> bool {
        let (rules, has_no_role) = (facts.rules(), each.is_unplaced());
        if is_inner(decl) {
            // An unresolved call may invoke its local binding or a same-name
            // method. A key may denote a variable if it is not a field.
            let may_name_local = matches!(each.place, Place::KeyOrName(_))
                || each.place == Place::Bare && rules.takes_text
                || each.place == Place::Bare && matches!(each.usage, Usage::Call(_));
            let is_binding = may_name_local
                && matches!(each.lexical, Lexical::Local(id) if self.targets.contains(&Declared { file, decl: id }));
            let is_among = matches!(each.lexical, Lexical::Among(id) if facts.among[id].is_open);
            // A glob can supply a name, but not a local of another namespace (vec! and let vec).
            let opened = each.opened.is_some_and(|scope| {
                !matches!(facts.scopes[scope].opening, Some(Opening::Globs(_)))
                    || decl.meaning.overlaps(each.usage.meaning(rules))
            });
            let is_open = has_no_role || each.lexical == Lexical::Unsure || opened || is_among || is_binding;
            // Without a type for it, the key of an argument is one of a call.
            let is_key = matches!(each.place, Place::Key(_)) && rules.lists(At::Key, Reach::Parameter);
            let is_label = each.can_declare() || is_key || matches!(each.place, Place::Argument(_));
            let is_confined = !is_label || rules.confines(decl) || self.is_other_call(facts, each);
            return is_confined && (!is_open || owner != file || !Self::is_in_scope(decl, facts, each));
        }
        if has_no_role {
            return false;
        }
        if !decl.meaning.overlaps(each.usage.meaning(rules)) {
            return true;
        }
        let own = match () {
            _ if decl.flags.has(Flags::MEMBER) => Reach::Member,
            _ if decl.flags.has(Flags::EXPORTED) => Reach::Shown,
            _ if self.is_global => Reach::Global,
            _ => Reach::Hidden,
        };
        let at = match each.place {
            // A module or the global object only has names that somebody gives away.
            Place::Member(_) if !self.public.contains(&facts.name(each.name)) && !self.fixed_spelling(facts, each) => {
                return true;
            }
            Place::Member(_) => At::Dot,
            Place::Key(_) => At::Key,
            Place::Address(_) => return true,
            Place::Argument(_) if self.is_shown_around(file, facts.name(each.name), each.usage) => At::Dot,
            Place::Argument(_) => At::Label,
            Place::Bare if !matches!(each.lexical, Lexical::Import(_)) => At::Bare,
            Place::Bare | Place::Import(_) | Place::ImportAlias(_) | Place::ReExport(_) => At::Clause,
            _ => return false,
        };
        // A name that only modules have can stand behind any value once some value is a module.
        let is_held = || {
            let held = rules.held.filter(|_| (own, at) == (Reach::Shown, At::Dot));
            let own = || self.targets.iter().map(|each| each.file).collect::<Vec<_>>();
            held.is_some_and(|held| {
                let is_held = || held(self.generation, &own(), &self.known_as).is_some();
                self.is_behind_unknown(file, facts, each) || *self.held.get_or_init(is_held)
            })
        };
        let is_property = matches!(at, At::Dot | At::Key | At::Label);
        !rules.reaches(at, own) && !is_held() || self.is_in_type && is_property && !self.is_seen_from(file, facts)
    }

    /// Whether a label stands in a call that has another name than the function of the parameter.
    fn is_other_call(&self, facts: &FileFacts, each: &Use) -> bool {
        let callee = match (each.place, |call| facts.terms[call]) {
            (Place::Argument(call), term) if let Term::Call { callee, .. } = term(call) => callee,
            // Nobody knows who gets a hash.
            (Place::Key(callee), _) if facts.terms[callee] != Term::Unknown => callee,
            _ => return false,
        };
        let names = self.called.get_or_init(|| called_as(self.generation, &self.targets));
        let called = name_in(facts, callee).map(|id| facts.uses[id].name);
        // `Row.new(size: 1)` runs `initialize`.
        let is_meant = |names: &HashSet<Name>, called| {
            let others = facts.use_names.iter().filter(|(word, _)| *word == called).map(|(_, other)| *other);
            others.chain([called]).any(|name| names.contains(&facts.name(name)))
        };
        names.as_ref().is_some_and(|names| called.is_none_or(|called| !is_meant(names, called)))
    }

    /// Whether what stands before the dot starts with a name that no rule understands, which can be the one of a module.
    fn is_behind_unknown(&self, file: FileId, facts: &FileFacts, each: &Use) -> bool {
        let Some(results) = self.generation.results(file) else { return true };
        let mut at = each.place;
        while let Place::Member(of) = at {
            let Term::Name(before) = facts.terms[of] else { return facts.terms[of] == Term::Unknown };
            at = facts.uses[before].place;
            if results.of(before) == Resolution::Unresolved(Reason::Unsupported) {
                return true;
            }
        }
        false
    }

    /// Whether a property that the text around a script names can be something that a module exports.
    fn is_shown_around(&self, file: FileId, name: Name, usage: Usage) -> bool {
        let (generation, own) = (self.generation, [self.target.file]);
        match usage {
            // `<Card title="one">` sets the `export let title` of the component.
            Usage::Write => generation.facts(self.target.file).is_some_and(FileFacts::stands_for_itself),
            // The script can have taken over all that a module has: `methods: { ...actions }`.
            Usage::Perhaps => {
                // A clause on the way that gives another name only matters for the list.
                let gives = |module| {
                    let follows = generation.passed().follows(generation, Given { module, name }, &own);
                    follows.is_some_and(|is_same| is_same || self.purpose != Purpose::Rename)
                };
                let mut handed_on = generation.results(file).into_iter().flat_map(|results| results.handed_on.iter());
                handed_on.any(|(_, module)| matches!(*module, Module::File(module) if gives(module)))
            }
            _ => false,
        }
    }

    fn is_in_scope(decl: &Decl, facts: &FileFacts, each: &Use) -> bool {
        // The span of a scope does not hold an arm of an `#if` that stands behind it.
        let mut around = std::iter::successors(Some(each.scope), |scope| facts.scopes[*scope].parent);
        facts.scopes[decl.scope].span.contains(each.span)
            || each.usage == Usage::Perhaps && around.any(|scope| scope == decl.scope)
    }

    /// `{ name }` is one token with two meanings, and a preview can spell out both. An embedded field always has the name
    /// of its type, so there it cannot, unless the field is renamed with the type.
    fn other_name(&self, file: FileId, facts: &FileFacts, id: UseId) -> Option<OtherName> {
        let place = facts.uses[id].place;
        let own = is_property(facts, place);
        let is_other = |each: &&Use| {
            // Two declarations of one token are renamed together, and so is what stands in the targets. What a block adds to
            // has the name of the block.
            let is_renamed = match (each.place, place) {
                (Place::Declaration(_), Place::Declaration(_)) | (Place::Also(_), _) | (_, Place::Also(_)) => true,
                (Place::Excluded(_), _) => true,
                (Place::Declaration(decl), _) | (_, Place::Declaration(decl)) => {
                    facts.has_decl_role(&facts.decls[decl], DeclRole::TiedName) && self.targets.contains(&Declared { file, decl })
                }
                _ => false,
            };
            is_property(facts, each.place) != own && !is_renamed
        };
        let roles = roles(facts, id).iter();
        let is_tied =
            |each: &Use| matches!(each.place, Place::Declaration(decl) if facts.has_decl_role(&facts.decls[decl], DeclRole::TiedName));
        roles.clone().find(is_other)?;
        Some(if roles.into_iter().any(is_tied) { OtherName::Tied } else { OtherName::Shorthand })
    }
}

/// Whether a name at a place is the one of a property.
fn is_property(facts: &FileFacts, place: Place) -> bool {
    match place {
        Place::Member(_) | Place::Key(_) | Place::KeyOrName(_) => true,
        Place::Declaration(decl) => facts.decls[decl].flags.has(Flags::MEMBER),
        _ => false,
    }
}

/// All roles of the token of a use. `{ name }` for a value of a known type has three.
pub(super) fn roles(facts: &FileFacts, id: UseId) -> &[Use] {
    let (before, from) = facts.uses.as_slice().split_at(id.index());
    let is_one = |each: &&Use| each.span == from[0].span;
    let first = before.len() - before.iter().rev().take_while(is_one).count();
    let last = before.len() + from.iter().take_while(is_one).count();
    &facts.uses.as_slice()[first..last]
}

/// What else the token of a use stands for.
enum OtherName {
    /// Something that always has the same name.
    Tied,
    /// A property or a variable, which the longer form names apart: `{ name: name }`.
    Shorthand,
}
