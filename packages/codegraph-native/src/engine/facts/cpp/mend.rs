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

/// A token with where it stands and where its line starts.
type Placed = (Token, std::ops::Range<usize>, usize);

/// Whether a text has `class KIT_API Row {};`, which a parser takes for a variable without a complaint.
fn has_empty_class(text: &str) -> bool {
    text.split("class ").skip(1).any(|rest| {
        let mut words = rest.split_whitespace();
        let body = words.next().filter(|word| is_loud(word)).and(words.nth(1)).unwrap_or_default();
        body.starts_with("{}") || body == "{" && words.next().is_some_and(|end| end.starts_with('}'))
    })
}

pub(crate) fn mended(text: &str, root: Node) -> Option<String> {
    if !root.has_error() && !has_empty_class(text) {
        return None;
    }
    let is_cpp = root.language().id_for_node_kind("namespace_definition", true) != 0;
    let language = if is_cpp { Language::Cpp } else { Language::C };
    let tokens = tokens(text, root);
    let mended = text.as_bytes().to_vec();
    let mut mender = Mender {
        text, is_cpp, mended, classes: classes(text, &tokens), tokens, is_changed: false, before: [End, End], open: Vec::new(),
        is_flow: false, head: 0, skipped: 0, ended: 0,
    };
    (1..mender.tokens.len() - AHEAD).for_each(|at| mender.step(at));
    let mended = String::from_utf8(mender.mended).ok().filter(|_| mender.is_changed)?;
    let is_better = defects(language, &mended)?.0 < defects(language, text)?.0;
    is_better.then_some(mended)
}

/// How far a rule looks ahead of a token. So many stand behind the last one of the text.
const AHEAD: usize = 3;

/// How many tokens the arguments of a macro can have.
const MAX_ARGUMENTS: usize = 256;

fn tokens(text: &str, root: Node) -> Vec<Placed> {
    let mut tokens = vec![(End, 0..0, 0)];
    let (mut line, mut last) = (0, 0);
    each_node(root, |node| {
        if node.child_count() == 0 && node.kind() != "comment" && node.start_byte() < node.end_byte() {
            line = text[last..node.start_byte()].rfind('\n').map_or(line, |end| last + end + 1);
            last = node.start_byte();
            let is_directive = node.kind() == "preproc_arg" || text[line..].trim_start().starts_with('#');
            tokens.push((token_of(node.kind(), &text[node.byte_range()], is_directive), node.byte_range(), line));
        }
    });
    tokens.extend([const { (End, 0..0, usize::MAX) }; AHEAD]);
    tokens
}

/// The names that the text has a `class` or the like for.
fn classes<'t>(text: &'t str, tokens: &[Placed]) -> HashSet<&'t str> {
    let named = tokens.windows(4).filter_map(|near| {
        let name = near.iter().skip(1).find(|(token, ..)| *token != Loud).filter(|(token, ..)| *token == Quiet);
        name.filter(|_| near[0].0 == Class).map(|(_, range, _)| &text[range.clone()])
    });
    named.collect()
}

struct Mender<'t> {
    text: &'t str,
    is_cpp: bool,
    mended: Vec<u8>,
    is_changed: bool,
    tokens: Vec<Placed>,
    classes: HashSet<&'t str>,
    /// What stands before the current token, without what has been taken out.
    before: [Token; 2],
    /// For each open bracket, whether it belongs to an `if` or the like. Then a statement can follow it.
    open: Vec<bool>,
    is_flow: bool,
    /// Where the current `template <>` ends, up to where the tokens are taken out, and which one ends a statement.
    head: usize,
    skipped: usize,
    ended: usize,
}

