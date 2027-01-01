//! Text that is no SQL: what tools and templates put between it, and what nobody reads.

use tree_sitter::Node;

use super::{schema_path, Sql};
use crate::engine::facts::lower::Mended;
use crate::engine::facts::spelling::words;
use crate::engine::facts::Language;
use crate::engine::name::Name;
use crate::parser_pool::parse_source;

/// The marks that migration tools put between what a file does and what takes it back.
const DOWN: [&str; 3] = ["+goose down", "+migrate down", "migrate:down"];

pub(super) fn is_start_of_down(node: Node, source: &str) -> bool {
    let text = || source[node.byte_range()].trim_start_matches('-').trim_start().to_lowercase();
    node.kind() == "comment" && DOWN.iter().any(|mark| text().starts_with(mark))
}

/// A parameter with a name, as tools write it, is no SQL: `@id`, `:id`, `$id`. The parser would take the name for a column.
/// The same goes for what a template puts into the text.
pub(crate) fn mended(source: &str, root: Node) -> Option<Mended> {
    let filled = without_templates(source);
    let Some(text) = &filled else { return with_numbers(source, root).map(mend) };
    let (id, grammar) = Language::Sql.grammar()?;
    let tree = parse_source(text, id, &grammar).ok()?;
    with_numbers(text, tree.root_node()).or(filled).map(mend)
}

fn mend(text: String) -> Mended {
    Mended { text, names: Vec::new() }
}

/// The text with `$11` in place of `@id`. Only a word of the parser counts, so one in a string or a comment stays.
fn with_numbers(source: &str, root: Node) -> Option<String> {
    let bytes = source.as_bytes();
    let is_word = |byte: &u8| byte.is_ascii_alphanumeric() || *byte == b'_';
    // `a::text`, `a[1:n]` and `@@b` have no such name.
    let is_apart = |byte: &u8| !is_word(byte) && !b":@$<[".contains(byte);
    if !bytes.iter().any(|byte| b"@:$".contains(byte)) {
        return None;
    }
    let (mut text, mut cursor) = (None, root.walk());
    loop {
        let (start, end) = (cursor.node().start_byte(), cursor.node().end_byte());
        if cursor.goto_first_child() {
            continue;
        }
        let is_name = start > 0 && start < end && !bytes[start].is_ascii_digit() && bytes[start..end].iter().all(is_word);
        if is_name && b"@:$".contains(&bytes[start - 1]) && bytes[..start - 1].last().is_none_or(is_apart) {
            let text = text.get_or_insert_with(|| bytes.to_vec());
            text[start - 1] = b'$';
            text[start..end].fill(b'1');
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return text.and_then(|text| String::from_utf8(text).ok());
            }
        }
    }
}

/// The text with blanks for `{% if %}` and `{# note #}`, and a name for `{{ value }}`, which stands for one or for a value.
fn without_templates(source: &str) -> Option<String> {
    let mut text = None;
    for (open, close) in [("{#", "#}"), ("{%", "%}"), ("{{", "}}")] {
        let mut from = 0;
        while let Some(start) = source[from..].find(open).map(|at| from + at) {
            let Some(end) = source[start..].find(close).map(|at| start + at + 2) else { break };
            // `config` leaves nothing behind.
            let is_value = open == "{{" && !source[start + 2..end].trim_start_matches(['-', ' ']).starts_with("config");
            let text: &mut Vec<u8> = text.get_or_insert_with(|| source.as_bytes().to_vec());
            text[start..end].iter_mut().filter(|byte| **byte != b'\n').for_each(|byte| *byte = if is_value { b'_' } else { b' ' });
            from = end;
        }
    }
    text.and_then(|text| String::from_utf8(text).ok())
}

impl Sql<'_, '_> {
    /// Each word of a text that nobody reads can be the name of something that it makes, changes or drops.
    pub(super) fn unread(&mut self, node: Node) {
        let text = self.b.source[node.byte_range()].to_lowercase();
        let mut before = 0..0;
        for word in words(&text) {
            let is_behind = text[before.end..word.start].trim_matches('"') == ".";
            let place = if is_behind { schema_path(&text[before]) } else { self.search_path[0] };
            for space in ["table", "type", "function"] {
                let name = self.b.name_as(&format!("{space}.{}", &text[word.clone()]), &text[word.clone()]);
                self.changed((place, self.known(name))).is_doubted = true;
            }
            before = word;
        }
    }
}
