//! Texts of which each build takes other parts, as `#if` says.
//!
//! The rules read one build, with blanks in place of what it leaves out. A word there can stand for anything in another
//! build, so it proves nothing and keeps the lists of its name open.
//!
//! Approved as a text scanner for `#if` alone, also of C, C++ and Swift: the grammar cannot read an arm that cuts a statement.
//! Nothing else may be built on it without asking the maintainer again.

use tree_sitter::Node;

use super::lower::Beside;
use super::spelling::words;
use crate::engine::text::{Span, Utf16Offsets};

/// The text of the build that has the symbols, and the words that it leaves out. Nothing for a text that is all one build.
pub(super) fn active(source: &str, root: Node, has: fn(&str) -> bool) -> Option<(String, Vec<Beside>)> {
    let directive = |line: &str| line.trim_start().strip_prefix('#').map(|rest| rest.trim().to_string());
    if !source.lines().any(|line| directive(line).is_some_and(|rest| rest.starts_with("if"))) {
        return None;
    }
    // A line of a string or a comment can look like one, but its token starts further up.
    let is_text = |at: usize| {
        let token = root.descendant_for_byte_range(at, at + 1);
        token.is_some_and(|token| token.child_count() == 0 && token.start_byte() < at)
    };
    let offsets = Utf16Offsets::new(source);
    let (mut text, mut left_out, mut own) = (String::with_capacity(source.len()), Vec::new(), Vec::new());
    // For each `#if` around the line: whether its current arm counts, and whether one of them has counted.
    let mut arms: Vec<(bool, bool)> = Vec::new();
    let mut at = 0;
    for line in source.split_inclusive('\n') {
        let start = at + (line.len() - line.trim_start().len());
        let rest = directive(line).filter(|_| !is_text(start)).unwrap_or_default();
        let (word, condition) = rest.split_at(rest.find(|each: char| !each.is_alphabetic()).unwrap_or(rest.len()));
        let is_on = arms.iter().all(|(is_on, _)| *is_on);
        let holds = || holds(condition, &|symbol| has(symbol) || own.iter().any(|defined| defined == symbol));
        let is_arm = match (word, arms.last().copied()) {
            ("if", _) => {
                let holds = holds();
                arms.push((holds, holds));
                true
            }
            ("elif" | "else", Some((_, was_on))) => {
                let is_next = !was_on && (word == "else" || holds());
                *arms.last_mut()? = (is_next, was_on || is_next);
                true
            }
            ("endif", Some(_)) => arms.pop().is_some(),
            _ => false,
        };
        if word == "define" && is_on {
            own.push(condition.trim().to_string());
        }
        if is_arm || !is_on {
            text.extend(line.chars().map(|each| {
                if each.is_control() {
                    each.to_string()
                } else {
                    " ".repeat(each.len_utf16())
                }
            }));
        } else {
            text.push_str(line);
        }
        if !is_arm && !is_on {
            left_out.extend(words(line).map(|word| {
                let span = Span { start: offsets.at(at + word.start), end: offsets.at(at + word.end) };
                let behind = source[at + word.end..].trim_start();
                // `box.Size`, `{ Size = 1 }`, `{ Size: 1 }`, and `Fill(size: 1)` for a parameter.
                let is_key = behind.starts_with(':');
                let is_member =
                    is_key || behind.starts_with('=') || source[..at + word.start].trim_end().ends_with('.');
                Beside { is_bare: true, is_member, is_key, ..Beside::new(&line[word], span) }
            }));
        }
        at += line.len();
    }
    Some((text, left_out))
}

/// Whether a condition holds: `A && (!B || C == true)`.
fn holds(condition: &str, has: &dyn Fn(&str) -> bool) -> bool {
    let condition = condition.split("//").next().unwrap_or_default();
    let mut rest = condition;
    either(&mut rest, has)
}

fn take(rest: &mut &str, sign: &str) -> bool {
    let after = rest.trim_start().strip_prefix(sign);
    after.map(|after| *rest = after).is_some()
}

fn either(rest: &mut &str, has: &dyn Fn(&str) -> bool) -> bool {
    let mut found = both(rest, has);
    while take(rest, "||") {
        found |= both(rest, has);
    }
    found
}

fn both(rest: &mut &str, has: &dyn Fn(&str) -> bool) -> bool {
    let mut found = equal(rest, has);
    while take(rest, "&&") {
        found &= equal(rest, has);
    }
    found
}

fn equal(rest: &mut &str, has: &dyn Fn(&str) -> bool) -> bool {
    let left = single(rest, has);
    if take(rest, "==") {
        left == single(rest, has)
    } else if take(rest, "!=") {
        left != single(rest, has)
    } else {
        left
    }
}

fn single(rest: &mut &str, has: &dyn Fn(&str) -> bool) -> bool {
    if !rest.trim_start().starts_with("!=") && take(rest, "!") {
        return !single(rest, has);
    }
    if take(rest, "(") {
        let found = either(rest, has);
        take(rest, ")");
        return found;
    }
    let start = rest.trim_start();
    let end = start.find(|each: char| !each.is_alphanumeric() && each != '_').unwrap_or(start.len());
    let (symbol, after) = start.split_at(end);
    *rest = after;
    symbol == "true" || symbol != "false" && has(symbol)
}

#[cfg(test)]
mod tests {
    use super::holds;

    #[test]
    fn a_condition_is_read_like_an_expression() {
        let has = |symbol: &str| matches!(symbol, "NET" | "NET8_0");
        let holds = |condition: &str| holds(condition, &has);
        for condition in ["NET", " NET && NET8_0 // both", "!DEBUG", "(DEBUG || NET) && !DEBUG", "DEBUG == false"] {
            assert!(holds(condition), "{condition}");
        }
        for condition in ["DEBUG", "!NET", "NET && DEBUG", "!(DEBUG || NET)", "NET != true", "false", ""] {
            assert!(!holds(condition), "{condition}");
        }
    }
}
