//! What the parser reads in place of a text that it cannot read because of macros.
//!
//! No grammar knows what a macro stands for. The parser gets blanks or a `;` in three places, if it then fails on less:
//! - a macro in front of a declaration, which is a word too many: `KIT_API int size();`,
//! - a macro that is a whole line and has no `;`: `KIT_BEGIN`, `KIT_WARNING(4100)`,
//! - `static` in front of a macro with arguments: `static KIT_VALUE(name, 3);`.
//!
//! Approved for these three forms alone, and to look at nothing but the tokens of the tree. Another form needs the approval
//! of the maintainer again.

use super::*;

/// What a token is to those beside it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Token {
    /// A name that is written like most macros.
    Loud,
    Name,
    /// A word that starts a declaration: `static`.
    Front,
    /// A type that the language has itself: `int`.
    Plain,
    /// `class`, `struct`, `union` or `enum`, behind which the grammar expects a macro.
    Class,
    /// `const`, or what else can stand behind the head of a function.
    Const,
    /// The end of a statement or of a line for the preprocessor.
    End,
    Sign(u8),
}

use Token::{Class, Const, End, Front, Loud, Name as Quiet, Plain, Sign};

const FRONTS: &str = "constexpr explicit extern friend inline static template typedef typename using virtual";
/// Words of the language that are neither a name nor the start of a declaration.
const FLOW: &str = "case catch default delete do else for goto if new operator return sizeof switch throw while";

/// Whether a name is written like most macros.
pub(crate) fn is_loud(name: &str) -> bool {
    name.len() > 1 && !name.contains(|each: char| each.is_lowercase()) && name.contains(char::is_alphabetic)
}

fn token_of(kind: &str, text: &str, is_directive: bool) -> Token {
    match text {
        _ if is_directive => End,
        ";" | "{" | "}" => End,
        "class" | "enum" | "struct" | "union" => Class,
        "const" | "final" | "noexcept" | "override" | "volatile" => Const,
        "auto" | "long" | "short" | "signed" | "unsigned" => Plain,
        _ if kind == "primitive_type" => Plain,
        _ if FRONTS.split_whitespace().any(|word| word == text) => Front,
        _ if FLOW.split_whitespace().any(|word| word == text) => Sign(0),
        _ if !text.starts_with(|each: char| each.is_alphabetic() || each == '_') => Sign(text.as_bytes()[0]),
        _ if is_loud(text) => Loud,
        _ => Quiet,
    }
}

/// A token, where it stands, its line, and where the next token or comment starts.
struct Placed {
    token: Token,
    range: std::ops::Range<usize>,
    line: usize,
    next: usize,
}

pub(crate) fn mended(text: &str, root: Node) -> Option<Mended> {
    if !root.has_error() {
        return None;
    }
    let is_cpp = root.language().id_for_node_kind("namespace_definition", true) != 0;
    let language = if is_cpp { Language::Cpp } else { Language::C };
    let tokens = tokens(text, root);
    let mut mender = Mender {
        text, mended: text.as_bytes().to_vec(), names: Vec::new(), classes: classes(text, &tokens), tokens, is_changed: false,
        before: [End, End], open: Vec::new(), is_flow: false, skipped: 0, ended: 0,
    };
    (1..mender.tokens.len() - AHEAD).for_each(|at| mender.step(at));
    let mended = String::from_utf8(mender.mended).ok().filter(|_| mender.is_changed)?;
    let is_better = defects(language, &mended)?.0 < defects(language, text)?.0;
    is_better.then_some(Mended { text: mended, names: mender.names })
}

/// How far a rule looks ahead of a token. So many stand behind the last one of the text.
const AHEAD: usize = 3;

/// How many tokens the arguments of a macro can have.
const MAX_ARGUMENTS: usize = 256;

