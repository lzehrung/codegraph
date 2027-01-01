//! Files that give the variables of a module their values: `.tfvars`, `.tfvars.json` and `terragrunt.hcl`.
//!
//! A value can be a password. So only the keys that name a variable are read, and nothing else of the text is kept.

use std::ops::Range;

use tree_sitter::Tree;

use super::super::builder::{first_part, parts, Builder};
use super::super::lower::MAX_BYTES;
use super::{is_identifier, Language, Node, Place, Usage, ANY_VARIABLE};
use crate::engine::facts::JSON_GRAMMAR;
use crate::engine::text::Span;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// The package of these files, which stand beside a module and are no part of it. No module has a name.
pub(crate) const VALUES: &str = "values";

pub(crate) fn lower(source: &str, builder: &mut Builder) {
    builder.facts.package = Some(builder.name(VALUES));
    let path = builder.path.to_ascii_lowercase();
    let read = match source.len() {
        MAX_BYTES.. => None,
        _ if path.ends_with(".json") => json_keys(source),
        _ => keys(source, path.ends_with(".hcl")),
    };
    // Behind an escape can be any letter.
    let read = read.filter(|keys| keys.iter().all(|key| !source[key.clone()].contains('\\')));
    let Some(mut keys) = read else {
        let name = builder.name(ANY_VARIABLE);
        builder.push_use(name, Span { start: 0, end: 0 }, Place::Key(Builder::unknown()), Usage::Write);
        return;
    };
    keys.sort_unstable_by_key(|key| key.start);
    for key in keys {
        let quotes = usize::from(source[key.clone()].starts_with('"'));
        let key = key.start + quotes..key.end - quotes;
        let text = &source[key.clone()];
        if is_identifier(text) {
            let name = builder.name_as(&format!("var.{text}"), text);
            let span = builder.byte_span(&key);
            builder.push_use(name, span, Place::Key(Builder::unknown()), Usage::Write);
        }
    }
}

/// Terraform refuses a text with a mistake, and what the parser makes of the rest can leave out a key.
fn parsed(source: &str, grammar: &str) -> Option<Tree> {
    let tree = parse_source(source, grammar, &language_for_id(grammar)?).ok()?;
    (!tree.root_node().has_error()).then_some(tree)
}

/// The attributes at the top of the text, each with its quotes if it has some. Terragrunt gives a module what stands in its
/// `inputs`.
fn keys(source: &str, is_terragrunt: bool) -> Option<Vec<Range<usize>>> {
    let tree = parsed(source, Language::Terraform.id())?;
    let body = first_part(tree.root_node()).filter(|body| body.kind() == "body");
    let attributes = body.into_iter().flat_map(parts).filter(|part| part.kind() == "attribute");
    let named = attributes.filter_map(|attribute| Some((attribute, first_part(attribute)?.byte_range())));
    if !is_terragrunt {
        return Some(named.map(|(_, name)| name).collect());
    }
    // A generated file or command-line arguments can set a variable without an inputs key.
    if body.is_some_and(|body| supplies_config(body, source)) {
        return None;
    }
    let inputs = named.filter(|(_, name)| source[name.clone()] == *"inputs");
    inputs.map(|(attribute, _)| parts(attribute).nth(1).and_then(object_keys)).collect::<Option<Vec<_>>>().map(|all| all.concat())
}

fn supplies_config(body: Node, source: &str) -> bool {
    let blocks = |body| parts(body).filter(|part| part.kind() == "block");
    let is = |block, name: &str| first_part(block).is_some_and(|word| &source[word.byte_range()] == name);
    let inside = |block| parts(block).find(|part| part.kind() == "body");
    let has_arguments = |extra| {
        is(extra, "extra_arguments") && inside(extra).and_then(|body| super::attribute_of(body, "arguments", source)).is_some()
    };
    blocks(body).any(|block| {
        if is(block, "generate") {
            return true;
        }
        is(block, "terraform") && inside(block).into_iter().flat_map(blocks).any(has_arguments)
    })
}

/// The keys of `{ region = "eu", "zone" = 1 }`. Nothing if not every key is written down there, as in `merge(local.all, {})`
/// and `{ (var.key) = 1 }`.
fn object_keys<'t>(value: Node<'t>) -> Option<Vec<Range<usize>>> {
    let only = |node: Node<'t>| first_part(node).filter(|_| parts(node).count() == 1).map(|node| (node.kind(), node.byte_range()));
    let inside = |node: &Node<'t>| {
        let is_wrapper = matches!(node.kind(), "expression" | "collection_value");
        let mut children = parts(*node);
        children.next().filter(|_| is_wrapper && children.next().is_none())
    };
    let object = std::iter::successors(Some(value), inside).find(|node| node.kind() == "object")?;
    let elements = parts(object).filter(|part| part.kind() == "object_elem");
    let keys = elements.map(|element| first_part(element).and_then(only));
    keys.map(|key| key.filter(|(kind, _)| matches!(*kind, "variable_expr" | "literal_value")).map(|(_, range)| range)).collect()
}

fn json_keys(source: &str) -> Option<Vec<Range<usize>>> {
    // Without the bracket the object would be a block.
    let text = format!("({source}\n)");
    let tree = parsed(&text, JSON_GRAMMAR)?;
    let object = first_part(tree.root_node()).and_then(first_part).and_then(first_part);
    let pairs = object.filter(|object| object.kind() == "object").into_iter().flat_map(parts);
    let keys = pairs.filter_map(|pair| pair.child_by_field_name("key")).filter(|key| key.kind() == "string");
    // The bracket in front moves everything by one.
    Some(keys.map(|key| key.start_byte() - 1..key.end_byte() - 1).collect())
}
