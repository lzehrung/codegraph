//! Text that is no SQL: what tools put between it, and what nobody reads.

use tree_sitter::Node;

use super::tree::leaves;
use super::{schema_path, Sql};
use crate::engine::facts::lower::Mended;
use crate::engine::facts::spelling::words;
use crate::engine::facts::{Place, Usage};
use crate::engine::name::Name;

/// The marks that migration tools put between what a file does and what takes it back.
const DOWN: [&str; 3] = ["+goose down", "+migrate down", "migrate:down"];

pub(super) fn is_start_of_down(node: Node, source: &str) -> bool {
    let text = || source[node.byte_range()].trim_start_matches('-').trim_start().to_lowercase();
    node.kind() == "comment" && DOWN.iter().any(|mark| text().starts_with(mark))
}

/// A parameter with a name, as tools write it, is no SQL: `@id`, `:id`, `$id`. The parser would take the name for a column.
/// So the text gets `$11` in place of `@id`. Only a word of the parser counts, and one in a string or a comment stays.
pub(crate) fn mended(source: &str, root: Node) -> Option<Mended> {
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
        let is_name =
            start > 0 && start < end && !bytes[start].is_ascii_digit() && bytes[start..end].iter().all(is_word);
        if is_name && b"@:$".contains(&bytes[start - 1]) && bytes[..start - 1].last().is_none_or(is_apart) {
            let text = text.get_or_insert_with(|| bytes.to_vec());
            text[start - 1] = b'$';
            text[start..end].fill(b'1');
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                let text = String::from_utf8(text?).ok()?;
                return Some(Mended { text, names: Vec::new() });
            }
        }
    }
}

/// Without one of these words a text changes nothing that a name means: `GRANT`, `ALTER TABLE .. OWNER TO`.
const CHANGING: [&str; 5] = ["create", "drop", "rename", "add", "schema"];

impl Sql<'_, '_> {
    /// Takes note of what the parser could not place. Most of its own words can be names there as well, such as `name`.
    pub(super) fn broken(&mut self, node: Node) {
        for word in leaves(node).into_iter().filter(|leaf| leaf.kind().starts_with("kw_")) {
            self.b.add_use(word, Place::Unplaced, Usage::Read);
        }
        self.unread(node);
    }

    /// Each word of a text that nobody reads can be the name of something that it makes, changes or drops.
    pub(super) fn unread(&mut self, node: Node) {
        if self.is_idle {
            return;
        }
        let text = self.b.source[node.byte_range()].to_lowercase();
        if !words(&text).any(|word| CHANGING.contains(&&text[word])) {
            return;
        }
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
