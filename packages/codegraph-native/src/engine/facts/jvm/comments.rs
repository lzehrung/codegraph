//! Javadoc tags carry names, unlike ordinary prose. Read the same ranges for accounting and lowering.
use super::super::spelling::words;
use super::*;
use std::ops::Range;

#[derive(Clone, Copy)]
enum Role {
    Param,
    TypeParam,
    Type,
    Nested,
    Prefix,
    Root,
    Argument,
    Member(bool, Usage),
}

/// A single reference, with optional module prefix, member and argument list.
fn reference(text: &str, at: usize, inline: bool, out: &mut Vec<(Range<usize>, Role)>) {
    let start = out.len();
    let mut arguments = false;
    let mut before = None;
    let mut rest = &text[at..];
    if let Some((module, after)) = rest.split_once('/') {
        if module.chars().all(|c| c == '.' || unicode_ident::is_xid_continue(c)) {
            rest = after;
        }
    }
    while !rest.is_empty() {
        let Some(c) = rest.chars().next() else { break };
        match c {
            '(' => {
                arguments = true;
                before = None;
            }
            ')' if arguments => {
                rest = &rest[1..];
                arguments = false;
                break;
            }
            '.' | '#' => before = Some(c),
            ',' | '<' | '>' | '[' | ']' | '?' if arguments => before = None,
            '\n' if arguments => {
                rest = rest[1..].trim_start().trim_start_matches('*');
                continue;
            }
            c if c.is_whitespace() => {
                if !arguments && !matches!(before, Some('.' | '#')) {
                    break;
                }
            }
            c if c == '$' || unicode_ident::is_xid_start(c) => {
                let len = rest.find(|c| c != '$' && !unicode_ident::is_xid_continue(c)).unwrap_or(rest.len());
                if len == 0 {
                    break;
                }
                let start = text.len() - rest.len();
                let role = match before {
                    _ if arguments => Role::Argument,
                    Some('.') if rest[len..].starts_with('.') => Role::Prefix,
                    _ if rest[len..].starts_with('.') => Role::Root,
                    Some('#') => {
                        let usage = if rest[len..].starts_with('(') { Usage::Call(None) } else { Usage::Either };
                        Role::Member(text[at..start].trim() == "#", usage)
                    }
                    Some('.') => Role::Nested,
                    _ => Role::Type,
                };
                out.push((start..start + len, role));
                rest = &rest[len..];
                before = None;
                continue;
            }
            _ => break,
        }
        rest = &rest[c.len_utf8()..];
    }
    // A label needs a space. In `@see #read();` the semicolon is part of an invalid reference.
    if arguments || !(rest.is_empty() || rest.starts_with(char::is_whitespace) || inline && rest.starts_with('}')) {
        out.truncate(start);
    }
}

fn names(text: &str) -> Vec<(Range<usize>, Role)> {
    let mut found = Vec::new();
    if !text.starts_with("/**") {
        return found;
    }
    let text = text.strip_suffix("*/").unwrap_or(text);
    for (at, _) in text.match_indices('@') {
        let rest = &text[at + 1..];
        let Some(end) = rest.find(char::is_whitespace) else { continue };
        let tag = &rest[..end];
        // A reference may start after a line break and the leading stars of the next Javadoc line.
        let rest = rest[end..].trim_start_matches(|c: char| c.is_whitespace() || c == '*');
        let start = text.len() - rest.len();
        let inline = text[..at].ends_with('{');
        if !inline
            && !text[..at]
                .rsplit('\n')
                .next()
                .unwrap_or_default()
                .trim_matches(|c: char| c.is_whitespace() || c == '*' || c == '/')
                .is_empty()
        {
            continue;
        }
        match (inline, tag) {
            (false, "param") => {
                if let Some(range) = words(rest).next() {
                    let role = if rest.starts_with('<') { Role::TypeParam } else { Role::Param };
                    found.push((start + range.start..start + range.end, role));
                }
            }
            (true, "link" | "linkplain" | "value") | (false, "throws" | "exception" | "see" | "uses" | "provides") => {
                reference(text, start, inline, &mut found)
            }
            _ => {}
        }
    }
    found
}

pub(crate) fn names_in_comment(text: &str) -> Vec<Range<usize>> {
    names(text).into_iter().map(|(range, _)| range).collect()
}

impl Java<'_, '_> {
    pub(super) fn documented(&mut self, node: Node, around: ScopeId) {
        // An intervening line comment (for example a formatting directive) does not detach Javadoc.
        let comment = std::iter::successors(node.prev_named_sibling(), |previous| previous.prev_named_sibling())
            .take_while(|part| part.is_extra())
            .find(|part| part.kind() == "block_comment" && self.b.text(*part).starts_with("/**"));
        let Some(comment) = comment else { return };
        let words = names(self.b.text(comment));
        if words.is_empty() {
            return;
        }
        // A forgotten @param has to fall inside the declaration's scope as well.
        let start = self.b.span(comment).start;
        let span = &mut self.b.facts.scopes[around].span;
        span.start = span.start.min(start);
        let before = self.b.stand_in(around);
        let scope = self.b.enter(ScopeKind::Block, self.b.span(comment));
        self.b.facts.scopes[scope].is_discarded = true;
        let mut of = Builder::unknown();
        for (word, role) in words {
            let start = comment.start_byte();
            let word = start + word.start..start + word.end;
            let name = self.b.name(&normal(self.b.source[word.clone()].into()));
            let (place, usage) = match role {
                Role::Param => (Place::Bare, Usage::Read),
                Role::Type | Role::TypeParam => (Place::Bare, Usage::Type),
                Role::Nested => (Place::Key(of), Usage::Type),
                // A link names the final type. Its prefix and signature help identify the target.
                Role::Root => (Place::Key(Builder::unknown()), Usage::Qualifier),
                Role::Prefix => (Place::Key(of), Usage::Qualifier),
                Role::Argument => (Place::Member(Builder::unknown()), Usage::Type),
                Role::Member(true, usage) => (Place::Key(Builder::unknown()), usage),
                Role::Member(false, usage) => (Place::Member(of), usage),
            };
            let id = self.b.push_use(name, self.b.byte_span(&word), place, usage);
            of = self.b.term(Term::Name(id));
        }
        self.b.leave();
        self.b.stand_in(before);
    }
}