impl Mender<'_> {
    fn text_of(&self, at: usize) -> &str {
        &self.text[self.tokens[at].1.clone()]
    }

    fn step(&mut self, at: usize) {
        if at < self.skipped {
            return;
        }
        if self.tokens[at].0 == Loud {
            self.name(at);
            return;
        }
        let (token, next, second) = (self.tokens[at].0, self.tokens[at + 1].0, self.tokens[at + 2].0);
        match token {
            Sign(b'(') => self.open.push(self.before[1] == Sign(0)),
            Sign(b')') => self.is_flow = self.open.pop().unwrap_or_default(),
            Front if next == Sign(b'<') && self.text_of(at) == "template" => self.head = self.closing(at + 1).unwrap_or(0),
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
        let range = self.tokens[from].1.start..self.tokens[to].1.end;
        self.mended[range].iter_mut().filter(|each| !each.is_ascii_control()).for_each(|each| *each = b' ');
        (self.skipped, self.is_changed) = (to + 1, true);
    }

    /// A name that is written like a macro, with the arguments behind it.
    fn name(&mut self, at: usize) {
        let [next, second, third] = [1, 2, AHEAD].map(|far| self.tokens[at + far].0);
        let [far, before] = self.before;
        let close = self.closing(at + 1).filter(|_| next == Sign(b'('));
        let last = close.unwrap_or(at);
        let (behind, is_last) = (self.tokens[last + 1].0, self.tokens[last + 1].2 > self.tokens[last].2);
        let range = self.tokens[at].1.clone();
        if at < self.head && close.is_some() && matches!(before, Sign(b'<' | b',')) && range.len() >= "int =".len() {
            // `template <typename T, KIT_ENABLE_IF(is_kit<T>::value)>`
            self.mended[range.clone()].fill(b' ');
            self.mended[range.start..range.start + 3].copy_from_slice(b"int");
            self.mended[range.end - 1] = b'=';
            (self.before, self.is_changed) = ([before, Quiet], true);
            return;
        }
        if self.is_alone(at, last) {
            self.mended[self.tokens[last].1.end] = b';';
            self.is_changed = true;
            if close.is_some_and(|close| self.is_pragma(at + 2, close)) {
                self.blank(at + 2, last - 1);
            }
            (self.before, self.ended) = if close.is_some() { ([before, Loud], last) } else { ([End, End], 0) };
            return;
        }
        let is_type = |token| matches!(token, Class | Const | Front | Loud | Plain | Quiet);
        let is_front = matches!(before, End | Front | Plain | Sign(b'>' | b':'));
        let is_behind = !self.is_flow && (before == Sign(b')') || [far, before] == [Sign(b')'), Const]);
        let is_extra = match (before, next) {
            // `class KIT_API Row {};`, but not `struct SIZE size{};`
            (Class, Quiet) => self.text_of(at - 1) == "class" && self.text_of(at + 2) == "{" && self.text_of(at + AHEAD) == "}",
            (Class | Sign(b'.' | b'(' | b',' | b'-'), _) => false,
            (_, Class | Front | Plain) => true,
            (_, Const) => is_type(second) && (is_type(third) || matches!(third, Sign(b'*' | b'&'))),
            (_, Loud | Quiet) if is_front || before == Sign(b']') => match second {
                Sign(b'*' | b'&' | b'<' | b':') => true,
                // Without a type in front it is the name of a constructor.
                Sign(b'(') => before == Plain || self.classes.contains(self.text_of(at + 1)),
                _ => is_type(second),
            },
            (Quiet | Sign(b'*' | b'&'), Quiet) => second == Sign(b'('),
            (_, Sign(b'~')) => is_front,
            (_, Sign(0)) => is_front && self.text_of(at + 1) == "operator",
            (Quiet, Sign(b')' | b',')) => matches!(far, Front | Loud | Plain | Quiet | Sign(b'*' | b'&' | b'>')),
            (_, Sign(b':' | b'=' | b'-')) => is_behind,
            // `KIT_TRY {`
            (_, End) => (is_behind || before == End && !is_last) && self.text_of(at + 1) == "{",
            // `void lock() KIT_LOCKS(mutex) {}`
            (_, Sign(b'(')) if is_behind => behind == Loud || matches!(self.text_of(last + 1), "{" | ";" | ":"),
            // `KIT_OLD("since 3") void lock();`
            (Sign(b'>'), Sign(b'(')) => close.is_some() && is_type(behind),
            (_, Sign(b'(')) => is_front && close.is_some() && matches!(behind, Class | Front | Plain),
            _ => false,
        };
        if is_extra {
            self.blank(at, last);
            return;
        }
        // `typedef KIT_REMOVE_CONST(Row) Plain;`
        let is_before_name = matches!(behind, Loud | Quiet | Sign(b'*' | b'&')) && !is_last;
        if self.is_cpp && close.is_some() && is_before_name && matches!(before, Front | Const) {
            let [open, close] = [at + 1, last].map(|at| self.tokens[at].1.start);
            (self.mended[open], self.mended[close], self.is_changed) = (b'<', b'>', true);
        }
        self.before = [before, Loud];
    }

    /// Whether a macro stands as a statement of its own that has no `;`.
    fn is_alone(&self, at: usize, last: usize) -> bool {
        let is_first = matches!(self.before[1], End | Sign(b':')) && self.tokens[at - 1].2 < self.tokens[at].2;
        let (behind, line, end) = (self.tokens[last + 1].0, self.tokens[last].2, self.tokens[last].1.end);
        let can_follow = match behind {
            Sign(sign) => b"\0~[#".contains(&sign),
            End => self.text_of(last + 1) != "{",
            // `KIT_API(int)` and in the next line the function that has the type.
            Quiet if last > at => self.tokens[last + 2].0 != Sign(b'('),
            _ => true,
        };
        is_first && can_follow && self.tokens[last + 1].2 > line && self.text[end..].starts_with(char::is_whitespace)
    }

    /// Whether these are no arguments that code can have: `KIT_PRAGMA(diagnostic ignored "-Wall")`.
    fn is_pragma(&self, from: usize, to: usize) -> bool {
        let is_odd = |at: usize| match self.tokens[at].0 {
            Quiet => self.tokens[at + 1].0 == Sign(b'"'),
            Sign(b':') => self.text_of(at) == ":",
            _ => false,
        };
        from < to && (from..to).any(is_odd)
    }

    /// The bracket that closes the one at a place among the tokens.
    fn closing(&self, open: usize) -> Option<usize> {
        let (mut round, mut pointed) = (0, 0);
        (open..self.tokens.len()).take(MAX_ARGUMENTS).find(|at| {
            match self.tokens[*at].0 {
                Sign(b'(') => round += 1,
                Sign(b')') => round -= 1,
                Sign(b'<') if round == 0 => pointed += 1,
                Sign(b'>') if round == 0 => pointed -= self.tokens[*at].1.len() as i32,
                _ => {}
            }
            round <= 0 && pointed <= 0
        })
    }
}

