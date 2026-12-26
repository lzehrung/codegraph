//! How languages differ: named questions, and what each family answers.
//!
//! Shared code never tests which language it reads. It asks one of the questions in [`Rules`]. Every family answers all
//! of them in a file of its own, so a new family cannot leave one out, and a new question cannot leave out a family. An
//! answer is plain data wherever it can be, and a function only where families do different work.
//!
//! What only one family would ever answer differently is no question for the others. Its lowering states a fact instead.

mod ecma;
mod go;

use std::collections::HashSet;
use std::ops::Range;
use std::sync::LazyLock;

use tree_sitter::Node;

use super::answers::{Declared, Doubt, DoubtKind, Purpose, Related, Site, Twins};
use super::facts::{BuildTag, Builder, Decl, ExportId, Family, FileFacts, ImportId, Kind, List, TermId, Usage, UseId};
use super::generation::Generation;
use super::name::{HashedSet, Name};
use super::resolve::{self, ImportTarget, Lead, Passes, Resolution, Resolver, Ty};
use super::tables::{FileId, Written};

impl Family {
    pub(crate) fn rules(self) -> &'static Rules {
        match self {
            Self::Go => &go::RULES,
            Self::Ecma => &ecma::RULES,
        }
    }
}

/// Which files share the names that stand at the top of a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Sharing {
    /// The files of a directory with the same package clause.
    Package,
    /// None, except that every file sees the names of a script, which is a file that is no module.
    Scripts,
}

/// What the lookups of each family keep while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    pub go: resolve::go::Memory,
    pub ecma: resolve::ecma_modules::Memory,
}

type NewNameObstacle = fn(&Generation, &HashSet<Declared>, &[Site], &str) -> Option<Doubt>;

