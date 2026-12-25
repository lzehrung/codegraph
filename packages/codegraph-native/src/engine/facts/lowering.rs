//! What every lowering shares: one guarded way down the tree, on which nothing gets a role without a rule.

use tree_sitter::Node;

use super::builder::{first_part, parts, Builder};
use super::{Term, TermId};

pub(super) trait Lowering<'s>: Sized {
    fn builder(&mut self) -> &mut Builder<'s>;

    /// Reads a node by the rule for its kind. A kind without a rule is left alone, with everything in it: what a name
    /// means inside a form that nobody described would be a guess, and `tokens` finds the names that are left.
    fn read(&mut self, node: Node) -> TermId;

    /// Reads any node. Expressions and types return their term; everything else returns the unknown term.
    fn node(&mut self, node: Node) -> TermId {
        #[cfg(test)]
        if super::testing::is_removed(node.kind()) {
            return Builder::unknown();
        }
        if node.is_error() {
            // Whole forms keep their meaning in broken text. The loose words around them have none.
            for part in parts(node).into_iter().filter(|part| part.named_child_count() > 0) {
                self.node(part);
            }
            return Builder::unknown();
        }
        self.guarded(|lowering| lowering.read(node))
    }

    /// Goes one level down, unless the source nests too deeply to read on.
    fn guarded(&mut self, read: impl FnOnce(&mut Self) -> TermId) -> TermId {
        let term = if self.builder().deeper() { read(self) } else { Builder::unknown() };
        self.builder().shallower();
        term
    }

    fn children(&mut self, node: Node) {
        for child in parts(node) {
            self.node(child);
        }
    }

    fn field(&mut self, node: Node, field: &str) -> Option<TermId> {
        node.child_by_field_name(field).map(|child| self.node(child))
    }

    /// Reads the one part that brackets or a prefix stand around.
    fn content(&mut self, node: Node) -> TermId {
        first_part(node).map_or(Builder::unknown(), |inner| self.node(inner))
    }

    /// `base` with the type arguments that `node` gives it.
    fn applied(&mut self, node: Node, base: TermId) -> TermId {
        let Some(arguments) = node.child_by_field_name("type_arguments") else { return base };
        let args: Vec<_> = parts(arguments).into_iter().map(|argument| self.node(argument)).collect();
        let args = self.builder().list(&args);
        self.builder().term(Term::Applied { base, args })
    }
}
