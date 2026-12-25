//! How languages differ: named questions, and what each family answers.
//!
//! Shared code never tests which language it reads. It asks one of the questions in [`Rules`]. Every family answers all
//! of them in a file of its own, so a new family cannot leave one out, and a new question cannot leave out a family. An
//! answer is plain data wherever it can be, and a function only where families do different work.
//!
//! What only one family would ever answer differently is no question for the others. Its lowering states a fact instead.

mod ecma;
mod go;

use tree_sitter::Node;

use super::facts::{BuildTag, Builder, Family};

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

pub(crate) struct Rules {
    /// Reads a syntax tree.
    pub lower: fn(Node, &mut Builder),
    /// Takes from a text that nobody can parse what still says where its names belong.
    pub skim: fn(&str, &mut Builder),
    /// Which kinds of named tokens spell no name? Every other one is taken for a name.
    pub not_names: &'static [&'static str],
    /// Do types have names of their own, so that a value of the same spelling is something else?
    pub has_type_names: bool,
    /// Can the key in a literal be an ordinary name, depending on the type of the literal?
    pub has_name_keys: bool,
    /// Do type arguments take the place of the type parameters in a declaration?
    pub applies_types: bool,
    /// Which files share the names at the top of a file?
    pub sharing: Sharing,
    /// What must hold for a file at a path to be in a build? Every build has a file without any condition.
    pub conditions: fn(&str, Option<&BuildTag>) -> Vec<BuildTag>,
    /// How many declarations of one name in a file say all that a lookup needs? One if they make one thing, two if a
    /// second one is a mistake, so that nobody knows which is meant. More would only slow down every lookup.
    pub telling_decls: usize,
    /// Does every import spell the name that it binds?
    pub spells_imports: bool,
}
