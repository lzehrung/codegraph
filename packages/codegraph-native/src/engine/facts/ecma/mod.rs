//! JavaScript and TypeScript syntax to facts.

use tree_sitter::Node;

use super::builder::Builder;
use super::*;

pub(super) fn names_kind(_usage: Usage, _kind: DeclKind, _flags: Flags) -> bool {
    true
}

pub(super) fn lower(_root: Node, _builder: &mut Builder) {}
