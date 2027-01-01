//! Text that nobody reads: blocks of code between quotes, and what the parser could not place. It can still make and drop
//! objects, so nothing is certain about what it does that to.

use std::ops::Range;

use tree_sitter::Node;

use super::{schema_path, Sql};
use crate::engine::facts::lower::Mended;
use crate::engine::name::Name;

/// The marks that migration tools put between what a file does and what takes it back.
const DOWN: [&str; 3] = ["+goose down", "+migrate down", "migrate:down"];

pub(super) fn start_of_down(source: &str) -> Option<usize> {
    let mut at = 0;
    for line in source.split_inclusive('\n') {
        let text = line.trim_start();
        let is_mark = text.strip_prefix("--").is_some_and(|text| {
            let text = text.trim_start().to_lowercase();
            DOWN.iter().any(|mark| text.starts_with(mark))
        });
        if is_mark {
            return Some(at);
        }
        at += line.len();
    }
    None
}

/// The database has several words for some types.
pub(super) fn usual_type(written: &str) -> String {
    let words: Vec<_> = written.split_whitespace().collect();
    let text = words.join(" ");
    let text = text.split('(').next().unwrap_or_default().trim();
    let usual = match text {
        "integer" | "int4" => "int",
        "bigint" => "int8",
        "smallint" => "int2",
        "character varying" => "varchar",
        "boolean" => "bool",
        "timestamp with time zone" => "timestamptz",
        "double precision" => "float8",
        other => other,
    };
    usual.to_string()
}

/// The ranges of a text that are code, and not a comment or something between quotes.
fn code(source: &str) -> Vec<Range<usize>> {
    let (bytes, mut found, mut from, mut at) = (source.as_bytes(), Vec::new(), 0, 0);
    while at < bytes.len() {
        let rest = &source.as_bytes()[at..];
        let end = match rest {
            [b'-', b'-', ..] => source[at..].find('\n'),
            [b'/', b'*', ..] => source[at..].find("*/").map(|end| end + 2),
            [quote @ (b'\'' | b'"' | b'`'), ..] => rest[1..].iter().position(|byte| byte == quote).map(|end| end + 2),
            [b'$', ..] => dollar(&source[at..]).and_then(|tag| source[at + tag.len()..].find(tag).map(|end| end + 2 * tag.len())),
            _ => {
                at += 1;
                continue;
            }
        };
        let is_dollar = bytes[at] == b'$' && dollar(&source[at..]).is_none();
        if is_dollar {
            at += 1;
            continue;
        }
        found.push(from..at);
        at = end.map_or(bytes.len(), |end| at + end);
        from = at;
    }
    found.push(from..bytes.len());
    found
}

/// The mark that starts a text between dollars.
fn dollar(text: &str) -> Option<&str> {
    let end = text[1..].find('$')? + 2;
    let tag = &text[1..end - 1];
    let is_tag = !tag.starts_with(|first: char| first.is_ascii_digit()) && tag.chars().all(|each| each.is_alphanumeric() || each == '_');
    is_tag.then_some(&text[..end])
}

/// A parameter with a name, as tools write it, is no SQL: `@id`, `:id`, `$id`. The parser would take the name for a column.
/// The same goes for what a template puts into the text.
pub(crate) fn mended(source: &str, _: Node) -> Option<Mended> {
    let bytes = source.as_bytes();
    let is_word = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let mut text: Option<Vec<u8>> = None;
    let mut source = std::borrow::Cow::Borrowed(source);
    for (open, close) in [("{#", "#}"), ("{%", "%}"), ("{{", "}}")] {
        let mut from = 0;
        while let Some(start) = source[from..].find(open).map(|at| from + at) {
            let Some(end) = source[start..].find(close).map(|at| start + at + 2) else { break };
            // Only `{{ value }}` leaves something in its place. `config` is no value.
            let is_value = open == "{{" && !source[start + 2..end].trim_start_matches(['-', ' ']).starts_with("config");
            let filled = source[start..end].bytes().enumerate().map(|(at, byte)| match at {
                _ if !is_value => if byte == b'\n' { '\n' } else { ' ' },
                0 => '$',
                _ => '1',
            });
            let filled: String = filled.collect();
            source.to_mut().replace_range(start..end, &filled);
            text = Some(source.as_bytes().to_vec());
            from = end;
        }
    }
    for range in code(&source) {
        let mut at = range.start;
        while at < range.end {
            let is_mark = matches!(bytes[at], b'@' | b':' | b'$');
            let is_start = at == 0 || !(is_word(bytes[at - 1]) || matches!(bytes[at - 1], b':' | b'@' | b'$' | b'<' | b'['));
            let end = (at + 1..range.end).find(|end| !is_word(bytes[*end])).unwrap_or(range.end);
            let is_name = bytes.get(at + 1).is_some_and(|first| first.is_ascii_alphabetic() || *first == b'_');
            if is_mark && is_start && is_name {
                let text = text.get_or_insert_with(|| bytes.to_vec());
                text[at] = b'$';
                text[at + 1..end].fill(b'1');
                at = end;
            } else {
                at += 1;
            }
        }
    }
    let text = String::from_utf8(text?).ok()?;
    Some(Mended { text, names: Vec::new() })
}

/// The words behind which the name of an object stands, and what the tables call its kind.
const KINDS: [(&str, &str); 12] = [
    ("table", "table"), ("view", "table"), ("index", "table"), ("sequence", "table"), ("type", "type"), ("domain", "type"),
    ("function", "function"), ("procedure", "function"), ("aggregate", "function"), ("schema", "schema"), ("routine", "function"),
    ("to", "table"),
];

impl Sql<'_, '_> {
    /// Looks in a text that nobody reads for what it makes, changes or drops.
    pub(super) fn unread(&mut self, node: Node) {
        let text = self.b.source[node.byte_range()].to_lowercase();
        let is_part = |each: char| each.is_alphanumeric() || matches!(each, '_' | '.' | '"');
        for statement in text.split(';') {
            let words: Vec<_> = statement.split(|each: char| !is_part(each)).filter(|word| !word.is_empty()).collect();
            let Some(verb) = words.iter().position(|word| matches!(*word, "create" | "alter" | "drop")) else { continue };
            for (at, word) in words.iter().enumerate().skip(verb) {
                let Some((_, space)) = KINDS.iter().find(|(kind, _)| kind == word) else { continue };
                let is_small = |word: &&&str| matches!(**word, "if" | "not" | "exists" | "only" | "concurrently");
                let Some(name) = words[at + 1..].iter().find(|word| !is_small(word)) else { continue };
                let mut parts = name.rsplit('.').map(|part| part.trim_matches('"'));
                let (name, schema) = (parts.next().unwrap_or_default(), parts.next());
                let place = schema.map_or(self.search_path[0], schema_path);
                let key = (place, Name::new(&format!("{space}.{name}")));
                self.changed(key).is_doubted = true;
            }
        }
    }

}
