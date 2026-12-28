//! Names in documentation: `<param name="size"/>` and `<see cref="Box.Size"/>`.
//!
//! The compiler binds them like code, so they are uses, and a new name has to reach them.

use std::ops::Range;

use super::super::spelling::words;
use super::*;

/// Tags whose `name` is a parameter of what the comment documents, and whether it is one for types.
const NAMING: [(&str, bool); 4] = [("param", false), ("paramref", false), ("typeparam", true), ("typeparamref", true)];

/// What stands for a member without a name.
const NAMELESS: [&str; 4] = ["explicit", "implicit", "operator", "this"];

/// Words of the language that stand for types, and those of members without a name.
const KEYWORDS: [&str; 28] = [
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
        if is_for_others(text) {
            return;
        }
        // Behind `this`, `operator +` and `explicit operator Box` stand only types.
        let nameless = words(text).find(|word| NAMELESS.contains(&&text[word.clone()])).map(|word| word.start);
        let (path, params) = text.split_at(nameless.or(text.find('(')).unwrap_or(text.len()));
        let end = path.len();
        let count = (nameless.is_none() && !params.is_empty()).then(|| arguments(&params[1..]));
        let (mut of, mut rest, mut callee, mut last) = (None, 0, Builder::unknown(), None);
        let mut made = Vec::new();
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
            let types = between(&path[rest..]).map(|types| rest + 1..rest + 1 + types.len());
            let arity = types.as_ref().map_or(0, |types| arguments(&path[types.clone()]));
            let after = types.as_ref().map_or(rest, |types| types.end + 1);
            let is_last = !path[after..].contains('.');
            let usage = if is_last { Usage::Read } else { Usage::Qualifier };
            // Only a type is known by the number of its type parameters, and only a function has brackets behind them.
            let is_type = arity > 0 && !(is_last && count.is_some());
            let plain = self.b.name(own);
            let name = if is_type { self.b.name_as(&format!("{own}`{arity}"), own) } else { plain };
            let place = of.map_or(Place::Bare, Place::Member);
            // `Box.Box(int)` is what `new Box(int)` runs.
            let constructed = last.replace((own, name)).filter(|(before, _)| is_last && *before == own);
            let id = if let Some((_, of_type)) = constructed {
                let usage = Usage::Construct(count.and_then(|count| count.try_into().ok()));
                let known = self.b.name_as(CONSTRUCTOR, own);
                let id = self.word(at(&word), known, place, usage);
                // A new name of the type has to find it as well.
                self.word(at(&word), of_type, place, usage);
                id
            } else {
                self.word(at(&word), name, place, usage)
            };
            let named = self.b.term(Term::Name(id));
            of = Some(named);
            if is_last {
                let types = self.b.list(&vec![Builder::unknown(); arity]);
                callee = self.b.term(Term::Applied { base: named, args: types });
            }
            if is_type && is_last {
                // It can be a function all the same.
                let place = if place == Place::Bare { place } else { Place::Member(Builder::unknown()) };
                self.word(at(&word), plain, place, Usage::Call(None));
            }
            for inside in types.clone().into_iter().flat_map(|types| {
                words(&path[types.clone()]).map(move |word| types.start + word.start..types.start + word.end)
            }) {
                made.push(&path[inside.clone()]);
                let name = self.b.name(&path[inside.clone()]);
                self.word(at(&inside), name, Place::Excluded(Exclusion::Description), Usage::Read);
            }
            rest = after;
        }
        let mut types = vec![Vec::new(); count.unwrap_or_default()];
        for word in words(params) {
            let of = types.get_mut(arguments(&params[1..word.end]).wrapping_sub(1));
            if KEYWORDS.contains(&&params[word.clone()]) {
                let ty = self.built_in(&params[word.clone()]);
                of.into_iter().for_each(|of| of.push(ty));
                continue;
            }
            let (own, before) = (&params[word.clone()], params[..word.start].ends_with('.'));
            if !before && made.contains(&own) {
                let name = self.b.name(own);
                let at = range.start + end + word.start..range.start + end + word.end;
                self.word(at, name, Place::Excluded(Exclusion::Description), Usage::Type);
                of.into_iter().for_each(|of| of.push(Builder::unknown()));
                continue;
            }
            // Behind a dot, only the names before it would say what it is.
            let place = if before { Place::Member(Builder::unknown()) } else { Place::Bare };
            let is_qualifier = params[word.end..].starts_with('.');
            let arity = between(&params[word.end..]).map_or(0, arguments);
            let name = if arity == 0 { self.b.name(own) } else { self.b.name_as(&format!("{own}`{arity}"), own) };
            let at = range.start + end + word.start..range.start + end + word.end;
            let id = self.word(at, name, place, if is_qualifier { Usage::Qualifier } else { Usage::Type });
            let ty = self.b.term(Term::Name(id));
            of.into_iter().for_each(|of| of.push(ty));
        }
        if count.is_some() {
            // The types tell apart the functions of the name, as the arguments of a call do.
            let is_plain = |list: &str| !list.contains(['{', '<', '[', '?', '*', '.']);
            let each = types.iter().map(|types| match types[..] {
                [only] if is_plain(params) => self.b.term(Term::Cast(only)),
                _ => Builder::unknown(),
            });
            let each: Vec<_> = each.collect();
            let args = self.b.list(&each);
            self.b.term(Term::Call { callee, args });
        }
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
        let words =
            words(&comment[range.clone()]).filter(|word| !KEYWORDS.contains(&&comment[range.clone()][word.clone()]));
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
