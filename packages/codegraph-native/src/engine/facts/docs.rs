//! The comments that document a declaration.
//!
//! The walk over the tree notes them while it passes. Asking the tree for what stands before a node would search from
//! the root each time, and a file can have a hundred thousand statements.

use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

use tree_sitter::Node;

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

    /// Takes away the first comments that tell the language how to read the file.
    pub(super) fn leave_out(&mut self, source: &str, is_order: impl Fn(&str) -> bool) {
        for comment in self.comments.iter_mut().take_while(|comment| comment.rows.0 < 4) {
            if is_order(&source[comment.range.clone()]) {
                comment.range.end = comment.range.start;
            }
        }
    }

    /// The comment directly before a byte, with only blanks between them.
    pub(super) fn before<'s>(&self, start: usize, source: &'s str) -> Option<&'s str> {
        let at = self.comments.partition_point(|comment| comment.range.end <= start);
        let range = self.comments[..at].last()?.range.clone();
        source[range.end..start].trim().is_empty().then(|| &source[range])
    }

    /// The comments as they are written.
    pub(super) fn comments<'s>(&self, source: &'s str) -> impl Iterator<Item = &'s str> + use<'_, 's> {
        self.comments.iter().map(move |comment| &source[comment.range.clone()])
    }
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
