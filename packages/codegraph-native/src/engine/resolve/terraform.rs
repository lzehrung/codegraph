//! What a name means in Terraform: something of its own folder, or of the folder that a module call loads.

use super::*;
use crate::engine::facts::terraform::{values::VALUES, ANY_OUTPUT};
use crate::engine::facts::{Family, Part, Term, Typing};
use crate::engine::generation::Generation;
use crate::engine::tables::{directory_of, join};

/// Terraform reads `override.tf` and `main_override.tf` last, and puts what they say into the blocks of the other files. Two
/// blocks of one name in those other files are a mistake.
pub(crate) fn relation(reader: &Reader, one: FileId, other: FileId) -> Relation {
    if is_override(reader, one) || is_override(reader, other) { Relation::Together } else { Relation::Unknown }
}

fn is_override(reader: &Reader, file: FileId) -> bool {
    let name = reader.path_of(file).rsplit('/').next().and_then(|name| name.strip_suffix(".tf"));
    name.is_some_and(|name| name == "override" || name.ends_with("_override"))
}

/// The files of the module in a directory, and what they have together. Files with values are no part of it.
fn module_in<'g>(reader: &Reader<'g>, directory: &str) -> impl Iterator<Item = (FileId, UnitId)> + use<'g> {
    let files = reader.importable(Family::Terraform, directory).filter(|(_, _, package, _)| *package != Name::new(VALUES));
    files.map(|(file, unit, ..)| (file, unit))
}

/// The module whose variables a file with values can set: the one beside it, or the next one above, as for `env/prod.tfvars`.
/// Terragrunt names a module in its own way if none stands beside it.
pub(crate) fn module_with_values(reader: &Reader, file: FileId) -> Option<(FileId, UnitId)> {
    let path = reader.path_of(file);
    let near = if path.to_ascii_lowercase().ends_with(".hcl") { 1 } else { usize::MAX };
    let above = std::iter::successors(directory_of(path), |directory| directory_of(directory));
    above.take(near).find_map(|directory| module_in(reader, directory).next())
}

/// The module that a term of a file is as a whole, so that all its outputs go wherever that value goes.
pub(crate) fn whole_module(generation: &Generation, file: FileId, of: TermId) -> Option<UnitId> {
    Resolver::new(file, generation.facts(file)?, generation.reader()).terraform_whole(of)
}

impl<'g> Resolver<'g> {
    /// What the folder of a file has under a name.
    pub(crate) fn terraform_own(&self, ask: &Ask) -> Said {
        let Some(folder) = self.unit_of(ask.file) else { return Said::No };
        match self.terraform_in(folder, ask.file, ask.name) {
            // In a removed address the missing call belonged to an earlier configuration.
            Said::No if ask.usage == Usage::Qualifier => Said::Given,
            found => found,
        }
    }

    /// An output or a variable of the module behind a call.
    pub(crate) fn terraform_has(&self, ask: &Ask, of: &Ty) -> Said {
        match of {
            Ty::Module(Module::Package(folder, file)) => self.terraform_in(*folder, *file, ask.name),
            _ => Said::No,
        }
    }

    fn terraform_in(&self, folder: UnitId, file: FileId, name: Name) -> Said {
        let said = self.said(&self.reader.names(folder, Meaning::VALUE, name));
        let has_unread = || {
            let directory = directory_of(self.reader.path_of(file)).unwrap_or_default();
            self.reader.is_damaged(folder) || self.reader.has_unread(Family::Terraform, directory)
        };
        if said == Said::No && has_unread() { Said::Unread(Reason::IncompleteUnit) } else { said }
    }

    /// The local directory that a module call loads. Nothing if the address leads out of the project.
    fn terraform_folder(&self, file: FileId, from: &str) -> Option<String> {
        let is_drive = from.as_bytes().get(1) == Some(&b':');
        let is_local = is_drive || ["./", "../", "/"].iter().any(|start| from.starts_with(start));
        let directory = directory_of(self.reader.path_of(file)).unwrap_or_default();
        let folder = join(directory, from);
        let rules = self.reader.rules();
        let is_inside = is_local && rules.upwards(&folder).any(|above| rules.key(above) == rules.key(&rules.root));
        is_inside.then_some(folder)
    }

    /// The variable that a key of a file with values sets.
    pub(crate) fn terraform_key(&self, name: Name, of: TermId) -> Resolution {
        if name == Name::new(ANY_OUTPUT) {
            // Whoever asks for the uses of an output finds this ([`whole_module`]).
            let is_whole = self.terraform_whole(of).is_some();
            return if is_whole { Resolution::Unresolved(Reason::Unsupported) } else { Resolution::External };
        }
        let Some((file, module)) = module_with_values(&self.reader, self.file) else {
            return Resolution::Unresolved(Reason::UnknownReceiver);
        };
        match self.terraform_in(module, file, name) {
            // Only the command line says for certain which files it takes.
            Said::Here(found) => self.perhaps(found),
            Said::Unread(why) => Resolution::Unresolved(why),
            // Terraform warns about a value for nothing, and goes on.
            _ => Resolution::External,
        }
    }

