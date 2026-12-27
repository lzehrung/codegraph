//! The one spelling under which a name is known, however the source writes it.

use std::borrow::Cow;

/// The name in an identifier or between the quotes of a string: `r\u0075n` is `run`.
pub(super) fn canonical(written: &str) -> Cow<'_, str> {
    if written.contains('\\') {
        Cow::Owned(unescape(written))
    } else {
        Cow::Borrowed(written)
    }
}

fn unescape(written: &str) -> String {
    let mut units = Vec::with_capacity(written.len());
    let mut rest = written.chars();
    while let Some(each) = rest.next() {
        let meant = match each {
            '\\' => escaped(&mut rest),
            _ => Some(u32::from(each)),
        };
        // Two escapes can be the halves of one character, so the text is put together from UTF-16 units.
        if let Some(each) = meant.map(|code| char::from_u32(code).ok_or(code as u16)) {
            match each {
                Ok(character) => units.extend_from_slice(character.encode_utf16(&mut [0; 2])),
                Err(half) => units.push(half),
            }
        }
    }
    String::from_utf16_lossy(&units)
}

/// What stands behind a backslash, or nothing for a line that goes on.
fn escaped(rest: &mut std::str::Chars) -> Option<u32> {
    let next = rest.next()?;
    let digits = match next {
        'x' => 2,
        'u' if rest.as_str().starts_with('{') => {
            let (code, after) = rest.as_str()[1..].split_once('}')?;
            let code = u32::from_str_radix(code, 16).ok();
            *rest = after.chars();
            return code;
        }
        'u' => 4,
        '\n' | '\u{2028}' | '\u{2029}' => return None,
        '\r' => {
            *rest = rest.as_str().strip_prefix('\n').unwrap_or(rest.as_str()).chars();
            return None;
        }
        _ => {
            let control = [('n', 10), ('t', 9), ('r', 13), ('b', 8), ('f', 12), ('v', 11), ('0', 0)];
            return Some(control.iter().find(|(letter, _)| *letter == next).map_or(u32::from(next), |(_, code)| *code));
        }
    };
    let code = u32::from_str_radix(rest.as_str().get(..digits)?, 16).ok()?;
    *rest = rest.as_str()[digits..].chars();
    Some(code)
}

/// The words in text that has no syntax, as byte ranges. A word is whatever some language could read as a name.
pub(super) fn words(text: &str) -> impl Iterator<Item = std::ops::Range<usize>> + use<'_> {
    let mut at = 0;
    let each = std::iter::from_fn(move || {
        let start = at + text[at..].find(starts_word)?;
        at = start + word_length(&text[start..]);
        Some(start..at)
    });
    // A backslash alone only joins two lines.
    each.filter(|word| text[word.clone()] != *"\\")
}

/// The length of the word at the start of a text. The braces of `\u{75}` belong to it.
fn word_length(text: &str) -> usize {
    let mut length = 0;
    loop {
        let rest = &text[length..];
        let code = rest
            .strip_prefix("\\u{")
            .and_then(|code| Some(&code[code.find(|each: char| !each.is_ascii_hexdigit())?..]));
        if let Some(after) = code.and_then(|code| code.strip_prefix('}')) {
            length = text.len() - after.len();
            continue;
        }
        match rest.chars().next() {
            Some(each) if length == 0 || goes_on(each) => length += each.len_utf8(),
            _ => return length,
        }
    }
}

pub(super) fn starts_word(each: char) -> bool {
    matches!(each, '_' | '$' | '#' | '\\') || unicode_ident::is_xid_start(each)
}

fn goes_on(each: char) -> bool {
    // The digits of an escape belong to the word around it.
    matches!(each, '$' | '\\' | '\u{200c}' | '\u{200d}') || unicode_ident::is_xid_continue(each)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_way_to_write_a_name_is_one_spelling() {
        for written in ["run", r"r\u0075n", r"\u{72}un", r"\x72un", "r\\\nun", "r\\\r\nun"] {
            assert_eq!(canonical(written), "run", "{written}");
        }
        assert_eq!(canonical(r"\uD83D\uDE00\'\n"), "\u{1f600}'\n");
    }

    #[test]
    fn words_are_found_in_text_without_syntax() {
        let text = r"run(größe, #key 12ab) r\u{75}n+\u{72}un x\u{7 5}";
        let found: Vec<_> = words(text).map(|at| &text[at]).collect();
        assert_eq!(found, ["run", "größe", "#key", "ab", r"r\u{75}n", r"\u{72}un", r"x\u"]);
    }
}
