//! Python's rules for names between files.
//!
//! Whoever asks a module for a name gets what the name stands for when the module has run. An import that binds it leads on.
//! `from module import *` takes the names of a module that `__all__` lists, or all public ones, and stands for each name
//! that nothing after it binds.

use super::python_modules::PythonTarget;
use super::python_names::{BUILTINS, MODULE_NAMES};
use super::ty::{Module, Origin, Ty};
use super::*;
use crate::engine::facts::Standing;
use crate::engine::tables::ExportRow;

/// The names of modules that a lookup is in the middle of.
type Seen = Vec<(FileId, Name)>;

/// Whether `import *` takes a name from a module.
enum Listed {
    Yes,
    No,
    /// Some of the list is worked out by code.
    Perhaps,
    /// The module has no list.
    Never,
}

impl<'g> Resolver<'g> {
    /// Where an import leads. One that takes a module from a package leads to that module.
    pub(crate) fn python_target(&self, import: Option<ImportId>) -> Lead<ImportTarget> {
        let Some(import) = import.map(|import| &self.facts.imports[import]) else {
            return Lead::only(ImportTarget::Missing);
        };
        let module = self.python_lead(self.file, &import.from);
        let taken = match import.kind {
            ImportKind::Named(name) => self.python_taken(self.file, module, self.facts.name(name)),
            _ => None,
        };
        Lead::only(taken.unwrap_or(module).file())
    }

    /// The module that `from package import name` takes, if the package has nothing else of the name.
    fn python_taken(&self, file: FileId, package: PythonTarget, name: Name) -> Option<PythonTarget> {
        let child = self.python_child(package, name)?;
        // A package that takes a name from itself has not bound it yet.
        let own = match package {
            PythonTarget::File(own, _) if own != file => self.python_own(own, name, &mut Seen::new()),
            _ => None,
        };
        own.is_none_or(|own| own == child.module()).then_some(child)
    }

    /// The modules that an import binds which takes a name.
    pub(crate) fn python_holds(&self, import: ImportId) -> Vec<FileId> {
        let found = self.python_import(self.own(TermId::new(0)), import);
        let (targets, _) = self.parted(std::iter::once(found));
        let file = |target| if let Target::File(file) = target { Some(file) } else { None };
        targets.into_iter().filter_map(file).collect()
    }

    pub(crate) fn python_import(&self, at: Written, import: ImportId) -> Resolution {
        let (from, kind, _) = at.import(import);
        self.python_bound(at.file(), from, kind, &mut Seen::new())
    }

    fn python_bound(&self, file: FileId, from: &str, kind: ImportKind<Name>, seen: &mut Seen) -> Resolution {
        let module = self.python_lead(file, from);
        match kind {
            ImportKind::Named(name) => match self.python_child(module, name) {
                Some(child) if matches!(module, PythonTarget::File(own, _) if own == file) => child.module(),
                _ => self.python_name(module, name, seen),
            },
            ImportKind::Namespace => module.module(),
            // Code gives the name another value as well.
            _ => Resolution::Ambiguous(Reason::SeveralMembers),
        }
    }

    /// `module.name`
    fn python_name(&self, module: PythonTarget, name: Name, seen: &mut Seen) -> Resolution {
        let own = match module {
            PythonTarget::File(file, _) if self.unit_of(file).is_none() => {
                return Resolution::Unresolved(Reason::IncompleteUnit);
            }
            PythonTarget::File(file, _) => self.python_own(file, name, seen),
            PythonTarget::Directory(_) => None,
            other => return other.module(),
        };
        if let Some(own) = own {
            return own;
        }
        if let Some(child) = self.python_child(module, name) {
            return child.module();
        }
        let is_dynamic = |file| self.python_own(file, Name::new("__getattr__"), &mut Seen::new()).is_some();
        match module {
            _ if MODULE_NAMES.contains(&name) => Resolution::External,
            // It answers for each name that the module lacks.
            PythonTarget::File(file, _) if is_dynamic(file) => Resolution::External,
            _ => Resolution::Unresolved(Reason::NoSuchMember),
        }
    }

