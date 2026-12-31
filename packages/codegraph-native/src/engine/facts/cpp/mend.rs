//! What the parser reads in place of a text that it cannot read because of macros.
//!
//! No grammar knows what a macro stands for. `KIT_BEGIN` alone on its line has no `;`, and `KIT_API int size();` has a word
//! too many. The parser gets a `;` or blanks there, each as long as what it takes the place of, if it then fails on less.

use super::*;

/// What a token is to those beside it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Token {
    /// A name that is written like most macros.
    Loud,
    Name,
    /// A word that starts a declaration or a type: `static`, `int`.
    Front,
    /// `class`, `struct`, `union` or `enum`, behind which the grammar expects a macro.
    Class,
    Const,
    /// The end of a statement or of a line for the preprocessor.
    End,
    Sign(u8),
}

use Token::{Class, Const, End, Front, Loud, Name as Quiet, Sign};

const FRONTS: &str = "auto bool char constexpr double explicit extern float friend inline int long short signed static \
    template typedef typename unsigned using virtual void";
/// Words of the language that are neither a name nor the start of a declaration.
const FLOW: &str = "case catch default delete do else for goto if new operator return sizeof switch throw while";

/// Whether a name is written like most macros.
fn is_loud(name: &str) -> bool {
    name.len() > 1 && !name.contains(|each: char| each.is_lowercase()) && name.contains(char::is_alphabetic)
}

fn token_of(kind: &str, text: &str, is_directive: bool) -> Token {
    match text {
        _ if is_directive => End,
        ";" | "{" | "}" => End,
        "class" | "enum" | "struct" | "union" => Class,
        "const" | "volatile" => Const,
        _ if kind == "primitive_type" || FRONTS.split_whitespace().any(|word| word == text) => Front,
        _ if FLOW.split_whitespace().any(|word| word == text) => Sign(0),
        _ if !text.starts_with(|each: char| each.is_alphabetic() || each == '_') => Sign(text.as_bytes()[0]),
        _ if is_loud(text) => Loud,
        _ => Quiet,
    }
}

