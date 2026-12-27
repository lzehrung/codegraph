//! Names in comments that the compiler reads as code.

use std::ops::Range;

use super::super::spelling::words;

/// The tags behind which a type or an import needs no braces.
const BARE_TYPES: [&str; 8] = ["augments", "enum", "extends", "implements", "import", "template", "this", "type"];

/// The names in comments that the compiler reads: the function behind `@jsx`, which the elements of the file call,
/// and in JavaScript those of a written type and of a parameter, as in `@param {Type} name`. A name is marked if it
/// can only be the one of a parameter.
pub(super) fn names<'s>(comments: impl Iterator<Item = &'s str>, has_types: bool) -> Vec<(&'s str, bool)> {
    let mut found = Vec::new();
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

/// The file that `/// <reference path="./globals.d.ts" />` names. The other forms name packages.
pub(super) fn referenced(comment: &str) -> Option<&str> {
    let (tag, _) = comment.strip_prefix("///")?.trim_start().strip_prefix("<reference")?.split_once("/>")?;
    let written = tag.split_once("path")?.1.trim_start().strip_prefix('=')?.trim_start();
    let quote = written.chars().next().filter(|quote| matches!(quote, '"' | '\''))?;
    written[1..].split_once(quote).map(|(path, _)| path)
}

/// Whether a comment says which type the declaration or the value behind it has. `{const}` only keeps it as it is.
pub(super) fn gives_type(comment: &str) -> bool {
    let type_behind = |tag: &str| {
        let written = tag.strip_prefix("type").or_else(|| tag.strip_prefix("satisfies"))?.trim_start();
        Some(written.starts_with('{') && !written.starts_with("{const}"))
    };
    comment.starts_with("/**") && comment.split('@').skip(1).any(|tag| type_behind(tag).unwrap_or(false))
}

/// `{ name: Type }` and `(name: Type) => void` name a part of the written type itself. A line can start with a `*`.
fn is_label(written: &str, word: &Range<usize>) -> bool {
    let before = written[..word.start].trim_end().chars().next_back();
    let after = written[word.end..].trim_start();
    matches!(before, Some('{' | '(' | '[' | ',' | ';' | '*'))
        && after.strip_prefix('?').unwrap_or(after).trim_start().starts_with(':')
}
