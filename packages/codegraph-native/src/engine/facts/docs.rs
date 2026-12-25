//! The comment that documents a declaration.

use tree_sitter::Node;

/// The text of the comments directly before the declaration that `name` names, without their marks.
pub(super) fn leading_doc(name: Node, source: &str) -> Option<Box<str>> {
    let target = documented(name);
    let mut run = Vec::new();
    let mut before = target.prev_named_sibling();
    while let Some(comment) = before.filter(|node| node.kind().contains("comment")) {
        run.push(comment);
        before = comment.prev_named_sibling();
    }
    // A comment that starts on the line where the preceding code ends, and stops above the declaration, is about that
    // code: `a(); // about a`.
    let code_row = run.last()?.prev_sibling().map(|code| code.end_position().row);
    let is_about_code = |comment: &Node| {
        code_row == Some(comment.start_position().row) && comment.end_position().row < target.start_position().row
    };
    let texts =
        run.iter().rev().filter(|comment| !is_about_code(comment)).map(|comment| clean(&source[comment.byte_range()]));
    let text = texts.collect::<Vec<_>>().join("\n");
    Some(text.trim()).filter(|text| !text.is_empty()).map(Into::into)
}

/// The statement whose leading comments belong to the name.
fn documented(name: Node) -> Node {
    let mut target = name;
    if matches!(name.kind(), "identifier" | "type_identifier" | "property_identifier") {
        target = name.parent().unwrap_or(name);
    }
    for wrapper in ["variable_declarator", "export_statement"] {
        let wraps = |node: Node| {
            if wrapper == "variable_declarator" {
                target.kind() == wrapper
            } else {
                node.kind() == wrapper
            }
        };
        if let Some(parent) = target.parent().filter(|parent| wraps(*parent)) {
            target = parent;
        }
    }
    target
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
