//! Texts of which each build takes other parts, as `#if` says.
//!
//! The rules read one build, with blanks in place of what it leaves out. A word there can stand for anything in another
//! build, so it proves nothing and keeps the lists of its name open.
//!
//! Approved as a text scanner for `#if` alone, also of C, C++ and Swift: the grammar cannot read an arm that cuts a statement.
//! Nothing else may be built on it without asking the maintainer again.

use std::collections::HashMap;

use tree_sitter::Node;

use super::lower::Beside;
use super::spelling::words;
use crate::engine::text::{Span, Utf16Offsets};

/// How deep the parts of a condition can stand in each other. Nobody here can tell whether a deeper one holds.
const MAX_DEPTH: u32 = 64;

/// A line of a string or a comment can look like a directive, but its token starts further up.
fn at_line<'s>(line: &'s str, root: Node, at: usize) -> Option<&'s str> {
    let rest = directive(line)?;
    let mark = at + line.find('#')?;
    let token = root.descendant_for_byte_range(mark, mark + 1);
    (!token.is_some_and(|token| token.child_count() == 0 && token.start_byte() < mark)).then_some(rest)
}

/// For grammars that keep both arms in the tree, identify the arm containing each position
/// without guessing a set of build flags. Nested arms return to their enclosing arm.
pub(super) fn boundaries(source: &str, root: Node, mut enter: impl FnMut(usize, Option<usize>)) {
    if !source.contains("#if") {
        return;
    }
    let (mut at, mut arms) = (0, Vec::new());
    for line in source.split_inclusive('\n') {
        let rest = at_line(line, root, at);
        at += line.len();
        let Some(rest) = rest else { continue };
        match rest.split(|c: char| !c.is_alphabetic()).next() {
            Some("if") => arms.push(at),
            Some("elif" | "elseif" | "else") if !arms.is_empty() => *arms.last_mut().unwrap() = at,
            Some("endif") => { arms.pop(); }
            _ => continue,
        }
        enter(at, arms.last().copied());
    }
}

/// The text of the build that has the symbols, and the words that it leaves out. Nothing for a text that is all one build.
pub(super) fn active(source: &str, root: Node, has: &dyn Fn(&str) -> bool) -> Option<(String, Vec<Beside>)> {
    if !source.lines().any(|line| directive(line).is_some_and(|rest| rest.starts_with("if"))) {
        return None;
    }
    let offsets = Utf16Offsets::new(source);
    let (mut text, mut left_out) = (String::with_capacity(source.len()), Vec::new());
    // What the text itself says about symbols.
    let mut own = HashMap::new();
    // For each `#if` around the line: whether its current arm is read, whether no later one can be, and where it stands.
    let mut arms: Vec<(bool, bool, u32)> = Vec::new();
    let is_read = |arms: &[(bool, bool, u32)]| arms.last().is_none_or(|(is_read, ..)| *is_read);
    let mut at = 0;
    for line in source.split_inclusive('\n') {
        let rest = at_line(line, root, at).unwrap_or_default();
        let (word, condition) = rest.split_at(rest.find(|each: char| !each.is_alphabetic()).unwrap_or(rest.len()));
        let is_on = is_read(&arms);
        let holds = |own: &HashMap<&str, bool>| {
            holds(condition, &|symbol| own.get(symbol).copied().unwrap_or_else(|| has(symbol)))
        };
        let is_arm = match word {
            "if" => {
                let holds = holds(&own);
                arms.push((is_on && holds == Some(true), holds != Some(false), offsets.at(at)));
                true
            }
            "elif" | "else" => arms.pop().is_some_and(|(_, is_done, start)| {
                let holds = match word {
                    _ if is_done => Some(false),
                    "else" => Some(true),
                    _ => holds(&own),
                };
                arms.push((is_read(&arms) && holds == Some(true), is_done || holds != Some(false), start));
                true
            }),
            "endif" => arms.pop().is_some(),
            _ => false,
        };
        if is_on && matches!(word, "define" | "undef") {
            own.insert(condition.trim(), word == "define");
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
        // The outermost unread arm belongs to an `#if` that stands in the text that is read.
        let left_out_of = arms.iter().find(|(is_read, ..)| !is_read).map(|(.., start)| *start);
        if !is_arm && !is_on {
            left_out.extend(words(line).map(|word| {
                let span = Span { start: offsets.at(at + word.start), end: offsets.at(at + word.end) };
                // `Fill(size: 1)` can name the parameter of any function.
                let is_key = source[at + word.end..].trim_start().starts_with(':');
                Beside { left_out_of, is_key, ..Beside::new(&line[word], span) }
            }));
        }
        at += line.len();
    }
    Some((text, left_out))
}

/// What stands behind the `#` of a line. A byte order mark can stand in front of the first one.
fn directive(line: &str) -> Option<&str> {
    let is_blank = |each: char| each.is_whitespace() || each == '\u{feff}';
    line.trim_start_matches(is_blank).strip_prefix('#').map(str::trim)
}

/// Whether a condition holds: `A && (!B || C)`. Nothing if nobody can tell, as with `A == B`, which nobody writes.
fn holds(condition: &str, has: &dyn Fn(&str) -> bool) -> Option<bool> {
    let mut rest = condition.split("//").next().unwrap_or_default();
    either(&mut rest, has, MAX_DEPTH).filter(|_| rest.trim().is_empty())
}

fn take(rest: &mut &str, sign: &str) -> bool {
    let after = rest.trim_start().strip_prefix(sign);
    after.map(|after| *rest = after).is_some()
}

fn either(rest: &mut &str, has: &dyn Fn(&str) -> bool, room: u32) -> Option<bool> {
    let mut found = both(rest, has, room)?;
    while take(rest, "||") {
        found |= both(rest, has, room)?;
    }
    Some(found)
}

fn both(rest: &mut &str, has: &dyn Fn(&str) -> bool, room: u32) -> Option<bool> {
    let mut found = single(rest, has, room)?;
    while take(rest, "&&") {
        found &= single(rest, has, room)?;
    }
    Some(found)
}

fn single(rest: &mut &str, has: &dyn Fn(&str) -> bool, room: u32) -> Option<bool> {
    let room = room.checked_sub(1)?;
    if take(rest, "!") {
        return single(rest, has, room).map(|found| !found);
    }
    if take(rest, "(") {
        let found = either(rest, has, room);
        take(rest, ")");
        return found;
    }
    let start = rest.trim_start();
    let end = start.find(|each: char| !each.is_alphanumeric() && each != '_').unwrap_or(start.len());
    let (symbol, after) = start.split_at(end);
    *rest = after;
    Some(symbol == "true" || symbol != "false" && has(symbol))
}

#[cfg(test)]
mod tests {
    use super::holds;

    #[test]
    fn a_condition_is_read_like_an_expression() {
        let has = |symbol: &str| matches!(symbol, "NET" | "NET8_0");
        let holds = |condition: &str| holds(condition, &has);
        for condition in ["NET", " NET && NET8_0 // both", "!DEBUG", "(DEBUG || NET) && !DEBUG"] {
            assert_eq!(holds(condition), Some(true), "{condition}");
        }
        for condition in ["DEBUG", "!NET", "NET && DEBUG", "!(DEBUG || NET)", "false", ""] {
            assert_eq!(holds(condition), Some(false), "{condition}");
        }
        assert_eq!(holds("NET != true"), None);
        // One that nobody would write must not end the process.
        for sign in ["(", "!", "!("] {
            assert_eq!(holds(&format!("{}NET", sign.repeat(100_000))), None, "{sign}");
        }
    }
}
