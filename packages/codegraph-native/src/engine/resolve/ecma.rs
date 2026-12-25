//! ECMAScript's rules for names, exports and members.
//!
//! Every lookup asks for one meaning, so a type never answers for a value of the same name.

use std::sync::LazyLock;

use super::ecma_modules::{EcmaTarget, Loading};
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{BaseKind, Decl, DeclKind, ExportId, ImportKind, EXPORTS_PATH, WHOLE};
use crate::engine::name::HashedSet;
use crate::engine::tables::{Candidates, ExportRow, FoundBase};

static GLOBAL_OBJECTS: LazyLock<HashedSet<Name>> =
    LazyLock::new(|| ["globalThis", "window", "self", "global"].map(Name::new).into_iter().collect());

/// Whether a platform uses the name for the object that holds all global names.
pub(crate) fn is_global_object(name: Name) -> bool {
    GLOBAL_OBJECTS.contains(&name)
}

/// The modules that a lookup went through, each with the name that was sought there.
type Seen = Vec<(FileId, Name)>;

impl<'g> Resolver<'g> {
    pub(crate) fn ecma_import(&self, import: ImportId, usage: Usage) -> Resolution {
        let each = &self.facts.imports[import];
        if each.is_rebound {
            return Resolution::Ambiguous(Reason::SeveralMembers);
        }
        let kind = each.kind.shared(self.facts);
        let loading = Loading::of(kind, each.by_require);
        let taken = |meaning| self.imported(self.file, &each.from, loading, kind, meaning, &mut Vec::new());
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

    /// What a name means in every build, from what it means in each. One that a module lacks means nothing there.
    fn each_version(&self, results: impl Iterator<Item = Resolution>) -> Resolution {
        let nothing = Resolution::Unresolved(Reason::NoSuchMember);
        let is_missing = |found| found == nothing || found == Resolution::Unresolved(Reason::UnknownName);
        self.each_build(results.map(|found| if is_missing(found) { nothing } else { found }))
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
            ImportKind::Star | ImportKind::Effect | ImportKind::Dynamic => Resolution::NotAReference,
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
                let found = found.or_else(|| self.of_whole(file, name, meaning, seen));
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
        if name == whole {
            return None;
        }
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

    /// What a file exports under a name, or nothing. `seen` ends a circle of files that export from each other; the way
    /// can lead through one file twice, under another name each time.
    fn exported(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Option<Resolution> {
        if seen.contains(&(file, name)) {
            return None;
        }
        if seen.len() >= MAX_STEPS as usize {
            return Some(Resolution::Unresolved(Reason::TooFar));
        }
        seen.push((file, name));
        let mut own = None;
        for row in self.reader.export(file, name) {
            let found = match row {
                ExportRow::Local(name) => self.module_name(file, *name, meaning, seen),
                ExportRow::Own(stable, meant) if meant.overlaps(meaning) => {
                    Resolution::Target(Symbol { file, stable: *stable })
                }
                ExportRow::Own(..) => Resolution::Unresolved(Reason::UnknownName),
                ExportRow::Open => Resolution::Unresolved(Reason::Unsupported),
                ExportRow::From(from, name) => self.passed_on(file, from, *name, meaning, seen),
                ExportRow::Namespace(from) => self.namespace(file, from),
            };
            // A type and a value can be exported under one name by two clauses.
            let is_known = matches!(own, Some(Resolution::Target(_) | Resolution::Several(_) | Resolution::Module(_)));
            own = if is_known { own } else { Some(found) };
        }
        // `export *` leaves out the default export, and a name of the file itself comes first.
        if own.is_some() || name == Name::new("default") {
            return own;
        }
        let behind = |target, seen: &mut Seen| match target {
            EcmaTarget::File(next) => self.exported(next, name, meaning, seen),
            // The name could come from there.
            _ => Some(Resolution::Unresolved(Reason::IncompleteUnit)),
        };
        let mut found = None;
        for from in self.reader.stars(file) {
            let lead = self.ecma_lead(file, from, Loading::Clause);
            let next = if lead.others.is_none() {
                behind(lead.target, seen)
            } else {
                let missing = Resolution::Unresolved(Reason::NoSuchMember);
                let each = lead.each().map(|target| behind(target, &mut seen.clone()).unwrap_or(missing));
                Some(self.each_version(each)).filter(|found| *found != missing)
            };
            match (found, next) {
                (Some(Resolution::Unresolved(_)) | None, Some(_)) => found = next,
                (Some(known), Some(next)) if known != next && !matches!(next, Resolution::Unresolved(_)) => {
                    return Some(Resolution::Ambiguous(Reason::SeveralMembers));
                }
                _ => {}
            }
        }
        // `module.exports = { ...other }`
        found.or_else(|| {
            let object = TypeKey::new(self.unit_of(file)?, file, EXPORTS_PATH);
            let member = self.of_bases(object, |key| key, name, meaning, &mut Vec::new(), seen);
            (member != Resolution::Unresolved(Reason::NoSuchMember)).then_some(member)
        })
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
        if name.of.is_none() && is_global_object(name.name) && is_free() {
            return Ty::Module(Module::Globals);
        }
        if (name.of.is_some() || is_free()) && self.is_given(name.name) {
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
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name);
        let is_imported = self.unit_of(file).is_none_or(|unit| self.reader.binding(unit, name).is_some());
        if is_imported || is(&PASS_ON) {
            return Ty::Unknown;
        }
        let first = args.first().cloned().unwrap_or(Ty::Unknown);
        if is(&["Promise", "PromiseLike"]) {
            Ty::Promised(std::rc::Rc::new(first))
        } else if is(&["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable", "IterableIterator"]) {
            Ty::Sequence(std::rc::Rc::new(first))
        } else if is(&["Readonly", "Partial", "Required", "NonNullable"]) {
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
