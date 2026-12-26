//! ECMAScript's rules for names, exports and members.
//!
//! Every lookup asks for one meaning, so a type never answers for a value of the same name.

use std::sync::LazyLock;

use super::ecma_modules::{EcmaTarget, Loading};
use super::passed::{End, Rest};
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{BaseKind, Decl, DeclKind, ExportId, ImportKind, EXPORTS_PATH, WHOLE};
use crate::engine::name::HashedSet;
use crate::engine::tables::{Candidates, ExportRow, FoundBase};

/// The names that platforms use for the object that holds all global names.
pub(crate) static GLOBAL_OBJECTS: LazyLock<HashedSet<Name>> =
    LazyLock::new(|| ["globalThis", "window", "self", "global"].map(Name::new).into_iter().collect());

/// The names that the library files of TypeScript 5.9 declare for every script, of the language as well as of browsers and
/// their workers, and what Node adds.
pub(crate) static PLATFORM_NAMES: LazyLock<HashedSet<Name>> =
    LazyLock::new(|| include_str!("ecma_platform.txt").split_whitespace().map(Name::new).collect());

/// What applying an outside generic type to types of the project gives nobody knows, because it can pass on their members.
const PASS_ON: [&str; 14] = [
    "Awaited",
    "ConstructorParameters",
    "Exclude",
    "Extract",
    "InstanceType",
    "NoInfer",
    "Omit",
    "OmitThisParameter",
    "Parameters",
    "Pick",
    "Record",
    "ReturnType",
    "ThisParameterType",
    "ThisType",
];
const PROMISES: [&str; 2] = ["Promise", "PromiseLike"];
const SEQUENCES: [&str; 6] = ["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable", "IterableIterator"];
const SAME_MEMBERS: [&str; 4] = ["Readonly", "Partial", "Required", "NonNullable"];
/// Other types of the platform that hold values of any type, take any value or are only text.
const HOLDERS: [&str; 20] = [
    "ArrayLike",
    "AsyncGenerator",
    "AsyncIterable",
    "AsyncIterableIterator",
    "AsyncIterator",
    "Capitalize",
    "Function",
    "Generator",
    "Iterator",
    "Lowercase",
    "Map",
    "Object",
    "PropertyKey",
    "ReadonlyMap",
    "TemplateStringsArray",
    "Uncapitalize",
    "Uppercase",
    "WeakMap",
    "WeakRef",
    "WeakSet",
];

fn is_one_of(name: Name, names: &[&str]) -> bool {
    names.iter().any(|each| Name::new(each) == name)
}

/// Types of the platform that only carry others and have no members to compare with.
static CARRIERS: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    let all = [&PASS_ON[..], &PROMISES, &SEQUENCES, &SAME_MEMBERS, &HOLDERS];
    all.into_iter().flatten().map(|name| Name::new(name)).collect()
});

pub(crate) fn is_carrier(name: Name) -> bool {
    CARRIERS.contains(&name)
}

/// The names of modules that a lookup is in the middle of. Most ways between modules are known by name alone. A lookup
/// only goes on to the next module by itself where the type of a value decides, or the meaning of a name with several
/// clauses.
type Seen = Vec<(Given, Look)>;

/// What of a module a lookup is in the middle of.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Look {
    Clauses,
    /// The one value that it exports.
    Value,
    /// The modules that its stars lead to in different builds.
    Versions,
}

/// Goes on to a name of a module, or says what the lookup finds there without another look.
fn enter(seen: &mut Seen, at: Given, look: Look) -> Result<(), Option<Resolution>> {
    if seen.contains(&(at, look)) {
        return Err(None);
    }
    if seen.len() >= MAX_STEPS as usize {
        return Err(Some(Resolution::Unresolved(Reason::TooFar)));
    }
    seen.push((at, look));
    Ok(())
}