/// The words of the text that no token of the tree has, because the parser got blanks in their place, and those that it
/// has passed over inside a form that is whole otherwise.
pub(super) fn hidden(text: &str, root: Node, builder: &Builder) -> Vec<Beside> {
    let (mut found, mut last, mut broken) = (Vec::new(), 0, 0);
    let uses = builder.facts.uses.as_slice();
    each_node(root, |node| {
        broken = broken.max(if node.is_error() { node.end_byte() } else { 0 });
        if node.child_count() > 0 || node.is_error() {
            return;
        }
        if node.start_byte() < broken && node.kind().ends_with("identifier") {
            let span = builder.byte_span(&node.byte_range());
            if uses.binary_search_by_key(&span.start, |each| each.span.start).is_err() {
                found.push(Beside { is_bare: true, ..Beside::new(&text[node.byte_range()], span) });
            }
        }
        let gap = &text[last.min(node.start_byte())..node.start_byte()];
        if !gap.trim().is_empty() {
            let is_part = |each: char| each.is_alphanumeric() || each == '_';
            let is_name = |word: &std::ops::Range<usize>| {
                // `int =` can stand in place of a macro, and leaves the middle of its name here.
                let is_whole = !text[..last + word.start].ends_with(is_part) && !text[last + word.end..].starts_with(is_part);
                let is_quoted = gap[..word.start].matches('"').count() % 2 == 1;
                is_whole && !is_quoted && !matches!(token_of("", &gap[word.clone()], false), Class | Const | Front | Plain | Sign(_))
            };
            found.extend(words(gap).filter(is_name).map(|word| {
                let span = builder.byte_span(&(last + word.start..last + word.end));
                Beside { is_bare: true, ..Beside::new(&gap[word], span) }
            }));
        }
        last = last.max(node.end_byte());
    });
    found
}