pub(crate) fn mended(text: &str, root: Node) -> Option<String> {
    if !root.has_error() {
        return None;
    }
    let is_cpp = root.language().id_for_node_kind("namespace_definition", true) != 0;
    let language = if is_cpp { Language::Cpp } else { Language::C };
    let line_of = |at: usize| text[..at].rfind('\n').map_or(0, |end| end + 1);
    let mut tokens = vec![(End, 0..0, 0)];
    each_node(root, |node| {
        if node.child_count() == 0 && node.kind() != "comment" && node.start_byte() < node.end_byte() {
            let line = line_of(node.start_byte());
            let is_directive = node.kind() == "preproc_arg" || text[line..].trim_start().starts_with('#');
            tokens.push((token_of(node.kind(), &text[node.byte_range()], is_directive), node.byte_range(), line));
        }
    });
    tokens.extend([const { (End, 0..0, usize::MAX) }; 3]);
    let classes: std::collections::HashSet<_> = tokens.windows(4).filter_map(|near| {
        let name = near.iter().skip(1).find(|(token, ..)| *token != Loud).filter(|(token, ..)| *token == Quiet);
        name.filter(|_| near[0].0 == Class).map(|(_, range, _)| &text[range.clone()])
    }).collect();
    let mut mended = text.as_bytes().to_vec();
    let mut is_changed = false;
    // What stands before the current token, without what has been taken out.
    let mut before = [End, End];
    // For each open bracket, whether it belongs to an `if` or the like. Then a statement can follow it.
    let (mut open, mut is_flow) = (Vec::new(), false);
    let mut skipped = 0;
    for at in 1..tokens.len() - 3 {
        let (token, range, line) = &tokens[at];
        if at < skipped {
            continue;
        }
        let of = |far: usize| &text[tokens[at + far].1.clone()];
        let [next, second, third] = [1, 2, 3].map(|far| tokens[at + far].0);
        if *token != Loud {
            match token {
                Sign(b'(') => open.push(before[1] == Sign(0)),
                Sign(b')') => is_flow = open.pop().unwrap_or_default(),
                _ => {}
            }
            // `static KIT_VALUE(name, 3, "text");`
            if *token == Front && next == Loud && second == Sign(b'(') && before[1] == End && of(0) == "static" {
                mended[range.clone()].fill(b' ');
                is_changed = true;
            } else {
                before = [before[1], *token];
            }
            continue;
        }
        let is_free = matches!(before[1], End | Sign(b':'));
        let is_last = tokens[at + 1].2 > *line;
        let is_alone = is_free && is_last && tokens[at - 1].2 < *line && !matches!(next, Sign(sign) if !b"\0~[#".contains(&sign));
        if is_alone && text[range.end..].starts_with(char::is_whitespace) {
            (mended[range.end], is_changed) = (b';', true);
            before = [End, End];
            continue;
        }
        let is_type = |token| matches!(token, Class | Const | Front | Loud | Quiet);
        let is_behind = before[1] == Sign(b')') && !is_flow;
        let is_extra = match (before[1], next) {
            (Class | Sign(b'.' | b'(' | b',' | b'-'), _) => false,
            (_, Front | Class) => true,
            (_, Const) => is_type(second) && (is_type(third) || matches!(third, Sign(b'*' | b'&'))),
            (End | Front | Sign(b'>' | b':' | b']'), Loud | Quiet) if is_type(second) => true,
            (End | Front | Sign(b'>' | b':' | b']'), Loud | Quiet) if matches!(second, Sign(b'*' | b'&' | b'<' | b':')) => true,
            // A constructor has no type in front.
            (End | Front | Sign(b'>' | b':'), Quiet) if second == Sign(b'(') => classes.contains(of(1)),
            (Front | Quiet, Quiet) => second == Sign(b'('),
            (Quiet, Sign(b')' | b',')) => matches!(before[0], Front | Loud | Quiet | Sign(b'*' | b'&' | b'>')),
            (_, Sign(b':' | b'=' | b'-')) => is_behind,
            (_, End) => is_behind && of(1) == "{",
            _ => false,
        };
        // `void lock() KIT_LOCKS(mutex) {}`
        let close = (is_behind && next == Sign(b'(')).then(|| closing(&tokens, at + 1)).flatten();
        let close = close.filter(|close| matches!(&text[tokens[close + 1].1.clone()], "{" | ";" | ":"));
        if is_extra || close.is_some() {
            let last = close.unwrap_or(at);
            mended[range.start..tokens[last].1.end].iter_mut().filter(|each| !each.is_ascii_control()).for_each(|each| *each = b' ');
            (skipped, is_changed) = (last + 1, true);
        } else {
            before = [before[1], *token];
        }
    }
    let mended = String::from_utf8(mended).ok().filter(|_| is_changed)?;
    let is_better = defects(language, &mended)?.0 < defects(language, text)?.0;
    is_better.then_some(mended)
}

/// The bracket that closes the one at a place among the tokens.
fn closing(tokens: &[(Token, std::ops::Range<usize>, usize)], open: usize) -> Option<usize> {
    let mut depth = 0;
    tokens.iter().enumerate().skip(open).take(256).find_map(|(at, (token, ..))| {
        depth += i32::from(*token == Sign(b'(')) - i32::from(*token == Sign(b')'));
        (depth == 0).then_some(at)
    })
}

/// The words of the text that no token of the tree has, because the parser got blanks in their place.
pub(super) fn hidden(text: &str, root: Node, builder: &Builder) -> Vec<Beside> {
    let (mut found, mut last) = (Vec::new(), 0);
    each_node(root, |node| {
        if node.child_count() > 0 || node.is_error() {
            return;
        }
        let gap = &text[last.min(node.start_byte())..node.start_byte()];
        if !gap.trim().is_empty() {
            found.extend(words(gap).filter(|word| is_loud(&gap[word.clone()])).map(|word| {
                let span = builder.byte_span(&(last + word.start..last + word.end));
                Beside { is_bare: true, ..Beside::new(&gap[word], span) }
            }));
        }
        last = last.max(node.end_byte());
    });
    found
}