/// What a name means that can come from two places.
fn either(found: Option<Resolution>, next: Option<Resolution>) -> Option<Resolution> {
    match (found, next) {
        (known, None) => known,
        // The places have no order, so neither may the reasons.
        (Some(Resolution::Unresolved(known)), Some(Resolution::Unresolved(next))) => {
            Some(Resolution::Unresolved(known.max(next)))
        }
        // A type and a value can be exported under one name by two clauses.
        (Some(Resolution::Unresolved(_)) | None, next) => next,
        (known, Some(Resolution::Unresolved(_))) => known,
        (known, next) if known == next => known,
        _ => Some(Resolution::Ambiguous(Reason::SeveralMembers)),
    }
}

impl<'g> Resolver<'g> {
    pub(crate) fn ecma_import(&self, import: ImportId, usage: Usage) -> Resolution {
        let each = &self.facts.imports[import];
        if each.is_rebound {
            return Resolution::Ambiguous(Reason::SeveralMembers);
        }
        let kind = each.kind.shared(self.facts);
        let loading = Loading::of(kind, each.by_require);
        let taken = |meaning| match self.imported(self.file, &each.from, loading, kind, meaning, &mut Vec::new()) {
            // The file itself can follow the module of each build ([`Self::ecma_module_versions`]), and shows the first.
            Resolution::Ambiguous(Reason::BuildVariants) => {
                self.taken(self.ecma_lead(self.file, &each.from, loading).target, kind, meaning, &mut Vec::new())
            }
            found => found,
        };
        self.each_meaning(usage, taken)
    }

    /// What an import takes from the module that it leads to. If other builds have another module there, the name means
    /// something in each of them.
    fn imported(
        &self,
        file: FileId,
        from: &str,
        loading: Loading,
        kind: ImportKind<Name>,
        meaning: Meaning,
        seen: &mut Seen,
    ) -> Resolution {
        let lead = self.ecma_lead(file, from, loading);
        if lead.others.is_none() {
            return self.taken(lead.target, kind, meaning, seen);
        }
        self.each_version(lead.each().map(|target| self.taken(target, kind, meaning, &mut seen.clone())))
    }

    /// What a name means in every build, from what it means in each. One that a module lacks means nothing there. Nobody
    /// follows a name that is another module in each.
    fn each_version(&self, results: impl Iterator<Item = Resolution>) -> Resolution {
        let nothing = Resolution::Unresolved(Reason::NoSuchMember);
        let is_missing = |found| found == nothing || found == Resolution::Unresolved(Reason::UnknownName);
        let results: Vec<_> = results.filter(|found| !is_missing(*found)).collect();
        if let [Resolution::Module(first), others @ ..] = &results[..] {
            if others.iter().any(|other| *other != Resolution::Module(*first)) {
                return Resolution::Ambiguous(Reason::BuildVariants);
            }
        }
        self.each_build(results.into_iter())
    }

    fn taken(&self, target: EcmaTarget, kind: ImportKind<Name>, meaning: Meaning, seen: &mut Seen) -> Resolution {
        match kind {
            ImportKind::Namespace => target.module(),
            ImportKind::Named(name) => self.export_of(target, name, meaning, seen),
            ImportKind::Default => self.export_of(target, Name::new("default"), meaning, seen),
            ImportKind::Whole => match self.export_of(target, Name::new(WHOLE), meaning, seen) {
                Resolution::Unresolved(Reason::UnknownName) => target.module(),
                found => found,
            },
            // Code gives the name another value as well.
            ImportKind::Dynamic => Resolution::Ambiguous(Reason::SeveralMembers),
            ImportKind::Star | ImportKind::Effect => Resolution::NotAReference,
        }
    }

