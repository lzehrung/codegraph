//! Ruby syntax to facts.

use std::ops::Range;

use tree_sitter::Node;

/// Tokens with a kind of their own that spell no name.
pub(crate) const NOT_NAMES: &[&str] = &[
    "character",
    "encoding",
    "escape_sequence",
    "false",
    "file",
    "float",
    "forward_argument",
    "forward_parameter",
    "hash_splat_nil",
    "heredoc_beginning",
    "heredoc_end",
    "integer",
    "line",
    "nil",
    "self",
    "super",
    "true",
    "uninterpreted",
];

/// The name that a symbol spells: `size` in `:size` and in `%i[size]`.
pub(crate) fn symbol(node: Node, source: &str) -> Option<Range<usize>> {
    let range = node.byte_range();
    let start = range.start + usize::from(node.kind() == "simple_symbol");
    let is_name = source[start..range.end].starts_with(|first: char| matches!(first, '_' | '@' | '$') || first.is_alphabetic());
    (is_name && !source[start..range.end].contains("#{")).then_some(start..range.end)
}
