//! Ways through the tree of a statement. The grammar is that of PostgreSQL itself, with a node for each of its rules.

use tree_sitter::Node;

use crate::engine::facts::builder::parts;

/// The nodes around one written name. The word inside can be a keyword to the parser.
const NAMES: [&str; 11] = [
    "BareColLabel",
    "ColId",
    "ColLabel",
    "NonReservedWord",
    "any_identifier",
    "attr_name",
    "identifier",
    "name",
    "param_name",
    "quoted_identifier",
    "type_function_name",
];

pub(super) fn first(node: Node) -> Option<Node> {
    parts(node).next()
}

pub(super) fn child<'t>(node: Node<'t>, kinds: &[&str]) -> Option<Node<'t>> {
    parts(node).find(|part| kinds.contains(&part.kind()))
}

pub(super) fn has(node: Node, kind: &str) -> bool {
    child(node, &[kind]).is_some()
}

/// The outermost nodes of some kinds below a node, in the order of the text.
pub(super) fn all<'t>(node: Node<'t>, kinds: &[&str]) -> Vec<Node<'t>> {
    gather(node, |each| if kinds.contains(&each.kind()) { Step::Take } else { Step::Open })
}

/// The outermost nodes that the parser could not place. They are among no [`parts`].
pub(super) fn errors(node: Node) -> Vec<Node> {
    let (mut found, mut cursor) = (Vec::new(), node.walk());
    loop {
        let is_error = cursor.node().is_error();
        if is_error {
            found.push(cursor.node());
        }
        if !is_error && cursor.node().has_error() && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return found;
            }
        }
    }
}

/// The tokens below a node, in the order of the text.
pub(super) fn leaves(node: Node) -> Vec<Node> {
    let (mut found, mut cursor) = (Vec::new(), node.walk());
    loop {
        if cursor.goto_first_child() {
            continue;
        }
        found.push(cursor.node());
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return found;
            }
        }
    }
}

/// The items of a list, which the parser nests to the left.
pub(super) fn items(node: Node) -> Vec<Node> {
    gather(node, |each| if each.kind() == node.kind() { Step::Open } else { Step::Take })
}

/// The words of a name with dots.
pub(super) fn words(node: Node) -> Vec<Node> {
    if NAMES.contains(&node.kind()) {
        return vec![node];
    }
    gather(node, |each| match each.kind() {
        kind if NAMES.contains(&kind) => Step::Take,
        "a_expr" | "func_args" | "opt_slice_bound" => Step::Leave,
        _ => Step::Open,
    })
}

enum Step {
    Take,
    Open,
    Leave,
}

fn gather<'t>(node: Node<'t>, step: impl Fn(Node<'t>) -> Step) -> Vec<Node<'t>> {
    let mut found = Vec::new();
    let mut open: Vec<_> = parts(node).collect();
    open.reverse();
    while let Some(each) = open.pop() {
        match step(each) {
            Step::Take => found.push(each),
            Step::Leave => {}
            Step::Open => {
                let from = open.len();
                open.extend(parts(each));
                open[from..].reverse();
            }
        }
    }
    found
}

/// The last word of a name and those before it. Nothing if the parser has made one of them up, as in `[dbo].[orders]`.
pub(super) fn whole<'a, 't>(path: &'a [Node<'t>]) -> Option<(&'a Node<'t>, &'a [Node<'t>])> {
    path.split_last().filter(|_| !path.iter().any(|word| word.byte_range().is_empty()))
}