pub(crate) struct Rules {
    /// Reads a syntax tree.
    pub lower: fn(Node, &mut Builder),
    /// Takes from a text that nobody can parse what still says where its names belong.
    pub skim: fn(&str, &mut Builder),
    /// Which kinds of nodes matter before any rule reads the tree? Every named token that is not listed is a name.
    pub kinds: &'static [(Kind, &'static [&'static str])],
    /// What stands between the quotes of a string without holes? Nothing for any other node.
    pub quoted: fn(Node) -> Option<Range<usize>>,
    /// Do types have names of their own, so that a value of the same spelling is something else?
    pub has_type_names: bool,
    /// Do type arguments take the place of the type parameters in a declaration?
    pub applies_types: bool,
    /// Which files share the names at the top of a file?
    pub sharing: Sharing,
    /// What must hold for a file at a path to be in a build? Every build has a file without any condition.
    pub conditions: fn(&str, Option<&BuildTag>) -> Vec<BuildTag>,
    /// Can one build have two files with these conditions?
    pub can_meet: fn(&[BuildTag], &[BuildTag]) -> bool,
    /// How many declarations of one name in a file say all that a lookup needs? One if they make one thing, two if a
    /// second one is a mistake, so that nobody knows which is meant. More would only slow down every lookup.
    pub telling_decls: usize,
    /// Where does an import lead, in every build?
    pub import_target: fn(&Resolver, ImportId) -> Lead<ImportTarget>,
    /// Where does the module lead that an export clause of the file names?
    pub export_target: fn(&Resolver, &str) -> Lead<ImportTarget>,
    /// What does a name stand for that means another module in each build? Nothing if it is the same in all of them.
    pub module_versions: for<'g> fn(&Resolver<'g>, Written<'g>, UseId) -> Option<Ty<'g>>,
    /// What does a name mean that an import binds, or that an import clause takes?
    pub imported: fn(&Resolver, ImportId, Usage) -> Resolution,
    /// What can others take from the file although it comes from elsewhere?
    pub passes: fn(&Resolver) -> Passes,
    /// Which names does a clause leave out that passes on all names of a module?
    pub kept_from_stars: &'static LazyLock<HashedSet<Name>>,
    /// What does an entry of an export clause stand for?
    pub exported: fn(&Resolver, ExportId) -> Resolution,
    /// What does a bare name mean that the file does not bind?
    pub free: fn(&Resolver, UseId, Name, Usage) -> Resolution,
    /// What does a bare name mean at the top of any file of the family?
    pub outer: fn(&Resolver, FileId, Name, Usage) -> Resolution,
    /// Which member of a type does code in a file mean?
    pub member: for<'g> fn(&Resolver<'g>, &Ty<'g>, Name, Usage, FileId) -> Resolution,
    /// What does the key in a literal mean, whose type the term is?
    pub key: fn(&Resolver, UseId, Name, TermId) -> Resolution,
    /// What is known about the type of a name from outside the project, and of its receiver?
    pub outside: for<'g> fn(&Resolver<'g>, Written<'g>, UseId, Option<&Ty<'g>>) -> Ty<'g>,
    /// What does an outside generic type give for arguments that mention the project?
    pub outside_applied: for<'g> fn(&Resolver<'g>, Written<'g>, &[Ty<'g>]) -> Ty<'g>,
    /// What does a call of a function of the language itself give? Nothing if the callee is another one.
    pub built_in_call: for<'g> fn(&Resolver<'g>, Written<'g>, TermId, List) -> Option<Ty<'g>>,
    /// Can a variable hold a type itself, and not only values of it?
    pub holds_types: bool,
    /// Does the graph count the call of what a field holds as a call of the field, and not only as a use?
    pub calls_fields: bool,
    /// Can an import or an export give a declaration another name?
    pub renames_imports: bool,
    /// Does a declaration without export stay out of reach of every import and every dot?
    pub hides_unexported: bool,
    /// Can code use a module as a value, and take any of its names from there?
    pub has_module_values: bool,
    /// If the spelling of a name decides whether others see it: do they see this one?
    pub is_shown: Option<fn(&str) -> bool>,
    /// Does a skipped file in a package leave a doubt even when its skimmed text lacks the name?
    pub opaque_package_doubts: bool,
    /// Can linked declarations all take a new name at once without choosing a build?
    pub rename_twins: bool,
    /// Which other declarations name one thing with this one, and which prevent it from being known?
    pub twins: fn(&Generation, Declared, Purpose) -> Twins,
    /// Which members of other types take a new name together with these, because the declarations of the types say so? And
    /// what stands against a new name for all of them?
    pub related: Option<fn(&Generation, &[Declared], Option<Name>, usize) -> Related>,
    /// Can a type from outside the project, or a function there, ask for a member of this name? The use names it.
    pub asks_for: fn(&Generation, FileId, UseId, &str) -> bool,
    /// Why does nothing prove that the uses are all that depends on the name of a declaration? Nothing if something does.
    pub unproven: fn(&Generation, Declared) -> Option<DoubtKind>,
    /// Is the proposed spelling one that a use cannot have?
    pub new_name_obstacle: Option<NewNameObstacle>,
    /// Which members of other types keep one of these from a new name, because values of the types can meet as long as
    /// both write the same? All of them stand in the given files, which spell the name.
    pub parted: Option<fn(&Generation, &HashSet<Declared>, &[FileId], usize) -> Vec<Doubt>>,
    /// Does a file say in clauses what it exports? Without them every declaration that is not local is an export.
    pub has_export_clauses: bool,
    /// Are functions of one name in one place overloads of each other?
    pub has_overloads: bool,
    /// Which names of a framework make Node read a text once more?
    pub frameworks: &'static [&'static str],
    /// Which files that nobody lists could stand behind a path in an import, although none of the first ones that the path
    /// can mean is listed?
    pub files_behind: fn(&str, usize) -> Vec<String>,
    /// Does a file load modules without saying which?
    pub loads_any: fn(&FileFacts) -> bool,
    /// Can the platform or a package declare the global name of this declaration as well?
    pub may_be_outside: fn(&Generation, FileId, &Decl) -> bool,
    /// Which names does the platform use for the object that holds all global names?
    pub global_objects: &'static LazyLock<HashedSet<Name>>,
    /// Which names does the platform itself declare for every script?
    pub platform_names: &'static LazyLock<HashedSet<Name>>,
    /// Does a token, or a string without holes, spell a name where it stands? The nodes around it come from the inside out.
    pub spells_name: for<'t> fn(Node<'t>, &mut dyn Iterator<Item = Node<'t>>) -> bool,
}