    /// What a module call gives, whose name is the callee: the module in the last address that its blocks say. Each of them
    /// can also ask for several instances.
    pub(crate) fn terraform_call(&self, at: Written<'g>, callee: TermId) -> Ty<'g> {
        let Term::Name(id) = at.at(callee).term() else { return Ty::Unknown };
        let NameShape { name, of, .. } = at.name(id);
        let folder = match of.map(|of| self.eval(at.at(of))) {
            None => self.unit,
            Some(Ty::Module(Module::Package(folder, _))) => folder,
            Some(other) => return other,
        };
        let known = self.reader.names(folder, Meaning::VALUE, name);
        let Said::Here(Resolution::Local(_) | Resolution::Target(_) | Resolution::Several(_)) = self.said(&known) else {
            // Two calls of one name are a mistake, and nobody knows which of them counts.
            return if known.found.is_empty() { self.type_of(self.resolve(id)) } else { Ty::Unknown };
        };
        let mut blocks: Vec<_> = known.found.iter().filter_map(|found| self.item_of(found.symbol)).collect();
        blocks.sort_by_key(|block| {
            let file = block.symbol.file;
            (is_override(&self.reader, file), self.reader.path_of(file))
        });
        let (mut module, mut is_list, mut is_map) = (Ty::Unknown, false, false);
        for block in blocks {
            let Typing::Value(said) = block.typing else { continue };
            let mut said = block.written(said);
            match said.term() {
                Term::Sequence(of) => (is_list, said) = (true, said.at(of)),
                Term::Map(_, of) => (is_map, said) = (true, said.at(of)),
                _ => {}
            }
            module = match said.term() {
                Term::Loaded(_) => self.eval(said),
                Term::Unknown => continue,
                _ => Ty::Unknown,
            };
        }
        match (is_list, is_map) {
            (true, _) => Ty::Sequence(Rc::new(module)),
            (_, true) => Ty::Map(Rc::new(Ty::Plain), Rc::new(module)),
            _ => module,
        }
    }

    /// What a step leads to from the value of a module call. `count` makes a list of it, and `for_each` a map. A star goes
    /// through a list, and takes anything else as a list of one. An address may leave out the key, which `Rest` stands for.
    /// `Nth` is an index that nobody can read, which takes any output of a single module.
    pub(crate) fn terraform_part(of: &Ty<'g>, part: Part) -> Ty<'g> {
        match (of, part) {
            (Ty::Sequence(one), Part::Value | Part::Each | Part::Rest) => one.as_ref().clone(),
            (Ty::Map(_, one), Part::Value | Part::Key | Part::Rest) => one.as_ref().clone(),
            (Ty::Unknown, _) | (_, Part::Each | Part::Rest) => of.clone(),
            (Ty::Module(_), Part::Nth(_)) => of.clone(),
            // An output, or a part of one, has nothing with a name of this project.
            _ => Ty::Outside(Origin::Closed),
        }
    }

    /// The module that a value is as a whole, or that each of its instances is.
    fn terraform_whole(&self, of: TermId) -> Option<UnitId> {
        match Self::terraform_part(&self.eval(self.own(of)), Part::Rest) {
            Ty::Module(Module::Package(folder, _)) => Some(folder),
            _ => None,
        }
    }

    /// A call depends on every file of the folder.
    pub(crate) fn terraform_import_target(&self, from: &str) -> Lead<ImportTarget> {
        let Some(folder) = self.terraform_folder(self.file, from) else { return Lead::only(ImportTarget::Outside) };
        let mut files = module_in(&self.reader, &folder).map(|(file, _)| ImportTarget::File(file));
        let Some(target) = files.next() else { return Lead::only(ImportTarget::Missing) };
        let others: Rc<[_]> = files.collect();
        Lead { others: Some(others), ..Lead::only(target) }
    }

    pub(crate) fn terraform_loaded(&self, at: Written<'g>, import: ImportId) -> Ty<'g> {
        let Some(folder) = self.terraform_folder(at.file(), at.import(import).0) else {
            // A module from elsewhere has nothing of this project.
            return Ty::Outside(Origin::Closed);
        };
        match module_in(&self.reader, &folder).next() {
            Some((file, unit)) => Ty::Module(Module::Package(unit, file)),
            None if self.reader.has_unread(Family::Terraform, &folder) => Ty::Unknown,
            // An empty directory cannot supply a declaration in another module.
            None => Ty::Outside(Origin::Closed),
        }
    }
}