fn tokens(text: &str, root: Node) -> Vec<Placed> {
    let edge = |line| Placed { token: End, range: 0..0, line, next: 0 };
    let (mut tokens, mut directive) = (vec![edge(0)], None);
    each_node(root, |node| {
        let range = node.byte_range();
        if node.child_count() > 0 || range.is_empty() {
            return;
        }
        if let Some(last) = tokens.last_mut().filter(|last| last.next == usize::MAX) {
            last.next = range.start;
        }
        if node.kind() == "comment" {
            return;
        }
        let line = node.start_position().row;
        if text[range.clone()].starts_with('#') {
            directive = Some(line);
        }
        let is_directive = node.kind() == "preproc_arg" || directive == Some(line);
        tokens.push(Placed { token: token_of(node.kind(), &text[range.clone()], is_directive), range, line, next: usize::MAX });
    });
    tokens.extend([(); AHEAD].map(|()| edge(usize::MAX)));
    tokens
}

/// The names that the text has a `class` or the like for.
fn classes<'t>(text: &'t str, tokens: &[Placed]) -> HashSet<&'t str> {
    let named = tokens.windows(4).filter_map(|near| {
        let name = near.iter().skip(1).find(|near| near.token != Loud).filter(|near| near.token == Quiet);
        name.filter(|_| near[0].token == Class).map(|name| &text[name.range.clone()])
    });
    named.collect()
}

struct Mender<'t> {
    text: &'t str,
    mended: Vec<u8>,
    /// The names that the parser gets blanks for.
    names: Vec<std::ops::Range<usize>>,
    is_changed: bool,
    tokens: Vec<Placed>,
    classes: HashSet<&'t str>,
    /// What stands before the current token, without what has been taken out.
    before: [Token; 2],
    /// For each open bracket, whether it belongs to an `if` or the like. Then a statement can follow it.
    open: Vec<bool>,
    is_flow: bool,
    /// Up to where the tokens are taken out, and which one ends a statement.
    skipped: usize,
    ended: usize,
}

