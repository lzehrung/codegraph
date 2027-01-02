//! Text that is no SQL: what tools and templates put between it, and what nobody reads.

use std::ops::Range;

use tree_sitter::Node;

use super::tree::leaves;
use super::{schema_path, Sql};
use crate::engine::facts::lower::Mended;
use crate::engine::facts::spelling::words;
use crate::engine::facts::tokens::Tokens;
use crate::engine::facts::{Language, Place, Usage};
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
        let is_name =
            start > 0 && start < end && !bytes[start].is_ascii_digit() && bytes[start..end].iter().all(is_word);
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
            let hidden = text[start..end].iter_mut().filter(|byte| **byte != b'\n');
            hidden.for_each(|byte| *byte = if is_value { b'_' } else { b' ' });
            from = end;
        }
    }
    text.and_then(|text| String::from_utf8(text).ok())
}

/// Without one of these words a text changes nothing that a name means: `GRANT`, `ALTER TABLE .. OWNER TO`.
const CHANGING: [&str; 5] = ["create", "drop", "rename", "add", "schema"];

/// These take a name from something: `RENAME TABLE a TO b` in MySQL, `EXEC sp_rename 'a', 'b'` in T-SQL.
const RENAMING: [&str; 2] = ["rename", "sp_rename"];

impl Sql<'_, '_> {
    /// Takes note of what the parser could not place. Most of its own words can be names there as well, such as `name`.
    pub(super) fn broken(&mut self, node: Node) {
        for word in leaves(node).into_iter().filter(|leaf| leaf.kind().starts_with("kw_")) {
            self.b.add_use(word, Place::Unplaced, Usage::Read);
        }
        for body in leaves(node).into_iter().filter(|leaf| leaf.kind() == "dollar_quoted_string") {
            self.b.inner.push(Tokens::of_part(self.b.source, body.byte_range()));
        }
        self.unread(node);
    }

    /// Each word of a text that nobody reads can be the name of something that it makes, changes or drops.
    pub(super) fn unread(&mut self, node: Node) {
        self.unread_at(node.byte_range());
    }

    pub(super) fn unread_at(&mut self, range: Range<usize>) {
        if self.is_idle {
            return;
        }
        let text = self.b.source[range].to_lowercase();
        // Only PostgreSQL can read its own triggers. One of SQLite or MySQL takes no name from anything else.
        let said: Vec<_> = words(&text).map(|word| &text[word]).collect();
        let makes_trigger =
            |at: usize| said[at] == "create" && said[at..].iter().take(4).any(|word| *word == "trigger");
        if !said.iter().enumerate().any(|(at, word)| CHANGING.contains(word) && !makes_trigger(at)) {
            return;
        }
        self.doubt_words(&text);
    }

    /// The same for all that stands between two `;`, if something in it has no place. In `RENAME TABLE a TO b` the parser
    /// places some of the words, and none of them as what it is. Says whether it is such a statement.
    pub(super) fn unread_between(&mut self, nodes: &[Node]) -> bool {
        let ([first, ..], [.., last]) = (nodes, nodes) else { return false };
        let start = first.start_byte();
        let mut text = self.b.source.as_bytes()[start..last.end_byte()].to_vec();
        for comment in nodes.iter().flat_map(|node| leaves(*node)).filter(|leaf| leaf.kind() == "comment") {
            text[comment.start_byte() - start..comment.end_byte() - start].fill(b' ');
        }
        let text = String::from_utf8_lossy(&text).to_lowercase();
        if words(&text).any(|word| RENAMING.contains(&&text[word])) {
            self.doubt_words(&text);
        } else if words(&text).next().is_some_and(|word| &text[word] == "drop") {
            // The table of `DROP INDEX i ON a` stays. So does the one that `ALTER TABLE a DROP KEY k` changes.
            let end = words(&text).find(|word| &text[word.clone()] == "on").map_or(text.len(), |word| word.start);
            self.doubt_words(&text[..end]);
        }
        text.starts_with("rename")
    }

    fn doubt_words(&mut self, text: &str) {
        let mut before = 0..0;
        for word in words(text) {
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
