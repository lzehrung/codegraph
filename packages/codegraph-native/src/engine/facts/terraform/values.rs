//! Files that give the variables of a module their values: `.tfvars`, `.tfvars.json` and `terragrunt.hcl`.
//!
//! A value can be a password. So only the keys that name a variable are read, and nothing else of the text is kept.

use std::ops::Range;

use tree_sitter::Tree;

use super::super::builder::{first_part, parts, Builder};
use super::super::lower::MAX_BYTES;
use super::{is_identifier, quoted, Language, Node, Place, Usage};
use crate::engine::facts::JSON_GRAMMAR;
use crate::engine::text::Span;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// The package of these files, which stand beside a module and are no part of it. No module has a name.
pub(crate) const VALUES: &str = "values";

/// Any variable, in a text that nobody can read. No text can write such a name.
pub(crate) const ANY: &str = "var.";

pub(crate) fn lower(source: &str, builder: &mut Builder) {
    builder.facts.package = Some(builder.name(VALUES));
    let path = builder.path.to_ascii_lowercase();
    let read = match source.len() {
        MAX_BYTES.. => None,
        _ if path.ends_with(".json") => json_keys(source),
        _ => keys(source, path.ends_with(".hcl")),
    };
    let Some(mut keys) = read else {
        let name = builder.name(ANY);
        builder.push_use(name, Span { start: 0, end: 0 }, Place::Key(Builder::unknown()), Usage::Write);
        return;
    };
    keys.retain(|key| is_identifier(&source[key.clone()]));
    keys.sort_unstable_by_key(|key| key.start);
    for key in keys {
        let text = &source[key.clone()];
        let name = builder.name_as(&format!("var.{text}"), text);
        let span = builder.byte_span(&key);
        builder.push_use(name, span, Place::Key(Builder::unknown()), Usage::Write);
    }
}

/// Terraform refuses a text with a mistake, and what the parser makes of the rest can leave out a key.
fn parsed(source: &str, grammar: &str) -> Option<Tree> {
    let tree = parse_source(source, grammar, &language_for_id(grammar)?).ok()?;
    (!tree.root_node().has_error()).then_some(tree)
}

/// The attributes at the top of the text. Terragrunt gives a module what stands in its `inputs`.
fn keys(source: &str, is_terragrunt: bool) -> Option<Vec<Range<usize>>> {
    let tree = parsed(source, Language::Terraform.id())?;
    let (mut found, mut open) = (Vec::new(), vec![tree.root_node()]);
    while let Some(node) = open.pop() {
        match (node.kind(), first_part(node)) {
            ("config_file" | "body", _) => open.extend(parts(node)),
            ("attribute", Some(key)) if !is_terragrunt => found.push(key.byte_range()),
            ("attribute", Some(key)) if source[key.byte_range()] == *"inputs" => found.extend(inputs(node, source)),
            _ => {}
        }
    }
    Some(found)
}

/// The keys of `inputs = { region = "eu" }` and `inputs = merge(local.common, { region = "eu" })`, without those of objects
/// inside of these.
fn inputs(attribute: Node, source: &str) -> Vec<Range<usize>> {
    let (mut found, mut open) = (Vec::new(), vec![attribute]);
    while let Some(node) = open.pop() {
        if node.kind() != "object" {
            open.extend(parts(node));
            continue;
        }
        let elements = parts(node).filter(|element| element.kind() == "object_elem");
        let keys = elements.filter_map(first_part).filter_map(first_part).filter_map(|key| match key.kind() {
            "variable_expr" => first_part(key).map(|word| word.byte_range()),
            "literal_value" => first_part(key).and_then(|text| quoted(text, source)),
            _ => None,
        });
        found.extend(keys);
    }
    found
}

fn json_keys(source: &str) -> Option<Vec<Range<usize>>> {
    // Without the bracket the object would be a block.
    let text = format!("({source}\n)");
    let tree = parsed(&text, JSON_GRAMMAR)?;
    let object = first_part(tree.root_node()).and_then(first_part).and_then(first_part);
    let pairs = object.filter(|object| object.kind() == "object").into_iter().flat_map(parts);
    let keys = pairs.filter_map(|pair| pair.child_by_field_name("key")).filter(|key| key.kind() == "string");
    // The bracket in front moves everything by one, and the quotes are no part of the name.
    Some(keys.map(|key| key.start_byte()..key.end_byte() - 2).collect())
}