    /// What a module itself has under a name when it has run, or nothing.
    fn python_own(&self, file: FileId, name: Name, seen: &mut Seen) -> Option<Resolution> {
        if let Some(known) = self.memory.python.names.borrow().get(&(file, name)) {
            return *known;
        }
        if seen.contains(&(file, name)) {
            return None;
        }
        let is_first = seen.is_empty();
        seen.push((file, name));
        let found = self.bounded(Some(Resolution::Unresolved(Reason::TooFar)), || self.python_find(file, name, seen));
        seen.pop();
        if is_first {
            // In the middle of another lookup, a circle can end here that starts further out.
            self.memory.python.names.borrow_mut().insert((file, name), found);
        }
        found
    }

    fn python_find(&self, file: FileId, name: Name, seen: &mut Seen) -> Option<Resolution> {
        let unit = self.unit_of(file)?;
        let own = self.reader.names(unit, Meaning::VALUE, name);
        if own.is_open {
            return Some(Resolution::Unresolved(Reason::Unsupported));
        }
        let imports: Vec<_> = self.reader.bindings(unit, name).collect();
        let is_sole = match (&own.found[..], &imports[..]) {
            ([], [import]) => import.is_sole,
            (decls, []) => !decls.is_empty() && !decls.iter().any(|decl| decl.flags.has(Flags::VARIANT)),
            _ => false,
        };
        let mut found: Vec<_> = self.thing(&own.found, Reason::SeveralMembers).into_iter().collect();
        found.extend(imports.iter().map(|import| self.python_bound(file, &import.from, import.kind, seen)));
        if !is_sole {
            let is_bound = !found.is_empty();
            let brought = self.python_starred(file, name, seen).map(|(brought, _)| brought);
            // Of a module that nobody here has read, a name that is bound anyway comes in no list.
            found.extend(brought.filter(|brought| !is_bound || brought.is_found()));
        }
        self.whichever(found.into_iter())
    }

    /// What the imports of all names in a file bring along under one, and which of them does. The last one counts.
    fn python_starred(&self, file: FileId, name: Name, seen: &mut Seen) -> Option<(Resolution, Option<ImportId>)> {
        let is_star = |kind| matches!(kind, ImportKind::Star);
        let stars: Vec<(&str, bool, Option<ImportId>)> = if file == self.file {
            let own = self.facts.imports.iter().filter(|(_, import)| import.kind == ImportKind::Star);
            own.map(|(id, import)| (&*import.from, import.standing == Standing::Sole, Some(id))).collect()
        } else {
            self.reader
                .imports(file)
                .filter(|import| is_star(import.kind))
                .map(|import| (&*import.from, import.is_sole, None))
                .collect()
        };
        let mut unknown: Option<(Resolution, Option<ImportId>)> = None;
        // What the imports bring that do not run on each way, with the first of them.
        let mut some: Option<(Vec<Resolution>, Option<ImportId>)> = None;
        for (from, is_sole, id) in stars.into_iter().rev() {
            match self.python_brings(file, from, name, seen) {
                Some(found) if found.is_found() || matches!(found, Resolution::Module(_)) => {
                    some.get_or_insert((Vec::new(), id)).0.push(found);
                    if is_sole {
                        break;
                    }
                }
                Some(Resolution::External) => unknown = unknown.or(Some((Resolution::External, id))),
                // One that nobody knows says more than one that nobody here has read.
                Some(open) => unknown = Some((open, id)),
                None => {}
            }
        }
        let known = some.and_then(|(all, id)| Some((self.whichever(all.into_iter())?, id)));
        known.filter(|_| unknown.is_none()).or(unknown)
    }

    /// What `from module import *` brings along under a name, or nothing if it certainly does not.
    fn python_brings(&self, file: FileId, from: &str, name: Name, seen: &mut Seen) -> Option<Resolution> {
        let module = self.python_lead(file, from);
        let PythonTarget::File(home, _) = module else { return Some(module.module()) };
        match self.python_listed(home, name, 0) {
            Listed::Yes => Some(self.python_name(module, name, seen)),
            Listed::No => None,
            Listed::Never if name.is_underscored() => None,
            Listed::Never => self.python_own(home, name, seen),
            Listed::Perhaps => {
                let found = self.python_own(home, name, seen)?;
                Some(self.perhaps(found))
            }
        }
    }

