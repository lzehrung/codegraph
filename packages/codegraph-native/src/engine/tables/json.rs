//! JSON as people write it in manifests, with comments and commas at the end. The JavaScript parser reads it as a value.

use tree_sitter::Node;

use crate::engine::facts::JSON_GRAMMAR;
use crate::engine::facts::{first_part, parts, unquoted};
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Json {
    Text(Box<str>),
    List(Vec<Json>),
    /// In the order of the text, which decides between the conditions of a package.
    Object(Vec<(Box<str>, Json)>),
    /// Anything that says nothing about a module: a number, a truth value, `null`.
    Other,
}

/// Nothing that places a module nests deeper.
const MAX_DEPTH: u32 = 32;

impl Json {
    /// The value of a text, or nothing for one that is not JSON.
    pub(crate) fn parse(text: &str) -> Option<Self> {
        if text.trim().is_empty() {
            return Some(Self::Object(Vec::new()));
        }
        // Without the brackets an object would be a block. The line break ends a comment on the last line.
        let source = format!("({text}\n)");
        let tree = parse_source(&source, JSON_GRAMMAR, &language_for_id(JSON_GRAMMAR)?).ok()?;
        let brackets = first_part(tree.root_node()).and_then(first_part).filter(|_| !tree.root_node().has_error())?;
        Some(Self::of(first_part(brackets)?, &source, 0))
    }

    fn of(node: Node, source: &str, depth: u32) -> Self {
        match node.kind() {
            _ if depth > MAX_DEPTH => Self::Other,
            "string" => Self::Text(unquoted(&source[node.byte_range()])),
            "array" => Self::List(parts(node).into_iter().map(|part| Self::of(part, source, depth + 1)).collect()),
            "object" => {
                let pairs = parts(node).into_iter().filter_map(|pair| {
                    let key = pair.child_by_field_name("key").filter(|key| key.kind() == "string")?;
                    let value = pair.child_by_field_name("value")?;
                    Some((unquoted(&source[key.byte_range()]), Self::of(value, source, depth + 1)))
                });
                Self::Object(pairs.collect())
            }
            _ => Self::Other,
        }
    }

    pub(crate) fn entries(&self) -> &[(Box<str>, Json)] {
        if let Self::Object(entries) = self {
            entries
        } else {
            &[]
        }
    }

    /// The value behind a key. The last one counts if the text repeats it.
    pub(crate) fn get(&self, key: &str) -> Option<&Json> {
        self.entries().iter().rev().find(|(known, _)| **known == *key).map(|(_, value)| value)
    }

    pub(crate) fn text(&self) -> Option<&str> {
        if let Self::Text(text) = self {
            Some(text)
        } else {
            None
        }
    }

    /// The texts of a list, or the one text that stands in place of a list.
    pub(crate) fn texts(&self) -> Vec<Box<str>> {
        let each = if let Self::List(each) = self { each } else { std::slice::from_ref(self) };
        each.iter().filter_map(Json::text).map(Into::into).collect()
    }
}