impl Mender<'_> {
    fn text_of(&self, at: usize) -> &str {
        &self.text[self.tokens[at].range.clone()]
    }

    fn step(&mut self, at: usize) {
        if at < self.skipped {
            return;
        }
        let [token, next, second] = [0, 1, 2].map(|far| self.tokens[at + far].token);
        match token {
            Loud => return self.name(at),
            Sign(b'(') => self.open.push(self.before[1] == Sign(0)),
            Sign(b')') => self.is_flow = self.open.pop().unwrap_or_default(),
            // `static KIT_VALUE(name, 3, "text");`
            Front if next == Loud && second == Sign(b'(') && self.before[1] == End && self.text_of(at) == "static" => {
                self.blank(at, at);
                return;
            }
            _ => {}
        }
        self.before = if at == self.ended { [End, End] } else { [self.before[1], token] };
    }

    /// Takes out the tokens from one to another.
    fn blank(&mut self, from: usize, to: usize) {
        let taken = (from..=to).filter(|at| matches!(self.tokens[*at].token, Loud | Quiet) && !self.is_text(*at));
        let names: Vec<_> = taken.map(|at| self.tokens[at].range.clone()).collect();
        self.names.extend(names);
        let range = self.tokens[from].range.start..self.tokens[to].range.end;
        self.mended[range].iter_mut().filter(|each| !each.is_ascii_control()).for_each(|each| *each = b' ');
        (self.skipped, self.is_changed) = (to + 1, true);
    }

    /// A name that is written like a macro, with the arguments behind it.
    fn name(&mut self, at: usize) {
        let close = self.closing(at + 1).filter(|_| self.tokens[at + 1].token == Sign(b'('));
        let last = close.unwrap_or(at);
        let before = self.before[1];
        let end = self.tokens[last].range.end;
        // At the end of the text there is no place for the `;`.
        if end < self.mended.len() && self.is_alone(at, last) {
            self.mended[end] = b';';
            self.is_changed = true;
            if close.is_some_and(|close| self.is_pragma(at + 2, close)) {
                self.blank(at + 2, last - 1);
            }
            (self.before, self.ended) = if close.is_some() { ([before, Loud], last) } else { ([End, End], 0) };
        } else if self.is_in_front(at, last) {
            self.blank(at, last);
        } else {
            self.before = [before, Loud];
        }
    }

    /// Whether a macro stands in front of a declaration.
    fn is_in_front(&self, at: usize, last: usize) -> bool {
        let [next, second, third] = [1, 2, AHEAD].map(|far| self.tokens[at + far].token);
        let ([far, before], behind) = (self.before, self.tokens[last + 1].token);
        let is_behind = !self.is_flow && (before == Sign(b')') || [far, before] == [Sign(b')'), Const]);
        if is_behind || matches!(before, Class | Quiet | Sign(b'.' | b'(' | b',' | b'-')) {
            return false;
        }
        let is_type = |token| matches!(token, Class | Const | Front | Loud | Plain | Quiet);
        let is_front = matches!(before, End | Front | Plain | Sign(b'>' | b':'));
        match next {
            Class | Front | Plain => true,
            Const => is_type(second) && (is_type(third) || matches!(third, Sign(b'*' | b'&'))),
            Loud | Quiet if is_front || before == Sign(b']') => match second {
                Sign(b'*' | b'&' | b'<' | b':') => true,
                // Without a type in front it is the name of a constructor.
                Sign(b'(') => before == Plain || self.classes.contains(self.text_of(at + 1)),
                _ => is_type(second),
            },
            Quiet => matches!(before, Sign(b'*' | b'&')) && second == Sign(b'('),
            Sign(b'~') => is_front,
            Sign(0) => is_front && self.text_of(at + 1) == "operator",
            // `KIT_TRY {`
            End => before == End && self.tokens[last + 1].line == self.tokens[last].line && self.text_of(at + 1) == "{",
            // `KIT_OLD("since 3") void lock();`
            Sign(b'(') if last == at => false,
            Sign(b'(') if before == Sign(b'>') => is_type(behind),
            Sign(b'(') => is_front && matches!(behind, Class | Front | Plain),
            _ => false,
        }
    }

    /// Whether a macro stands as a statement of its own that has no `;`. Behind it is room for one.
    fn is_alone(&self, at: usize, last: usize) -> bool {
        let is_first = matches!(self.before[1], End | Sign(b':')) && self.tokens[at - 1].line < self.tokens[at].line;
        let (own, behind) = (&self.tokens[last], &self.tokens[last + 1]);
        let can_follow = match behind.token {
            Sign(sign) => b"\0~[#".contains(&sign),
            End => self.text_of(last + 1) != "{",
            // `KIT_API(int)` and in the next line the function that has the type.
            Quiet if last > at => self.tokens[last + 2].token != Sign(b'('),
            _ => true,
        };
        is_first && can_follow && behind.line > own.line && own.next > own.range.end
    }

    /// Whether a word is what a text says: `KIT_TRACE(row, "ok")`.
    fn is_text(&self, at: usize) -> bool {
        [at - 1, at + 1].iter().all(|beside| self.tokens[*beside].token == Sign(b'"'))
    }

    /// Whether these are no arguments that code can have: `KIT_PRAGMA(diagnostic ignored "-Wall")`.
    fn is_pragma(&self, from: usize, to: usize) -> bool {
        let is_odd = |at: usize| match self.tokens[at].token {
            Quiet => self.tokens[at + 1].token == Sign(b'"') && !self.is_text(at),
            Sign(b':') => self.text_of(at) == ":",
            _ => false,
        };
        from < to && (from..to).any(is_odd)
    }

    /// The bracket that closes the one at a place among the tokens.
    fn closing(&self, open: usize) -> Option<usize> {
        let (mut round, mut pointed) = (0, 0);
        (open..self.tokens.len()).take(MAX_ARGUMENTS).find(|at| {
            match self.tokens[*at].token {
                Sign(b'(') => round += 1,
                Sign(b')') => round -= 1,
                Sign(b'<') if round == 0 => pointed += 1,
                Sign(b'>') if round == 0 => pointed -= self.tokens[*at].range.len() as i32,
                _ => {}
            }
            round <= 0 && pointed <= 0
        })
    }
}
