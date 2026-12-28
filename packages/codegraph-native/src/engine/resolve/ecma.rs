//! ECMAScript's rules for names, exports and members.
//!
//! Every lookup asks for one meaning, so a type never answers for a value of the same name.

use std::sync::LazyLock;

use super::ecma_modules::{is_unread, EcmaTarget, Loading};
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::{BaseKind, Bound, DeclKind, ExportId, ImportKind, NameId, NameShape, EXPORTS_PATH, WHOLE};
use crate::engine::name::HashedSet;
use crate::engine::tables::{Candidates, Clause, End, ExportRow, FoundBase, Given, Rest, Stars};

/// The names that platforms use for the object that holds all global names.
pub(crate) static GLOBAL_OBJECTS: LazyLock<HashedSet<Name>> =
    LazyLock::new(|| ["globalThis", "window", "self", "global"].map(Name::new).into_iter().collect());

/// The names that `export *` leaves out.
static KEPT: LazyLock<HashedSet<Name>> = LazyLock::new(|| HashedSet::from_iter([Name::new("default")]));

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
    pub(crate) fn ecma_import(&self, at: Written, import: ImportId, usage: Usage) -> Resolution {
        if at.is_own() && self.facts.imports[import].is_rebound {
            return Resolution::Ambiguous(Reason::SeveralMembers);
        }
        let (from, kind, by_require) = at.import(import);
        let loading = Loading::of(kind, by_require);
        self.each_meaning(usage, |meaning| self.imported(at.file(), from, loading, kind, meaning, &mut Vec::new()))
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
        self.each_build(results.filter(|found| !found.is_missing()))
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
            ImportKind::Star | ImportKind::Effect | ImportKind::Around => Resolution::NotAReference,
        }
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

    /// The module that `export * as name from` hands out.
    fn namespace(&self, file: FileId, from: &str) -> Resolution {
        self.each_version(self.ecma_lead(file, from, Loading::Clause).each().map(EcmaTarget::module))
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
        Some(self.bounded(Resolution::Unresolved(Reason::TooFar), || {
            self.member_of(&self.type_of(value), name, meaning, seen)
        }))
    }

    /// The type of `require("./other")` and of `import("./other")`, or the module that `declare module "./other"` names.
    pub(super) fn loaded(&self, at: Written<'g>, import: ImportId) -> Ty<'g> {
        let (from, kind, by_require) = at.import(import);
        let loading = Loading::of(kind, by_require);
        let lead = self.ecma_lead(at.file(), from, loading);
        let kind = if by_require { ImportKind::Whole } else { ImportKind::Namespace };
        let types = lead.each().map(|target| match self.taken(target, kind, Meaning::VALUE, &mut Vec::new()) {
            Resolution::External if is_unread(from) => Ty::Outside(Origin::Unread),
            Resolution::External => Ty::Outside(self.origin()),
            found => self.type_of(found),
        });
        let ty = self.per_build(types.collect());
        if loading == Loading::Call {
            Ty::Promised(std::rc::Rc::new(ty))
        } else {
            ty
        }
    }

    /// What a file exports under a name, or nothing.
    fn exported(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Option<Resolution> {
        let asked = Given { module: file, name };
        let Some(ends) = self.reader.ends(asked) else {
            return self.by_clauses(asked, self.reader.export(file, name), meaning, seen);
        };
        let mut found = None;
        for end in ends.places.iter() {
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
        let (mut found, mut is_own, open) = (None, true, Resolution::Unresolved(Reason::Unsupported));
        for clause in clauses {
            is_own &= matches!(clause, ExportRow::Own(..));
            let next = match clause {
                // A block elsewhere can give what the module declares this meaning as well.
                ExportRow::Local(name) => match self.module_name(file, *name, meaning, seen) {
                    Resolution::External if self.reader.adding(*name).next().is_some() => open,
                    found => found,
                },
                ExportRow::Own(stable, meant) if meant.overlaps(meaning) => {
                    Resolution::Target(Symbol { file, stable: *stable })
                }
                ExportRow::Own(..) => Resolution::Unresolved(Reason::UnknownName),
                ExportRow::Open => open,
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
            let object = ThingKey::new(self.unit_of(file)?, file, EXPORTS_PATH);
            let member = self.of_bases([(object, None)].into_iter(), |key| key, name, meaning, &mut Vec::new(), seen);
            if member != Resolution::Unresolved(Reason::NoSuchMember) {
                return Some(member);
            }
        }
        self.of_whole(at.module, name, meaning, seen)
    }

    /// What the file says of each name that it exports, and the modules of which it passes on all names.
    pub(crate) fn ecma_passes(&self) -> Passes {
        let facts = self.facts;
        let spreads = facts.bases.iter().any(|base| base.of == EXPORTS_PATH);
        let mut stars = Stars { spreads, kept: Some(&KEPT), ..Stars::NONE };
        let mut clauses = Vec::with_capacity(facts.exports.len());
        if facts.exports.len() == 0 {
            return Passes::new(clauses, stars);
        }
        let mut bound = HashedMap::default();
        for (id, import) in facts.imports.iter().filter(|(id, _)| facts.is_found_by_name(*id)) {
            if let Some(local) = import.local {
                bound.entry(facts.name(local)).or_insert(id);
            }
        }
        let whole = Name::new(WHOLE);
        let module_of = |target| if let EcmaTarget::File(module) = target { Some(module) } else { None };
        let taken = |target: &ExportTarget| {
            let (lead, name) = match target {
                ExportTarget::From { from, imported } => {
                    let name = facts.name(*imported);
                    let loading = if name == whole { Loading::Require } else { Loading::Clause };
                    (self.ecma_lead(self.file, from, loading), name)
                }
                ExportTarget::Local(name) => {
                    let import = &facts.imports[*bound.get(&facts.name(*name))?];
                    let name = match import.kind {
                        _ if import.is_rebound => return None,
                        ImportKind::Named(name) => facts.name(name),
                        ImportKind::Default => Name::new("default"),
                        ImportKind::Whole => whole,
                        _ => return None,
                    };
                    let loading = Loading::of(import.kind.shared(facts), import.by_require);
                    (self.ecma_lead(self.file, &import.from, loading), name)
                }
                _ => return None,
            };
            // Where builds differ, only a lookup tells what the name is in each of them.
            let module = module_of(lead.target).filter(|_| lead.others.is_none())?;
            Some(Given { module, name })
        };
        // An import can give the value another name, or the same one once more: `const name = require("./module").name`.
        let is_apart = |local: &NameId| {
            let import = bound.get(&facts.name(*local)).map(|id| &facts.imports[*id]);
            import.is_some_and(|import| import.imported_span != import.local_span)
        };
        let mut kept = Vec::new();
        for (_, export) in facts.exports.iter() {
            if let ExportTarget::Star { from } = &export.target {
                let lead = self.ecma_lead(self.file, from, Loading::Clause);
                match module_of(lead.target) {
                    _ if lead.others.is_some() => stars.versions.push(lead.each().map(module_of).collect()),
                    Some(module) => stars.all_of.push(module),
                    None => stars.is_open = true,
                }
            } else if let Some(name) = export.name {
                let is_kept = export.is_kept || matches!(&export.target, ExportTarget::Local(local) if is_apart(local));
                kept.extend(is_kept.then(|| facts.name(name)));
                clauses.push((facts.name(name), taken(&export.target).map_or(Clause::Own, Clause::Taken)));
            }
        }
        kept.sort_unstable();
        let mut passes = Passes::new(clauses, stars);
        passes.kept = kept;
        passes
    }

    /// A bare name at the top of any file.
    pub(crate) fn ecma_outer(&self, file: FileId, name: Name, usage: Usage) -> Resolution {
        self.each_meaning(usage, |meaning| self.module_name(file, name, meaning, &mut Vec::new()))
    }

    fn module_name(&self, file: FileId, name: Name, meaning: Meaning, seen: &mut Seen) -> Resolution {
        if let Some(unit) = self.unit_of(file) {
            let own = self.reader.names(unit, meaning, name);
            if let Some(found) = self.thing(&own.found, Reason::SeveralMembers) {
                return found;
            }
            if let Some(import) = self.reader.bindings(unit, name).next() {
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
        self.thing(&found, Reason::SeveralMembers).unwrap_or_else(|| {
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

    /// The property that a key in a literal of the type of a term names.
    pub(crate) fn ecma_key(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        let each = &self.facts.uses[id];
        let expected = self.seen_from(each.scope, self.eval_value(self.own(of)));
        self.ecma_member(&expected, name, each.usage)
    }

    pub(crate) fn ecma_member(&self, receiver: &Ty<'g>, name: Name, usage: Usage) -> Resolution {
        self.each_meaning(usage, |meaning| self.member_of(receiver, name, meaning, &mut Vec::new()))
    }

    /// `modules` are those that a lookup has gone through on its way here.
    fn member_of(&self, receiver: &Ty<'g>, name: Name, meaning: Meaning, modules: &mut Seen) -> Resolution {
        let mut member = |ty: &Ty<'g>, members: fn(ThingKey) -> ThingKey| {
            self.inherited(ty, members, name, meaning, &mut Vec::new(), modules)
        };
        match receiver {
            Ty::Module(Module::File(file)) => self.export_of(EcmaTarget::File(*file), name, meaning, modules),
            Ty::PerBuild(types) => {
                self.each_version(types.iter().map(|ty| self.member_of(ty, name, meaning, &mut modules.clone())))
            }
            Ty::Module(Module::Globals) => self.global_name(name, meaning),
            Ty::TypeName(ty) => match ty.as_ref() {
                ty @ (Ty::Named { .. } | Ty::Inline(..)) => member(ty, ThingKey::of_name),
                ty if ty.is_of_platform() => Resolution::External,
                _ => Resolution::Unresolved(Reason::UnknownReceiver),
            },
            // Besides what every function has, there are the names that a namespace adds to it.
            Ty::Function(at, _, Some(path)) => match self.type_at(at.file(), *path) {
                Some(ty) => match member(&ty, ThingKey::of_name) {
                    Resolution::Unresolved(Reason::NoSuchMember) => Resolution::External,
                    found => found,
                },
                None => Resolution::Unresolved(Reason::UnknownReceiver),
            },
            // The value of an enum is a number or a string.
            Ty::Named { kind: DeclKind::Enum, .. } => Resolution::External,
            Ty::Named { .. } | Ty::Inline(..) => member(receiver, |key| key),
            ty if ty.is_of_platform() => Resolution::External,
            _ => Resolution::Unresolved(Reason::UnknownReceiver),
        }
    }

    /// A member of the type itself, wherever its parts stand, or else of what they extend. `members` picks the side of
    /// each type.
    fn inherited(
        &self,
        ty: &Ty<'g>,
        members: fn(ThingKey) -> ThingKey,
        name: Name,
        meaning: Meaning,
        seen: &mut Vec<ThingKey>,
        modules: &mut Seen,
    ) -> Resolution {
        let missing = Resolution::Unresolved(Reason::NoSuchMember);
        let Some((key, symbol)) = ty.thing().filter(|(key, _)| !seen.contains(key)) else { return missing };
        if seen.len() >= MAX_STEPS as usize {
            return Resolution::Unresolved(Reason::TooFar);
        }
        seen.push(key);
        let own = |(key, owner): &Part| {
            let Candidates { found, is_open } = self.reader.members(members(*key), meaning, name);
            if !found.iter().all(|each| self.is_part_of(*owner, each.symbol.file)) {
                return Some(self.at_most(found.iter().map(|each| each.symbol), Reason::SeveralMembers));
            }
            let unknown = is_open.then_some(Resolution::Unresolved(Reason::Unsupported));
            self.thing(&found, Reason::SeveralMembers).or(unknown)
        };
        let body = (key, symbol.map(|symbol| symbol.file));
        if let Some(found) = own(&body) {
            return found;
        }
        let Some(blocks) = self.blocks_of(ty) else { return Resolution::Unresolved(Reason::TooFar) };
        if let Some(found) = blocks.each.iter().find_map(own) {
            return found;
        }
        if blocks.unknown.iter().any(|block| own(block).is_some()) {
            return Resolution::Ambiguous(Reason::SeveralMembers);
        }
        let parts = std::iter::once(body).chain(blocks.each);
        self.of_bases(parts, members, name, meaning, seen, modules)
    }

    /// A member of what the parts of a type extend or join, or of what an object literal spreads.
    fn of_bases(
        &self,
        parts: impl Iterator<Item = Part>,
        members: fn(ThingKey) -> ThingKey,
        name: Name,
        meaning: Meaning,
        seen: &mut Vec<ThingKey>,
        modules: &mut Seen,
    ) -> Resolution {
        let missing = Resolution::Unresolved(Reason::NoSuchMember);
        let of_package = Resolution::Ambiguous(Reason::UnknownReceiver);
        // The more a part leaves open, the more it counts, and most if nobody knows what it is.
        let known = [missing, Resolution::External, of_package];
        let weight = |found| known.iter().position(|each| *each == found).unwrap_or(known.len());
        let is_of_values = members(ThingKey(0)) == ThingKey(0);
        // Inside of a block its own name stands for the whole type.
        let gives = |base: &FoundBase<'g>| gives_members(base) || base.kind == BaseKind::Adds && self.is_there(base);
        let mut open = missing;
        let mut joined = Vec::new();
        let bases = parts.flat_map(|(part, owner)| self.bases(part).into_iter().map(move |base| (owner, base)));
        for (owner, base) in bases.filter(|(_, base)| gives(base)) {
            if !self.is_part_of(owner, base.written.file()) {
                return Resolution::Ambiguous(Reason::SeveralMembers);
            }
            let ty = match self.eval_value(base.written) {
                // A value of the type `new () => Type`.
                Ty::Function(place, id, _) if is_of_values => self.results(place, id),
                ty => ty,
            };
            let found = match ty {
                ty @ (Ty::Named { .. } | Ty::Inline(..)) => self.inherited(&ty, members, name, meaning, seen, modules),
                Ty::Module(Module::File(file)) => self.exported(file, name, meaning, modules).unwrap_or(missing),
                ty if ty.is_of_platform() => Resolution::External,
                // What a class extends is a class.
                Ty::Outside(_) if base.kind == BaseKind::Extends => Resolution::External,
                Ty::Outside(_) => of_package,
                _ => Resolution::Unresolved(Reason::UnknownReceiver),
            };
            match found {
                // A member of `A & B` is that of every part which has it.
                Resolution::Target(symbol) if base.kind == BaseKind::Joins => joined.push(Target::Declaration(symbol)),
                Resolution::Several(set) if base.kind == BaseKind::Joins => {
                    let Set { targets, rest } = self.sets.borrow()[set as usize].clone();
                    joined.extend(targets.iter().copied());
                    open = rest.filter(|rest| weight(*rest) > weight(open)).unwrap_or(open);
                }
                Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_) => return found,
                _ if weight(found) > weight(open) => open = found,
                _ => {}
            }
        }
        // A part that nobody knows can have the member as well.
        let rest = (weight(open) == known.len()).then_some(open);
        self.several(joined.into_iter(), rest).unwrap_or(open)
    }

    /// Whether there is something that a block adds to.
    fn is_there(&self, base: &FoundBase<'g>) -> bool {
        let Term::Name(id) = base.written.term() else { return false };
        let found = self.meaning(base.written, id);
        found != Resolution::NotAReference && !found.is_missing()
    }

    /// What `await` gives for a value of the type.
    pub(super) fn awaited(&self, ty: Ty<'g>) -> Ty<'g> {
        self.held(&ty, &mut Vec::new()).unwrap_or(ty)
    }

    /// What a promise holds, also one that a type extends or joins. Nothing for a type that is no promise.
    fn held(&self, ty: &Ty<'g>, seen: &mut Vec<ThingKey>) -> Option<Ty<'g>> {
        let key = match ty {
            Ty::Promised(held) => return Some(held.as_ref().clone()),
            Ty::Outside(Origin::Carrier | Origin::Unread) | Ty::Unknown => return Some(Ty::Unknown),
            ty => ty.thing()?.0,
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
        let (name, import) = (at.name(id), self.import_of(at, id));
        // The key of a literal is no name of the platform, whatever it spells.
        let is_key = at.is_own() && self.facts.uses[id].place != Place::Bare;
        let is_free = import.is_none() && !is_key;
        if name.of.is_none() && is_free && GLOBAL_OBJECTS.contains(&name.name) {
            return Ty::Module(Module::Globals);
        }
        // Typed code gives an outside name no other value.
        if self.facts.is_untyped && (name.of.is_some() || is_free) && self.reader.is_given(name.name) {
            return Ty::Unknown;
        }
        let of_receiver = || receiver.is_some_and(|receiver| self.is_unread(receiver, &mut Vec::new()));
        let is_unread = import.map_or_else(of_receiver, |(from, _)| is_unread(from));
        // A package is foreign itself, and so is a class of it. Whatever else it has can be a value that it was handed.
        let is_class = matches!(name.usage, Usage::Type | Usage::Qualifier);
        let is_named = matches!(import, Some((_, ImportKind::Named(name))) if name != Name::new("default"));
        Ty::Outside(match receiver {
            _ if is_unread && !is_class && (is_named || receiver.is_some()) => Origin::Handed,
            _ if is_unread => Origin::Unread,
            // An outside member can hand out what its receiver holds: `stores.pop()`.
            Some(receiver) if receiver.touches_project() => Origin::Carrier,
            // Whatever a number or a string gives back is one as well, or a list of them.
            Some(Ty::Plain) => Origin::Open,
            _ => self.origin(),
        })
    }

    /// Whether a type is something of a package, or extends or joins it in one step or several. Whoever calls a generic
    /// function can give it such a type as well.
    fn is_unread(&self, ty: &Ty<'g>, seen: &mut Vec<ThingKey>) -> bool {
        let Some((key, _)) = ty.thing() else {
            return matches!(ty, Ty::Outside(Origin::Unread | Origin::Handed) | Ty::Parameter { .. });
        };
        let is_new = !seen.contains(&key) && seen.len() < MAX_STEPS as usize;
        seen.push(key);
        let mut bases = self.bases(key).into_iter().filter(|base| is_new && gives_members(base));
        bases.any(|base| self.is_unread(&self.eval_value(base.written), seen))
    }

    /// The import that can bind a bare name, so that the platform does not have to declare it.
    fn import_of(&self, at: Written<'g>, id: UseId) -> Option<(&'g str, ImportKind<Name>)> {
        let name = at.name(id);
        let own = at.is_own().then(|| self.facts.uses[id].lexical);
        if let (Bound::Import(import), _) | (_, Some(Lexical::Import(import))) = (name.bound, own) {
            let (from, kind, _) = at.import(import);
            return Some((from, kind));
        }
        let unit = self.unit_of(at.file()).filter(|_| own.is_none() && name.of.is_none())?;
        self.reader.bindings(unit, name.name).next().map(|import| (&*import.from, import.kind))
    }

    /// What applying an outside generic type to types of the project gives: `Promise<T>` and the array types are
    /// understood, and a class of the platform has members of its own. Everything else can pass on members of its
    /// arguments, so nothing is known: `Pick<T, K>`, or a type from a package.
    pub(crate) fn ecma_applied(&self, at: Written<'g>, id: UseId, args: &[Ty<'g>]) -> Ty<'g> {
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
        let name = at.name(id);
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name.name);
        if name.of.is_some() || self.import_of(at, id).is_some() || is(&PASS_ON) {
            let is_foreign = |ty: &Ty| matches!(ty, Ty::Outside(_)) || !ty.touches_project();
            return if args.iter().all(is_foreign) { Ty::Outside(Origin::Handed) } else { Ty::Unknown };
        }
        let first = args.first().cloned().unwrap_or(Ty::Unknown);
        if is(&["Promise", "PromiseLike"]) {
            Ty::Promised(std::rc::Rc::new(first))
        } else if is(&["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable", "IterableIterator"]) {
            Ty::Sequence(std::rc::Rc::new(first))
        } else if is(&["Readonly", "Partial", "Required", "NonNullable"]) {
            first.as_written()
        } else {
            Ty::Outside(Origin::Unread)
        }
    }
}

/// Whether a type has the members of the base.
fn gives_members(base: &FoundBase) -> bool {
    matches!(base.kind, BaseKind::Extends | BaseKind::Joins)
}
