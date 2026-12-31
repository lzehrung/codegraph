//! Names in documentation: `<param name="size"/>` and `<see cref="Box.Size"/>`.
//!
//! The compiler binds them like code, so they are uses, and a new name has to reach them.

use std::borrow::Cow;
use std::ops::Range;

use super::super::spelling::words;
use super::*;

/// Tags whose `name` is a parameter of what the comment documents, and whether it is one for types.
const NAMING: [(&str, bool); 4] = [("param", false), ("paramref", false), ("typeparam", true), ("typeparamref", true)];

/// What stands for a member without a name.
const NAMELESS: [&str; 4] = ["explicit", "implicit", "operator", "this"];

/// Words of the language that stand for types, and those of members without a name.
pub(super) const KEYWORDS: [&str; 28] = [
    "bool",
    "byte",
    "char",
    "decimal",
    "double",
    "dynamic",
    "float",
    "in",
    "int",
    "long",
    "nint",
    "nuint",
    "object",
    "out",
    "ref",
    "sbyte",
    "short",
    "string",
    "uint",
    "ulong",
    "checked",
    "explicit",
    "false",
    "implicit",
    "operator",
    "this",
    "true",
    "unchecked",
];

impl CSharp<'_, '_> {
    /// Reads the comments in front of a declaration. The names mean what they mean in a scope inside of it, and those of
    /// parameters what they mean in its head.
    pub(super) fn documented(&mut self, comments: &[Node], [head, scope]: [ScopeId; 2], of: Node) {
        for comment in comments {
            let (start, text) = (comment.start_byte(), self.b.text(*comment));
            let names = names_in(text);
            if names.is_empty() {
                continue;
            }
            // Nothing runs there, so nothing depends on what it names.
            let [head, scope] = [head, scope].map(|around| {
                let own = self.within(around, |csharp| csharp.b.open(ScopeKind::Block, csharp.b.span(*comment)));
                self.b.facts.scopes[own].is_discarded = true;
                own
            });
            for (range, naming) in names {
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
        let kind = |node: &Node| node.kind().ends_with("parameter_list") && node.kind().starts_with("type") == is_type;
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
        let text = &with_braces(&self.b.source[range.clone()]);
        // Nobody reads any other sign that is written with its name, so these names stay open.
        if is_for_others(text) || text.contains('&') {
            return;
        }
        // Behind a bracket, `this`, `operator +` and `explicit operator Box` stand only types.
        let nameless = words(text).find(|word| NAMELESS.contains(&&text[word.clone()])).map(|word| word.start);
        let params = text.find('(').into_iter().chain(nameless).min().unwrap_or(text.len());
        let count = text[params..].strip_prefix('(').map(arguments).and_then(|count| count.try_into().ok());
        let (mut last, mut made): (Option<(&str, NameId, TermId)>, Vec<&str>) = (None, Vec::new());
        let is_name = |word: &Range<usize>| match &text[word.clone()] {
            own if word.start < params => own != "global",
            own => !KEYWORDS.contains(&own),
        };
        for word in words(text).filter(is_name) {
            let (before, own, behind) = (&text[..word.start], &text[word.clone()], &text[word.end..]);
            let at = range.start + word.start..range.start + word.end;
            let is_path = word.start < params;
            // The names between the braces of a path are made up on the spot, and its parameters can have them.
            if is_path && before.matches(['{', '<']).count() > before.matches(['}', '>']).count() {
                made.push(own);
            }
            if made.contains(&own) && !before.ends_with('.') {
                let name = self.b.name(own);
                self.word(at, name, Place::Excluded(Exclusion::Description), Usage::Read);
                continue;
            }
            // What stands before the dot is only followed in the path.
            let of = last.take().filter(|_| is_path);
            let place = if before.ends_with(['.', ':']) {
                Place::Member(of.map_or(Builder::unknown(), |(.., term)| term))
            } else {
                Place::Bare
            };
            let types = between(behind);
            let arity = types.map_or(0, arguments);
            let after = &behind[types.map_or(0, |types| types.len() + 2)..];
            let is_last = !after.starts_with(['.', ':']);
            let plain = self.b.name(own);
            // Only a type is known by the number of its type parameters.
            let is_type = arity > 0 && !(is_path && after.starts_with('('));
            let usage = match is_last {
                false => Usage::Qualifier,
                true if is_path && !is_type => Usage::Read,
                true => Usage::Type,
            };
            let name = if is_type { self.b.name_as(&format!("{own}`{arity}"), own) } else { plain };
            let id = match of.filter(|(of, ..)| is_path && is_last && *of == own) {
                // `Box.Box(int)` is what `new Box(int)` runs, and a new name of the type has to find it as well.
                Some((_, of_type, _)) => {
                    let known = self.b.name_as(CONSTRUCTOR, own);
                    let id = self.word(at.clone(), known, place, Usage::Construct(count));
                    self.word(at.clone(), of_type, place, Usage::Construct(count));
                    id
                }
                None => self.word(at.clone(), name, place, usage),
            };
            if is_type && is_path && is_last {
                // It can be a function all the same.
                self.word(at, plain, place, Usage::Call(None));
            }
            last = Some((own, name, self.b.term(Term::Name(id))));
        }
    }
}

/// A reference with `{T}` in place of `&lt;T&gt;`, and everything where it was.
fn with_braces(reference: &str) -> Cow<'_, str> {
    if reference.contains("&lt;") {
        reference.replace("&lt;", "{   ").replace("&gt;", "   }").into()
    } else {
        reference.into()
    }
}

/// What stands between a brace at the start of a text and the one that closes it.
fn between(text: &str) -> Option<&str> {
    let mut depth = 0;
    let closes = |each: char| {
        depth += i32::from("{<".contains(each)) - i32::from("}>".contains(each));
        depth == 0
    };
    text.starts_with(['{', '<']).then(|| text.find(closes)).flatten().map(|end| &text[1..end])
}

/// Whether a reference like `M:Box.Open` only names something for other programs.
fn is_for_others(reference: &str) -> bool {
    reference.as_bytes().get(1) == Some(&b':') && !reference[1..].starts_with("::")
}

/// The names of a comment that [`CSharp::documented`] has to read. One that belongs to nothing keeps them open.
pub(crate) fn names_in_comment(comment: &str) -> Vec<Range<usize>> {
    let each = names_in(comment).into_iter().filter(|(range, _)| !is_for_others(&comment[range.clone()]));
    let inside = each.flat_map(|(range, _)| {
        let text = with_braces(&comment[range.clone()]);
        let words = words(&text).filter(|word| !KEYWORDS.contains(&&text[word.clone()]));
        let words = words.map(|word| range.start + word.start..range.start + word.end);
        words.collect::<Vec<_>>()
    });
    inside.collect()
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
    if !comment.starts_with("///") && !comment.starts_with("/**") {
        return found;
    }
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