    fn python_listed(&self, file: FileId, name: Name, depth: u32) -> Listed {
        if self.reader.export(file, name).next().is_some() {
            return Listed::Yes;
        }
        let list = Name::new("__all__");
        let (mut has_list, mut is_open) = (false, false);
        for row in self.reader.export(file, list) {
            has_list = true;
            // `__all__ += module.__all__`
            let ExportRow::Local(module) = row else {
                is_open |= matches!(row, ExportRow::Open);
                continue;
            };
            let other = match self.python_own(file, *module, &mut Seen::new()) {
                Some(Resolution::Module(Module::File(other))) if other != file && depth < MAX_STEPS => other,
                _ => {
                    is_open = true;
                    continue;
                }
            };
            match self.python_listed(other, name, depth + 1) {
                Listed::Yes => return Listed::Yes,
                Listed::No => {}
                Listed::Perhaps | Listed::Never => is_open = true,
            }
        }
        match (has_list, is_open) {
            // Something else than a list of strings has the name.
            (false, _) if self.python_own(file, list, &mut Seen::new()).is_some() => Listed::Perhaps,
            (false, _) => Listed::Never,
            (true, true) => Listed::Perhaps,
            (true, false) => Listed::No,
        }
    }

    pub(crate) fn python_brought(&self, star: ImportId, name: Name) -> Option<Resolution> {
        self.python_brings(self.file, &self.facts.imports[star].from, name, &mut Seen::new())
    }

    /// A name that nothing before it binds: a later one of the file, one from an import of all names, or one of the language.
    pub(crate) fn python_free(&self, id: UseId, name: Name) -> Resolution {
        let is_builtin = BUILTINS.contains(&name) || MODULE_NAMES.contains(&name);
        if let Some((found, star)) = self.python_starred(self.file, name, &mut Seen::new()) {
            if found.is_found() || matches!(found, Resolution::Module(_)) {
                star.into_iter().for_each(|star| self.imports.borrow_mut().push((id, star)));
                return found;
            }
            if !is_builtin && found != Resolution::External {
                return found;
            }
        }
        if is_builtin {
            return Resolution::External;
        }
        // An annotation can stand above its class. Nothing else of the project can give the name a meaning, unless the file
        // has a form that nobody understands.
        let is_clear =
            || self.facts.errors.is_empty() && self.facts.uses.iter().all(|(_, each)| each.place != Place::Unplaced);
        let is_clear = *self.memory.python.is_clear.get_or_init(is_clear);
        let missing = if is_clear { Resolution::External } else { Resolution::Unresolved(Reason::UnknownName) };
        // Whoever imports a module of a package gives the package its name.
        let child = || Some(self.python_child(self.python_file(self.file), name)?.module());
        self.python_own(self.file, name, &mut Seen::new()).or_else(child).unwrap_or(missing)
    }

    /// `super()` has the members of the classes above, which nothing looks up yet.
    pub(crate) fn python_built_in_call(&self, at: Written<'g>, callee: TermId) -> Option<Ty<'g>> {
        let Term::Name(id) = at.at(callee).term() else { return None };
        (at.name(id).name == Name::new("super")).then_some(Ty::Unknown)
    }

    /// What a name stands for at the top of any file.
    pub(crate) fn python_outer(&self, file: FileId, name: Name) -> Resolution {
        match self.python_name(self.python_file(file), name, &mut Seen::new()) {
            Resolution::Unresolved(Reason::NoSuchMember) if BUILTINS.contains(&name) => Resolution::External,
            found => found,
        }
    }

    /// Members of modules. Nothing says yet what a value has.
    pub(crate) fn python_member(&self, of: &Ty<'g>, name: Name) -> Resolution {
        let within = |module| self.python_name(module, name, &mut Seen::new());
        match of {
            Ty::Module(Module::File(file)) => within(self.python_file(*file)),
            Ty::Module(Module::Directory(inside)) => within(PythonTarget::Directory(*inside)),
            Ty::PerBuild(types) => {
                let each = types.iter().map(|ty| self.python_member(ty, name));
                self.whichever(each).unwrap_or(Resolution::Unresolved(Reason::UnknownReceiver))
            }
            Ty::Outside(Origin::Closed | Origin::Open) | Ty::Plain | Ty::Sequence(_) | Ty::Map(..) => {
                Resolution::External
            }
            _ => Resolution::Unresolved(Reason::UnknownReceiver),
        }
    }
}