    /// The module that an import binds to a name, if it is another one in each build.
    pub(crate) fn ecma_module_versions(&self, at: Written<'g>, id: UseId) -> Option<Ty<'g>> {
        if !self.memory.ecma.has_versions.get() {
            return None;
        }
        let name = at.name(id);
        let (from, kind, by_require) = if at.is_own() {
            let Lexical::Import(import) = self.facts.uses[id].lexical else { return None };
            let import = &self.facts.imports[import];
            (&import.from, import.kind.shared(self.facts), import.by_require)
        } else {
            let unit = self.unit_of(at.file()).filter(|_| name.of.is_none())?;
            let import = self.reader.binding(unit, name.name)?;
            (&import.from, import.kind, import.by_require)
        };
        let lead = self.ecma_lead(at.file(), from, Loading::of(kind, by_require));
        lead.others.is_some().then(|| self.versions(&lead, kind))
    }

    /// The type of what an import takes, in each build.
    fn versions(&self, lead: &Lead<EcmaTarget>, kind: ImportKind<Name>) -> Ty<'g> {
        let types = lead.each().map(|target| match self.taken(target, kind, Meaning::VALUE, &mut Vec::new()) {
            Resolution::External => Ty::Outside(self.origin()),
            found => self.type_of(found),
        });
        self.per_build(types.collect())
    }

    /// What an entry of an export clause stands for.
    pub(crate) fn ecma_exported(&self, export: ExportId) -> Resolution {
        self.each_meaning(Usage::Either, |meaning| match &self.facts.exports[export].target {
            ExportTarget::Local(name) => self.module_name(self.file, self.facts.name(*name), meaning, &mut Vec::new()),
            ExportTarget::Own(decl) if self.facts.decls[*decl].meaning.overlaps(meaning) => self.declared(*decl),
            ExportTarget::Own(_) => Resolution::Unresolved(Reason::UnknownName),
            ExportTarget::Open => Resolution::Unresolved(Reason::Unsupported),
            ExportTarget::From { from, imported } => {
                self.passed_on(self.file, from, self.facts.name(*imported), meaning, &mut Vec::new())
            }
            ExportTarget::Namespace { from } => self.namespace(self.file, from),
            ExportTarget::Star { .. } => Resolution::NotAReference,
        })
    }

    /// What the declarations in each `declare module` add to.
    pub(super) fn additions(&self) -> Box<[(DeclId, Addition)]> {
        if self.facts.additions.is_empty() {
            return Box::default();
        }
        let modules: HashedMap<_, _> = self.facts.additions.iter().map(|(import, path)| (*path, *import)).collect();
        let decls = self.facts.decls.iter().inspect(|_| count(Work::PartsCompared, 1));
        let added = decls.filter(|(_, decl)| !decl.flags.has(Flags::MEMBER)).filter_map(|(id, decl)| {
            let import = modules.get(&decl.container)?;
            Some((id, self.addition(&self.facts.imports[*import].from, decl)))
        });
        added.collect()
    }

    /// The module that `export * as name from` hands out. A name for another one in each build is not followed.
    fn namespace(&self, file: FileId, from: &str) -> Resolution {
        let lead = self.ecma_lead(file, from, Loading::Clause);
        match lead.others {
            Some(_) => Resolution::Ambiguous(Reason::BuildVariants),
            None => lead.target.module(),
        }
    }

    fn addition(&self, module: &str, decl: &Decl) -> Addition {
        let module = match self.ecma_lead(self.file, module, Loading::Clause) {
            Lead { others: Some(_), .. } => return Addition::Open,
            Lead { target: EcmaTarget::Outside | EcmaTarget::Data(_), .. } => return Addition::Outside,
            Lead { target: EcmaTarget::Foreign(_) | EcmaTarget::Missing, .. } => return Addition::Open,
            Lead { target, .. } => target,
        };
        let name = self.facts.name(decl.name);
        let mut found = decl.meaning.each().map(|meaning| self.export_of(module, name, meaning, &mut Vec::new()));
        match found.find(|each| *each != Resolution::Unresolved(Reason::UnknownName)) {
            Some(Resolution::Target(symbol)) => Addition::To(symbol),
            Some(_) => Addition::Open,
            None => Addition::New,
        }
    }

    fn export_of(&self, target: EcmaTarget, name: Name, meaning: Meaning, seen: &mut Seen) -> Resolution {
        match target {
            EcmaTarget::File(file) => {
                let found = self.exported(file, name, meaning, seen);
                found.unwrap_or(Resolution::Unresolved(Reason::UnknownName))
            }
            other => other.module(),
        }
    }

