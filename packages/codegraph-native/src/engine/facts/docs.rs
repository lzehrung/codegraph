//! The comments that document a declaration.
//!
//! The walk over the tree notes them while it passes. Asking the tree for what stands before a node would search from
//! the root each time, and a file can have a hundred thousand statements.

use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

use tree_sitter::Node;

use super::spelling::words;

/// The tags behind which a type or an import needs no braces.
const BARE_TYPES: [&str; 8] = ["augments", "enum", "extends", "implements", "import", "template", "this", "type"];

struct Comment {
    range: Range<usize>,
    /// The first and the last row.
    rows: (usize, usize),
}

/// Comments that follow each other among the children of a node, with no other named child between them.
#[derive(Clone, Copy, Debug)]
pub(super) struct Run {
    first: usize,
    count: usize,
    /// The row where whatever stands before them ends.
    code_row: Option<usize>,
}

/// The comments of a text, and which names they document.
#[derive(Default)]
pub(crate) struct Docs {
    comments: Vec<Comment>,
    /// By the byte where a name starts: the comments before its declaration, and the row where that starts.
    of_names: HashMap<usize, (Run, usize)>,
    /// By the first comment and the row, because all names of one statement share the text.
    texts: HashMap<(usize, usize), Option<Arc<str>>>,
}

impl Docs {
    /// Adds a comment to the run before it, or starts one after code that ends in `code_row`.
    pub(super) fn extend(&mut self, run: Option<Run>, comment: Node, code_row: Option<usize>) -> Run {
        let run = run.unwrap_or(Run { first: self.comments.len(), count: 0, code_row });
        let rows = (comment.start_position().row, comment.end_position().row);
        self.comments.push(Comment { range: comment.byte_range(), rows });
        Run { count: run.count + 1, ..run }
    }

    pub(super) fn attach(&mut self, name: usize, run: Run, declared_in_row: usize) {
        self.of_names.insert(name, (run, declared_in_row));
    }

    /// The text of the comments before the declaration of the name that starts at a byte, without their marks.
    pub(super) fn text(&mut self, name: usize, source: &str) -> Option<Arc<str>> {
        let (run, row) = *self.of_names.get(&name)?;
        let comments = &self.comments[run.first..][..run.count];
        let read = || {
            // A comment that starts on the line where the preceding code ends, and stops above the declaration, is
            // about that code: `a(); // about a`.
            let is_about_code = |comment: &&Comment| run.code_row == Some(comment.rows.0) && comment.rows.1 < row;
            let own = comments.iter().filter(|comment| !is_about_code(comment));
            let text = own.map(|comment| clean(&source[comment.range.clone()])).collect::<Vec<_>>().join("\n");
            Some(text.trim()).filter(|text| !text.is_empty()).map(Arc::from)
        };
        self.texts.entry((run.first, row)).or_insert_with(read).clone()
    }

    /// The names in comments that the compiler reads: the function behind `@jsx`, which the elements of the file call,
    /// and in JavaScript those of a written type and of a parameter, as in `@param {Type} name`. A name is marked if it
    /// can only be the one of a parameter.
    pub(super) fn names<'s>(&self, source: &'s str, has_types: bool) -> Vec<(&'s str, bool)> {
        let mut found = Vec::new();
        let comments = self.comments.iter().map(|comment| &source[comment.range.clone()]);
        for comment in comments.filter(|comment| comment.starts_with("/*")) {
            let has_types = has_types && comment.starts_with("/**");
            let mut at = 0;
            while let Some(next) = comment[at..].find('@') {
                let tag = &comment[at + next + 1..];
                let rest = tag.trim_start_matches(char::is_alphanumeric);
                let name = &tag[..tag.len() - rest.len()];
                let rest = rest.trim_start();
                let mut depth = 0;
                let closes = |&(_, each): &(usize, char)| {
                    depth += i32::from(each == '{') - i32::from(each == '}');
                    depth == 0
                };
                let end = if !has_types {
                    0
                } else if rest.starts_with('{') {
                    // Without an end, everything that follows can belong to the type.
                    rest.char_indices().find(closes).map_or(rest.len(), |(end, _)| end)
                } else if BARE_TYPES.contains(&name) {
                    rest.find(['\n', '@']).unwrap_or(rest.len())
                } else {
                    0
                };
                let (written, behind) = rest.split_at(end);
                let names = words(written).filter(|word| !is_label(written, word));
                found.extend(names.map(|word| (&written[word], false)));
                let is_parameter = has_types && matches!(name, "param" | "arg" | "argument");
                if is_parameter || ["jsx", "jsxFrag"].iter().any(|tag| name.eq_ignore_ascii_case(tag)) {
                    // `[name=default]` is a parameter that can be left out, and a line can start with a `*`.
                    let is_mark = |each: char| each.is_whitespace() || matches!(each, '}' | '[' | '*');
                    let behind = behind.trim_start_matches(is_mark);
                    let named = words(behind).next().filter(|word| word.start == 0);
                    found.extend(named.map(|word| (&behind[word], is_parameter)));
                }
                at = comment.len() - behind.len();
            }
        }
        found
    }
}

/// `{ name: Type }` and `(name: Type) => void` name a part of the written type itself. A line can start with a `*`.
fn is_label(written: &str, word: &Range<usize>) -> bool {
    let before = written[..word.start].trim_end().chars().next_back();
    let after = written[word.end..].trim_start();
    matches!(before, Some('{' | '(' | '[' | ',' | ';' | '*'))
        && after.strip_prefix('?').unwrap_or(after).trim_start().starts_with(':')
}

fn clean(comment: &str) -> String {
    let text = comment.trim_start();
    let text = text.strip_prefix("/**").or_else(|| text.strip_prefix("/*")).unwrap_or(text);
    let text = text.trim_end().strip_suffix("*/").unwrap_or(text);
    let text = strip_mark(text.trim_start_matches([' ', '\t']), &["///", "//"]).unwrap_or(text);
    let line = |line: &str| -> String {
        let start = line.trim_start();
        let unmarked =
            strip_mark(start, &["///", "//", "#"]).map(|rest| rest.strip_prefix(char::is_whitespace).unwrap_or(rest));
        let line = unmarked.unwrap_or(line);
        let star =
            line.trim_start().strip_prefix('*').map(|rest| rest.strip_prefix(char::is_whitespace).unwrap_or(rest));
        star.unwrap_or(line).to_string()
    };
    text.split('\n').map(line).collect::<Vec<_>>().join("\n").trim().to_string()
}

fn strip_mark<'t>(text: &'t str, marks: &[&str]) -> Option<&'t str> {
    marks.iter().find_map(|mark| text.strip_prefix(mark))
}
