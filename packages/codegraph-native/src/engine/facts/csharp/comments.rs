//! Names in documentation: `<param name="size"/>` and `<see cref="Box.Size"/>`.
//!
//! The compiler binds them like code, so they are uses, and a new name has to reach them.

use std::ops::Range;

use super::super::spelling::words;
use super::*;

/// Tags whose `name` is a parameter of what the comment documents, and whether it is one for types.
const NAMING: [(&str, bool); 4] = [("param", false), ("paramref", false), ("typeparam", true), ("typeparamref", true)];

/// Words of the language that stand for types.
const KEYWORDS: [&str; 20] = [
    "bool", "byte", "char", "decimal", "double", "dynamic", "float", "in", "int", "long", "nint", "nuint", "object",
    "out", "ref", "sbyte", "short", "string", "uint", "ulong",
];

impl CSharp<'_, '_> {
    /// Reads the comments in front of a declaration. The names mean what they mean in a scope inside of it, and those of
    /// parameters what they mean in its head.
    pub(super) fn documented(&mut self, comments: &[Node], [head, scope]: [ScopeId; 2], of: Node) {
        for comment in comments {
            let (start, text) = (comment.start_byte(), self.b.text(*comment));
            if !text.starts_with("///") && !text.starts_with("/**") {
                continue;
            }
            for (range, naming) in names_in(text) {
                let range = start + range.start..start + range.end;
                self.within(if naming.is_some() { head } else { scope }, |csharp| match naming {
                    Some(is_type) => csharp.parameter_name(range, is_type, of),
                    None => csharp.reference(range),
                });
            }
        }
    }

    fn word(&mut self, range: Range<usize>, name: NameId, place: Place, usage: Usage) -> UseId {
        let span = self.b.byte_span(&range);
        self.b.push_use(name, span, place, usage)
    }

    /// A name that no parameter has is a mistake and means nothing.
    fn parameter_name(&mut self, range: Range<usize>, is_type: bool, of: Node) {
        let text = &self.b.source[range.clone()];
        let kind = |node: &Node| if is_type { "type_parameter_list" } else { "parameter_list" } == node.kind();
        let is_named = |node: Node| {
            let own = node
                .child_by_field_name("name")
                .into_iter()
                .chain(parts(node).filter_map(|part| part.child_by_field_name("name")));
            own.into_iter().any(|name| self.b.text(name).trim_start_matches('@') == text)
        };
        // `value` is the parameter of an accessor, and a type parameter can belong to a type around the member.
        let is_one = is_type || parts(of).filter(kind).any(is_named);
        let place = if is_one { Place::Bare } else { Place::Excluded(Exclusion::Description) };
        let name = self.b.name(text);
        self.word(range, name, place, if is_type { Usage::Type } else { Usage::Read });
    }

    /// `Box{T}.Size`, `Box.Open(Lid, int)`. Nothing binds `M:Box.Open`, which names it for other programs.
    fn reference(&mut self, range: Range<usize>) {
        let text = &self.b.source[range.clone()];
        if text.as_bytes().get(1) == Some(&b':') && !text[1..].starts_with("::") {
            return;
        }
        let end = text.find('(').unwrap_or(text.len());
        let (path, params) = text.split_at(end);
        let count = (!params.is_empty()).then(|| arguments(&params[1..]));
        let (mut of, mut rest) = (None, 0);
        while let Some(word) = words(&path[rest..]).next() {
            let word = rest + word.start..rest + word.end;
            rest = word.end;
            let own = &path[word.clone()];
            let at = |word: &Range<usize>| range.start + word.start..range.start + word.end;
            if of.is_none() && path[rest..].starts_with("::") {
                let name = self.b.name(own);
                of = Some(if own == "global" {
                    self.word(at(&word), name, Place::Excluded(Exclusion::Description), Usage::Read);
                    self.b.term(Term::Space(TOP))
                } else {
                    let id = self.word(at(&word), name, Place::Bare, Usage::Qualifier);
                    self.b.term(Term::Name(id))
                });
                continue;
            }
            // The names between the braces are made up on the spot.
            let braces = path[rest..].find(['}', '>']).filter(|_| path[rest..].starts_with(['{', '<']));
            let types = braces.map(|close| rest + 1..rest + close);
            let arity = types.as_ref().map_or(0, |types| arguments(&path[types.clone()]));
            let after = types.as_ref().map_or(rest, |types| types.end + 1);
            let is_last = !path[after..].contains('.');
            let usage = match count {
                Some(count) if is_last => Usage::Call(super::super::count(count)),
                _ if is_last => Usage::Read,
                _ => Usage::Qualifier,
            };
            // Only a type is known by the number of its type parameters, and only a function has brackets behind them.
            let is_type = arity > 0 && !(is_last && count.is_some());
            let plain = self.b.name(own);
            let name = if is_type { self.b.name_as(&format!("{own}`{arity}"), own) } else { plain };
            let id = self.word(at(&word), name, of.map_or(Place::Bare, Place::Member), usage);
            of = Some(self.b.term(Term::Name(id)));
            if is_type && is_last {
                // It can be a function all the same.
                self.word(at(&word), plain, Place::Member(Builder::unknown()), Usage::Read);
            }
            for inside in types.clone().into_iter().flat_map(|types| {
                words(&path[types.clone()]).map(move |word| types.start + word.start..types.start + word.end)
            }) {
                let name = self.b.name(&path[inside.clone()]);
                self.word(at(&inside), name, Place::Excluded(Exclusion::Description), Usage::Read);
            }
            rest = after;
        }
        for word in words(params).filter(|word| !KEYWORDS.contains(&&params[word.clone()])) {
            let (own, before) = (&params[word.clone()], params[..word.start].ends_with('.'));
            // Behind a dot, only the names before it would say what it is.
            let place = if before { Place::Member(Builder::unknown()) } else { Place::Bare };
            let is_qualifier = params[word.end..].starts_with('.');
            let name = self.b.name(own);
            let at = range.start + end + word.start..range.start + end + word.end;
            self.word(at, name, place, if is_qualifier { Usage::Qualifier } else { Usage::Type });
        }
    }
}

/// How many things a list between brackets has.
fn arguments(list: &str) -> usize {
    let list = list.trim_end_matches([')', '}', '>']);
    if list.trim().is_empty() {
        return 0;
    }
    let mut depth = 0;
    let commas = list.chars().filter(|each| {
        depth += i32::from("({<[".contains(*each)) - i32::from(")}>]".contains(*each));
        *each == ',' && depth == 0
    });
    commas.count() + 1
}

/// The values in a comment that name something, in order. What is only the name of a parameter says so, and whether it is
/// one for types.
fn names_in(comment: &str) -> Vec<(Range<usize>, Option<bool>)> {
    let mut found = Vec::new();
    for (at, word) in ["cref", "name"].into_iter().flat_map(|word| comment.match_indices(word)) {
        let value = comment[at + word.len()..].trim_start().strip_prefix('=').map(str::trim_start);
        let Some(quoted) = value.filter(|value| value.starts_with(['"', '\''])) else { continue };
        let start = comment.len() - quoted.len() + 1;
        let Some(length) = comment[start..].find(quoted.chars().next().unwrap_or_default()) else { continue };
        let range = start..start + length;
        if word == "cref" {
            found.push((range, None));
            continue;
        }
        let tag = comment[..at].rfind('<').map(|open| comment[open + 1..at].trim_end());
        let naming = NAMING.into_iter().find(|(name, _)| Some(*name) == tag);
        found.extend(naming.map(|(_, is_type)| (range, Some(is_type))));
    }
    found.sort_by_key(|(range, _)| range.start);
    found
}