    /// What a module takes from another one to export it.
    fn passed_on(&self, file: FileId, from: &str, name: Name, meaning: Meaning, seen: &mut Seen) -> Resolution {
        let is_whole = name == Name::new(WHOLE);
        let kind = if is_whole { ImportKind::Whole } else { ImportKind::Named(name) };
        // Only `module.exports = require("./other")` takes the one value of a module.
        self.imported(file, from, if is_whole { Loading::Require } else { Loading::Clause }, kind, meaning, seen)
    }

    /// A name of the one value that a module exports in place of names: a property of it, or the value itself for
    /// `default`. Every compiler option under which the import is no mistake reads it like that.
    fn of_whole(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Option<Resolution> {
        let whole = Name::new(WHOLE);
        if name == Name::new("default") {
            return self.exported(file, whole, meaning, seen);
        }
        let value = self.exported(file, whole, Meaning::VALUE, seen)?;
        Some(
            self.bounded(Resolution::Unresolved(Reason::TooFar), || {
                self.member_of(&self.type_of(value), name, meaning)
            }),
        )
    }

    /// The type of `require("./other")` and of `import("./other")`.
    pub(super) fn loaded(&self, at: Written<'g>, import: ImportId) -> Ty<'g> {
        let (from, by_require) = at.load(import);
        let lead = self.ecma_lead(at.file(), from, if by_require { Loading::Require } else { Loading::Call });
        let ty = self.versions(&lead, if by_require { ImportKind::Whole } else { ImportKind::Namespace });
        if by_require {
            ty
        } else {
            Ty::Promised(std::rc::Rc::new(ty))
        }
    }

    /// What a file exports under a name, or nothing.
    fn exported(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Option<Resolution> {
        let asked = Given { module: file, name };
        // The file itself says most names, and whoever reads its clause notes that.
        if self.modules.passes(file).source(name).is_none() {
            let mut clauses = self.reader.export(file, name).peekable();
            if clauses.peek().is_some() {
                return self.by_clauses(asked, clauses, meaning, seen);
            }
        }
        let mut found = None;
        for end in self.ends(asked).places.iter() {
            let next = match end {
                End::Clause(at) => self.by_clauses(*at, self.reader.export(at.module, at.name), meaning, seen),
                End::Nobody(rest) => match rest.taken {
                    // `module.exports = require("./other")`, where nothing stands for the whole module.
                    Some(taken) if taken.name == Name::new(WHOLE) => Some(EcmaTarget::File(taken.module).module()),
                    taken => self.by_value(taken.unwrap_or(asked), rest, meaning, seen),
                },
                End::Versions(at, stars) => self.by_versions(*at, stars, meaning, seen),
            };
            found = either(found, next);
            if found == Some(Resolution::Ambiguous(Reason::SeveralMembers)) {
                break;
            }
        }
        found
    }

    /// Where a name comes from that a module passes on.
    fn ends(&self, asked: Given) -> Ends {
        let find = || self.modules.passed().ends(self.modules, asked);
        self.given.borrow_mut().entry(asked).or_insert_with(find).clone()
    }

    /// What the clauses of a module for a name stand for.
    fn by_clauses(
        &self,
        at: Given,
        clauses: impl Iterator<Item = &'g ExportRow>,
        meaning: Meaning,
        seen: &mut Seen,
    ) -> Option<Resolution> {
        if let Err(found) = enter(seen, at, Look::Clauses) {
            return found;
        }
        let file = at.module;
        let (mut found, mut is_own) = (None, true);
        for clause in clauses {
            is_own &= matches!(clause, ExportRow::Own(..));
            let next = match clause {
                ExportRow::Local(name) => self.module_name(file, *name, meaning, seen),
                ExportRow::Own(stable, meant) if meant.overlaps(meaning) => {
                    Resolution::Target(Symbol { file, stable: *stable })
                }
                ExportRow::Own(..) => Resolution::Unresolved(Reason::UnknownName),
                ExportRow::Open => Resolution::Unresolved(Reason::Unsupported),
                ExportRow::From(from, name) => self.passed_on(file, from, *name, meaning, seen),
                ExportRow::Namespace(from) => self.namespace(file, from),
            };
            // Each overload of a function is exported. But of `exports.name = one` and `exports.name = other` nobody knows
            // which one counts.
            let is_known = matches!(found, Some(Resolution::Target(_)));
            found = if is_own && is_known { found } else { either(found, Some(next)) };
        }
        found
    }

    /// What a name is behind the stars of a module that lead every build to a module of its own.
    fn by_versions(
        &self,
        at: Given,
        stars: &[Box<[Option<FileId>]>],
        meaning: Meaning,
        seen: &mut Seen,
    ) -> Option<Resolution> {
        if let Err(found) = enter(seen, at, Look::Versions) {
            return found;
        }
        let missing = Resolution::Unresolved(Reason::NoSuchMember);
        let mut found = None;
        for modules in stars {
            let each = modules.iter().map(|module| match module {
                Some(module) => self.exported(*module, at.name, meaning, &mut seen.clone()).unwrap_or(missing),
                // The name could come from there.
                None => Resolution::Unresolved(Reason::IncompleteUnit),
            });
            found = either(found, Some(self.each_version(each)).filter(|found| *found != missing));
        }
        found
    }

    /// What a name without a clause can still be: a name of the value that the module exports.
    fn by_value(&self, at: Given, rest: &Rest, meaning: Meaning, seen: &mut Seen) -> Option<Resolution> {
        if rest.is_open {
            return Some(Resolution::Unresolved(Reason::IncompleteUnit));
        }
        let name = at.name;
        if name == Name::new(WHOLE) {
            return None;
        }
        if let Err(found) = enter(seen, at, Look::Value) {
            return found;
        }
        // `module.exports = { ...other }`
        for &file in &rest.spreading {
            let object = TypeKey::new(self.unit_of(file)?, file, EXPORTS_PATH);
            let member = self.of_bases(object, |key| key, name, meaning, &mut Vec::new(), seen);
            if member != Resolution::Unresolved(Reason::NoSuchMember) {
                return Some(member);
            }
        }
        self.of_whole(at.module, name, meaning, seen)
    }

    /// The names that the file takes from one module each, and the modules of which it passes on all names.
    pub(crate) fn ecma_passes(&self) -> Passes {
        let facts = self.facts;
        let mut passes = Passes { spreads: facts.bases.iter().any(|base| base.of == EXPORTS_PATH), ..Passes::NOTHING };
        if facts.exports.len() == 0 {
            return passes;
        }
        let mut bound = HashedMap::default();
        for (id, import) in facts.imports.iter().filter(|(_, import)| facts.scopes[import.scope].parent.is_none()) {
            if let Some(local) = import.local {
                bound.entry(facts.name(local)).or_insert(id);
            }
        }
        let is_whole = |name: Name| name == Name::new(WHOLE);
        let module_of = |target| if let EcmaTarget::File(module) = target { Some(module) } else { None };
        for (_, export) in facts.exports.iter() {
            let (lead, from) = match &export.target {
                ExportTarget::Star { from } => {
                    let lead = self.ecma_lead(self.file, from, Loading::Clause);
                    match module_of(lead.target) {
                        _ if lead.others.is_some() => passes.versions.push(lead.each().map(module_of).collect()),
                        Some(module) => passes.all_of.push(module),
                        None => passes.is_open = true,
                    }
                    continue;
                }
                ExportTarget::From { from, imported } => {
                    let name = facts.name(*imported);
                    let loading = if is_whole(name) { Loading::Require } else { Loading::Clause };
                    (self.ecma_lead(self.file, from, loading), name)
                }
                ExportTarget::Local(name) => {
                    let Some(id) = bound.get(&facts.name(*name)) else { continue };
                    let import = &facts.imports[*id];
                    let name = match import.kind {
                        _ if import.is_rebound => continue,
                        ImportKind::Named(name) => facts.name(name),
                        ImportKind::Default => Name::new("default"),
                        ImportKind::Whole => Name::new(WHOLE),
                        _ => continue,
                    };
                    let loading = Loading::of(import.kind.shared(facts), import.by_require);
                    (self.ecma_lead(self.file, &import.from, loading), name)
                }
                _ => continue,
            };
            // Where builds differ, only a lookup tells what the name is in each of them.
            let module = module_of(lead.target).filter(|_| lead.others.is_none());
            if let Some((module, name)) = module.zip(export.name) {
                passes.names.push((facts.name(name), Given { module, name: from }));
            }
        }
        if !passes.names.is_empty() {
            // Only a lookup by meaning tells which of two things a name is.
            let mut clauses = HashedMap::<Name, u32>::default();
            for name in facts.exports.iter().filter_map(|(_, export)| export.name) {
                *clauses.entry(facts.name(name)).or_default() += 1;
            }
            passes.names.retain(|(name, _)| clauses[name] == 1);
            passes.names.sort_unstable_by_key(|(name, _)| *name);
        }
        passes
    }

    /// A bare name at the top of any file.
    pub(crate) fn ecma_outer(&self, file: FileId, name: Name, usage: Usage) -> Resolution {
        self.each_meaning(usage, |meaning| self.module_name(file, name, meaning, &mut Vec::new()))
    }

    fn module_name(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Resolution {
        if let Some(unit) = self.unit_of(file) {
            let own = self.reader.names(unit, meaning, name);
            if let Some(found) = self.meant(&own.found) {
                return found;
            }
            if let Some(import) = self.reader.binding(unit, name) {
                let loading = Loading::of(import.kind, import.by_require);
                return self.imported(file, &import.from, loading, import.kind, meaning, seen);
            }
            if own.is_open {
                return Resolution::Unresolved(Reason::Unsupported);
            }
        }
        self.global_name(name, meaning)
    }

    pub(crate) fn ecma_global(&self, name: Name, usage: Usage) -> Resolution {
        self.each_meaning(usage, |meaning| self.global_name(name, meaning))
    }

    /// A name that no module declares: one of a script file, which every file sees, or of the platform. Which of several
    /// scripts belongs to the program of a file is written in configuration that nothing here reads.
    fn global_name(&self, name: Name, meaning: Meaning) -> Resolution {
        let Candidates { found, is_open } = self.reader.names(UnitId::global(), meaning, name);
        if found.iter().any(|each| each.symbol.file != found[0].symbol.file) {
            return Resolution::Ambiguous(Reason::SeveralMembers);
        }
        self.meant(&found).unwrap_or_else(|| {
            // Only a project that was read as a whole proves that the platform declares the name.
            if is_open {
                Resolution::Unresolved(Reason::Unsupported)
            } else if self.reader.has_unread(&self.reader.rules().root) {
                Resolution::Unresolved(Reason::IncompleteUnit)
            } else {
                Resolution::External
            }
        })
    }

    /// Several files can add to one thing. The first of them stands for all.
    fn meant(&self, found: &[Found]) -> Option<Resolution> {
        found.first().map(|first| self.found(first))
    }

    /// The property that a key in a literal of the type of a term names.
    pub(crate) fn ecma_key(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        let each = &self.facts.uses[id];
        let expected = self.seen_from(each.scope, self.eval_value(self.own(of)));
        self.ecma_member(&expected, name, each.usage)
    }

    pub(crate) fn ecma_member(&self, receiver: &Ty<'g>, name: Name, usage: Usage) -> Resolution {
        self.each_meaning(usage, |meaning| self.member_of(receiver, name, meaning))
    }

    fn member_of(&self, receiver: &Ty<'g>, name: Name, meaning: Meaning) -> Resolution {
        let member = |key, members: fn(TypeKey) -> TypeKey| {
            self.inherited(key, members, name, meaning, &mut Vec::new(), &mut Vec::new())
        };
        match receiver {
            Ty::Module(Module::File(file)) => self.export_of(EcmaTarget::File(*file), name, meaning, &mut Vec::new()),
            Ty::PerBuild(types) => self.each_version(types.iter().map(|ty| self.member_of(ty, name, meaning))),
            Ty::Module(Module::Globals) => self.global_name(name, meaning),
            Ty::TypeName(ty) => match ty.as_ref() {
                Ty::Named { key, .. } | Ty::Inline(key) => member(*key, TypeKey::of_name),
                ty if ty.is_of_platform() => Resolution::External,
                _ => Resolution::Unresolved(Reason::UnknownReceiver),
            },
            // Besides what every function has, there are the names that a namespace adds to it.
            Ty::Function(at, _, Some(path)) => match self.type_key(at.file(), *path) {
                Some(key) => match member(key, TypeKey::of_name) {
                    Resolution::Unresolved(Reason::NoSuchMember) => Resolution::External,
                    found => found,
                },
                None => Resolution::Unresolved(Reason::UnknownReceiver),
            },
            // The value of an enum is a number or a string.
            Ty::Named { kind: DeclKind::Enum, .. } => Resolution::External,
            Ty::Named { key, .. } | Ty::Inline(key) => member(*key, |key| key),
            ty if ty.is_of_platform() => Resolution::External,
            _ => Resolution::Unresolved(Reason::UnknownReceiver),
        }
    }

    /// A member of the type itself, or else of what it extends. `members` picks the side of each type, and `modules` are
    /// those that a lookup has gone through on its way here.
    fn inherited(
        &self,
        key: TypeKey,
        members: fn(TypeKey) -> TypeKey,
        name: Name,
        meaning: Meaning,
        seen: &mut Vec<TypeKey>,
        modules: &mut Seen,
    ) -> Resolution {
        let missing = Resolution::Unresolved(Reason::NoSuchMember);
        if seen.contains(&key) {
            return missing;
        }
        if seen.len() >= MAX_STEPS as usize {
            return Resolution::Unresolved(Reason::TooFar);
        }
        seen.push(key);
        let own = self.reader.members(members(key), meaning, name);
        if let Some(found) = self.meant(&own.found) {
            return found;
        }
        if own.is_open {
            return Resolution::Unresolved(Reason::Unsupported);
        }
        self.of_bases(key, members, name, meaning, seen, modules)
    }

    /// A member of what a type extends or joins, or of what an object literal spreads.
    fn of_bases(
        &self,
        key: TypeKey,
        members: fn(TypeKey) -> TypeKey,
        name: Name,
        meaning: Meaning,
        seen: &mut Vec<TypeKey>,
        modules: &mut Seen,
    ) -> Resolution {
        let missing = Resolution::Unresolved(Reason::NoSuchMember);
        let mut open = missing;
        let mut joined = Vec::new();
        for base in self.bases(key).into_iter().filter(gives_members) {
            let ty = match self.eval_value(base.written) {
                // A value of the type `new () => Type`.
                Ty::Function(place, id, _) if members(key) == key => self.results(place, id),
                ty => ty,
            };
            let found = match ty {
                Ty::Named { key, .. } | Ty::Inline(key) => self.inherited(key, members, name, meaning, seen, modules),
                Ty::Module(Module::File(file)) => self.exported(file, name, meaning, modules).unwrap_or(missing),
                ty if ty.is_of_platform() => Resolution::External,
                _ => Resolution::Unresolved(Reason::UnknownReceiver),
            };
            match found {
                // A member of `A & B` is that of every part which has it.
                Resolution::Target(symbol) if base.kind == BaseKind::Joins => joined.push(symbol),
                Resolution::Several(set) if base.kind == BaseKind::Joins => {
                    joined.extend(self.sets.borrow()[set as usize].symbols.iter().copied());
                }
                Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_) => return found,
                _ if found != missing => open = found,
                _ => {}
            }
        }
        // A part that nobody knows can have the member as well.
        if joined.is_empty() || !matches!(open, Resolution::External) && open != missing {
            return open;
        }
        self.several(joined.into_iter(), None).unwrap_or(open)
    }

    /// What `await` gives for a value of the type.
    pub(super) fn awaited(&self, ty: Ty<'g>) -> Ty<'g> {
        self.held(&ty, &mut Vec::new()).unwrap_or(ty)
    }

    /// What a promise holds, also one that a type extends or joins. Nothing for a type that is no promise.
    fn held(&self, ty: &Ty<'g>, seen: &mut Vec<TypeKey>) -> Option<Ty<'g>> {
        let key = match ty {
            Ty::Named { key, .. } | Ty::Inline(key) => *key,
            Ty::Promised(held) => return Some(held.as_ref().clone()),
            Ty::Outside(Origin::Carrier) | Ty::Unknown => return Some(Ty::Unknown),
            _ => return None,
        };
        if seen.contains(&key) || seen.len() >= MAX_STEPS as usize {
            return None;
        }
        seen.push(key);
        for base in self.bases(key).into_iter().filter(gives_members) {
            let held = match self.eval_value(base.written) {
                // A class from outside can be a promise.
                Ty::Outside(_) => Some(Ty::Unknown),
                base => self.held(&base, seen),
            };
            if held.is_some() {
                return held;
            }
        }
        let then = self.reader.members(key, Meaning::VALUE, Name::new("then"));
        (then.is_open || !then.found.is_empty()).then_some(Ty::Unknown)
    }

    /// What is known about a name that the platform or a package declares.
    pub(crate) fn ecma_outside(&self, at: Written<'g>, id: UseId, receiver: Option<&Ty<'g>>) -> Ty<'g> {
        let name = at.name(id);
        // The key of a literal is no name of the platform, whatever it spells.
        let is_key = || at.is_own() && self.facts.uses[id].place != Place::Bare;
        let is_free =
            || !is_key() && self.unit_of(at.file()).is_some_and(|unit| self.reader.binding(unit, name.name).is_none());
        if name.of.is_none() && GLOBAL_OBJECTS.contains(&name.name) && is_free() {
            return Ty::Module(Module::Globals);
        }
        // Typed code gives an outside name no other value, so nobody there has to ask which import binds the name.
        if self.facts.is_untyped && (name.of.is_some() || is_free()) && self.is_given(name.name) {
            return Ty::Unknown;
        }
        Ty::Outside(match receiver {
            // An outside member can hand out what its receiver holds: `stores.pop()`.
            Some(receiver) if receiver.touches_project() => Origin::Carrier,
            // Whatever a number or a string gives back is one as well, or a list of them.
            Some(Ty::Plain) => Origin::Open,
            _ => self.origin(),
        })
    }

    pub(crate) fn ecma_outside_applied(&self, base: Written<'g>, args: &[Ty<'g>]) -> Ty<'g> {
        let Term::Name(id) = base.term() else { return Ty::Outside(Origin::Carrier) };
        match base.name(id) {
            name if name.of.is_none() => self.ecma_applied(base.file(), name.name, args),
            _ => Ty::Unknown,
        }
    }

    /// What applying an outside generic type to types of the project gives: `Promise<T>` and the array types are
    /// understood, and a class of the platform has members of its own. Everything else can pass on members of its
    /// arguments, so nothing is known: `Pick<T, K>`, or a type from a package.
    fn ecma_applied(&self, file: FileId, name: Name, args: &[Ty<'g>]) -> Ty<'g> {
        let is = |names: &[&str]| is_one_of(name, names);
        let is_imported = self.unit_of(file).is_none_or(|unit| self.reader.binding(unit, name).is_some());
        if is_imported || is(&PASS_ON) {
            return Ty::Unknown;
        }
        let first = args.first().cloned().unwrap_or(Ty::Unknown);
        if is(&PROMISES) {
            Ty::Promised(std::rc::Rc::new(first))
        } else if is(&SEQUENCES) {
            Ty::Sequence(std::rc::Rc::new(first))
        } else if is(&SAME_MEMBERS) {
            first.as_written()
        } else {
            Ty::Outside(Origin::Carrier)
        }
    }
}

/// Whether a type has the members of the base.
fn gives_members(base: &FoundBase) -> bool {
    matches!(base.kind, BaseKind::Extends | BaseKind::Joins)
}
