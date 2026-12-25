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

use super::facts::{Builder, Family};

impl Family {
    pub(crate) fn rules(self) -> &'static Rules {
        match self {
            Self::Go => &go::RULES,
            Self::Ecma => &ecma::RULES,
        }
    }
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
}
