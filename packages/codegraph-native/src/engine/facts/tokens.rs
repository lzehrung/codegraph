//! Accounts for every name in a text, whatever the language rules made of it.
//!
//! The rules say what a name is used for. This walk does not know them: it goes over every token of the tree and over
//! the text that the parser could not place, and each name that no rule takes later becomes a use without a place. So a
//! form that nobody thought of is an open question about the names in it, never a silent gap. The same goes for a name
//! that has several [`Roles`] when a rule knows only some of them, and for a string that can be the name of a member.

use std::ops::Range;
use std::sync::OnceLock;

use tree_sitter::Node;

use super::builder::Builder;
use super::docs::{Docs, Run};
use super::spelling::{canonical, starts_word, words};
use super::*;

/// The nesting the TypeScript side accepts too (`DEFAULT_MAX_PROJECTED_DEPTH`). The rules follow the nesting of the
/// source, and terms and shapes nest no deeper than the source does, so this bounds the stack of all of them.
const MAX_DEPTH: usize = crate::projection::DEFAULT_MAX_PROJECTED_DEPTH as usize;

/// What the walk has to know about a kind of node, combined with `|`.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Kind(u32);

impl Kind {
    /// A token of the kind can be a name.
    const NAME: Self = Self(1);
    /// A string, which spells a name in some places.
    pub(crate) const STRING: Self = Self(1 << 1);
    const COMMENT: Self = Self(1 << 2);
    /// A name whose documentation stands before the node around it.
    pub(crate) const OF_PARENT: Self = Self(1 << 3);
    /// A part of a statement, before which the documentation stands.
    pub(crate) const DECLARATOR: Self = Self(1 << 4);
    /// A statement around the documented one.
    pub(crate) const EXPORT: Self = Self(1 << 5);
    /// A token with a kind of its own that spells no name.
    pub(crate) const NO_NAME: Self = Self(1 << 6);
    /// The text between the quotes of a string.
    pub(crate) const TEXT: Self = Self(1 << 7);
    /// An import, whose string is the address of a module.
    const IMPORT: Self = Self(1 << 8);
    /// Gives a value to a name that it can declare: `exports.name = value`.
    pub(crate) const ASSIGNMENT: Self = Self(1 << 9);
    /// A statement around an assignment.
    pub(crate) const STATEMENT: Self = Self(1 << 10);
    /// A name directly below can have several roles, or none.
    pub(crate) const ROLES: Self = Self(1 << 11);
    /// Can hold declarations that add to something elsewhere. Every name in it, however deep, can have several roles.
    pub(crate) const BLOCK: Self = Self(1 << 12);
    /// What stands between its parts is no code, and the grammar has no token for it.
    pub(crate) const HOLES: Self = Self(1 << 13);
    /// Unattached documentation links can still be uses, but cannot introduce names.
    pub(crate) const LINKS: Self = Self(1 << 14);
    /// A list that the grammar nests to the left. The rules read it in a loop, so a long one is not deep.
    pub(crate) const LIST: Self = Self(1 << 15);
    /// The grammar puts the comments above its first part before it.
    pub(crate) const BODY: Self = Self(1 << 16);

    fn has(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }

    fn of(kind: &str, is_named: bool, rules: &Rules) -> Self {
        // `kw_*` and `*_list` stand for all kinds that begin or end so.
        let is_it = |each: &&str| match (each.strip_suffix('*'), each.strip_prefix('*')) {
            (Some(start), _) => kind.starts_with(start),
            (_, Some(end)) => kind.ends_with(end),
            _ => *each == kind,
        };
        let listed = rules.kinds.iter().filter(|(_, kinds)| kinds.iter().any(|each| is_it(&each)));
        let mut own = listed.fold(Self::default(), |all, (each, _)| Self(all.0 | each.0));
        // The grammars of all languages name these alike.
        let named = [(kind.contains("comment"), Self::COMMENT), (kind.starts_with("import_"), Self::IMPORT)];
        for (_, each) in named.into_iter().filter(|(is_one, _)| *is_one) {
            own.0 |= each.0;
        }
        if is_named && !own.has(Self::NO_NAME) {
            own.0 |= Self::NAME.0;
        }
        own
    }
}

/// What a name has to be accounted for as because of where it stands, combined with `|`.
///
/// Only the syntax decides, never what a rule has made of the name. Otherwise both would forget the same.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Roles(u8);

impl Roles {
    /// Whatever some rule takes it for.
    pub(crate) const ANY: Self = Self(1);
    /// A name of the scopes around it, used or declared.
    pub(crate) const VALUE: Self = Self(1 << 1);
    /// A member of something else: a type, an object, a package, or a base class that may have it.
    pub(crate) const KEY: Self = Self(1 << 2);
    /// A member that is declared here.
    pub(crate) const DECLARES: Self = Self(1 << 3);
    /// The key in a literal: a member of the literal, and of the type that is expected there.
    pub(crate) const PROPERTY: Self = Self(Self::KEY.0 | Self::DECLARES.0);
    /// Every word of the string is a name of its own, as in a type between quotes.
    pub(crate) const WORDS: Self = Self(1 << 4);
    /// The same as something elsewhere, to which the block around it adds.
    pub(crate) const ADDS: Self = Self(1 << 5);
    /// A word in a comment. It can name something, and declares nothing.
    const SAID: Self = Self(1 << 6);

    /// What a use accounts for.
    pub(crate) fn of(place: Place, decls: &Arena<Decl>) -> Self {
        let role = match place {
            Place::Excluded(_) => Self(u8::MAX),
            // `const { name } = require("./other")` takes the name and binds it in one.
            Place::KeyOrName(_) | Place::Import(_) => Self::VALUE | Self::KEY,
            Place::Member(_) | Place::Key(_) | Place::Argument(_) | Place::Address(_) => Self::KEY,
            // Whatever a class declares can also be what a base class has.
            Place::Also(_) => Self::KEY | Self::ADDS,
            Place::Declaration(decl) if decls[decl].flags.has(Flags::MEMBER) => Self::DECLARES,
            _ => Self::VALUE,
        };
        role | Self::ANY
    }

    /// The place of a use that stands for the roles which nobody served.
    fn open(self, served: Self) -> Option<Place> {
        let missing = Self(self.0 & !served.0);
        // What is only a member stands behind the dot of something that nobody knows.
        let place = if missing == Self::KEY { Place::Member(Builder::unknown()) } else { Place::Unplaced };
        (missing != Self::default()).then_some(place)
    }
}

impl std::ops::BitOr for Roles {
    type Output = Self;

    fn bitor(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}

/// The kinds of a grammar by their number.
pub(crate) fn kinds_of(grammar: &tree_sitter::Language, rules: &Rules) -> Box<[Kind]> {
    let kind = |id| Kind::of(grammar.node_kind_for_id(id).unwrap_or_default(), grammar.node_kind_is_named(id), rules);
    (0..grammar.node_kind_count() as u16).map(kind).collect()
}

/// [`kinds_of`] for a language of the engine, worked out once.
pub(super) fn known_kinds(language: Language, grammar: &tree_sitter::Language) -> &'static [Kind] {
    static KINDS: [OnceLock<Box<[Kind]>>; LANGUAGES.len()] = [const { OnceLock::new() }; LANGUAGES.len()];
    KINDS[language as usize].get_or_init(|| kinds_of(grammar, language.rules()))
}

/// What a walk over a text finds before any rule reads it.
pub(crate) struct Tokens {
    /// The names and what each needs, in source order.
    names: Vec<(Range<usize>, Roles)>,
    /// The names that strings spell, in source order.
    quotes: Vec<Range<usize>>,
    /// The outermost ranges that the parser could not read.
    errors: Vec<Range<usize>>,
    docs: Docs,
}

impl Tokens {
    /// Goes over the whole tree without recursion, and refuses one that is too deep for the rules.
    pub(crate) fn of_tree(root: Node, source: &str, kinds: &[Kind], rules: &Rules) -> Result<Self, LowerError> {
        let found = Self { names: Vec::new(), quotes: Vec::new(), errors: Vec::new(), docs: Docs::default() };
        let mut walk = Walk { source, kinds, rules, around: Vec::new(), found };
        walk.run(root)?;
        Ok(walk.found)
    }

    /// Takes every word for a name, because nothing is known about the syntax.
    pub(super) fn of_text(source: &str) -> Self {
        Self::of_part(source, 0..source.len())
    }

    pub(super) fn of_part(source: &str, part: Range<usize>) -> Self {
        let name = |word: Range<usize>| (part.start + word.start..part.start + word.end, Roles::ANY);
        let names = words(&source[part.clone()]).map(name).collect();
        let errors = vec![part];
        Self { names, quotes: Vec::new(), errors, docs: Docs::default() }
    }
}

/// Whether a tree nests at most `most` levels. A piece of a file that is parsed by itself has to ask before the rules
/// follow its nesting: nobody can catch a stack overflow.
pub(super) fn is_shallow(root: Node, most: usize) -> bool {
    let (mut cursor, mut depth) = (root.walk(), 0);
    loop {
        if cursor.goto_first_child() {
            depth += 1;
            if depth > most {
                return false;
            }
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return true;
            }
            depth -= 1;
        }
    }
}

/// A node whose children the walk is reading.
struct Level<'t> {
    node: Node<'t>,
    kind: Kind,
    /// The comments directly before the node.
    before: Option<Run>,
    /// The comments read last among its children, until another named child follows.
    run: Option<Run>,
    /// The child that the walk was at last.
    last: Option<Node<'t>>,
}

/// The walk keeps the nodes around the current one, because asking a node for its parent searches the tree from the
/// root.
struct Walk<'s, 't> {
    source: &'s str,
    kinds: &'s [Kind],
    rules: &'s Rules,
    around: Vec<Level<'t>>,
    found: Tokens,
}

impl<'t> Walk<'_, 't> {
    fn run(&mut self, root: Node<'t>) -> Result<(), LowerError> {
        let mut cursor = root.walk();
        // Bytes that some token covers, and the end of the broken range around the current one.
        let (mut covered, mut broken) = (root.start_byte(), 0);
        let mut is_guess = false;
        // How many of the nodes around are a list that only goes on.
        let mut lists = 0;
        loop {
            let node = cursor.node();
            let kind = self.kinds.get(usize::from(node.kind_id())).copied().unwrap_or_default();
            let before = self.comments_before(node, kind);
            if self.is_below(Kind::HOLES) {
                covered = covered.max(node.start_byte());
            }
            if node.is_error() || node.is_missing() {
                if node.start_byte() >= broken {
                    self.found.errors.push(node.byte_range());
                }
                broken = broken.max(node.end_byte());
            }
            let text = if kind.has(Kind::STRING) { (self.rules.quoted)(node, self.source) } else { None };
            let name = text.and_then(|text| Some((text, self.roles(node)?)));
            // Some grammars make an escape in a text a token of its own.
            if name.is_none() && !kind.has(Kind::TEXT) && cursor.goto_first_child() {
                let block = if self.is_below(Kind::BLOCK) { Kind::BLOCK } else { Kind::default() };
                lists += usize::from(self.goes_on(node, kind));
                let run = before.filter(|_| kind.has(Kind::BODY));
                self.around.push(Level { node, kind: Kind(kind.0 | block.0), before, run, last: None });
                if self.around.len() - lists > MAX_DEPTH {
                    return Err(LowerError::TooDeep);
                }
                continue;
            }
            // The parser put a token before this one that is not there, and read this one to match.
            if std::mem::replace(&mut is_guess, node.is_missing()) && node.start_byte() >= broken {
                self.found.errors.push(node.byte_range());
            }
            self.text(covered..node.start_byte());
            if name.is_some() || kind.has(Kind::NAME) {
                self.document(node, kind, before);
            }
            match name {
                Some((text, Roles::WORDS)) => self.text(text),
                Some(name) => self.found.names.push(name),
                None => self.token(node, kind, node.start_byte() < broken),
            }
            covered = covered.max(node.end_byte());
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    self.text(covered..root.end_byte());
                    return Ok(());
                }
                let level = self.around.pop();
                lists -= level.as_ref().map_or(0, |level| usize::from(self.goes_on(level.node, level.kind)));
                let whole = level.filter(|level| level.kind.has(Kind::HOLES));
                covered = covered.max(whole.map_or(0, |level| level.node.end_byte()));
            }
        }
    }

    /// Whether a list is a part of the one around it.
    fn goes_on(&self, node: Node, kind: Kind) -> bool {
        kind.has(Kind::LIST) && self.around.last().is_some_and(|around| around.node.kind_id() == node.kind_id())
    }

    /// Takes note of the next child of the innermost node, and returns the comments directly before it.
    fn comments_before(&mut self, child: Node<'t>, kind: Kind) -> Option<Run> {
        let level = self.around.last_mut()?;
        let (last, mut before) = (level.last.replace(child), None);
        // A grammar can split a doc comment into nested comment tokens.
        // Only the outer text belongs to the run before a declaration.
        if kind.has(Kind::COMMENT) && !level.kind.has(Kind::COMMENT) {
            // A line of the preprocessor ends where the next one starts.
            let row = |last: Node| {
                let end = last.end_position();
                end.row - usize::from(end.column == 0 && end.row > last.start_position().row)
            };
            level.run = Some(self.found.docs.extend(level.run, child, last.map(row)));
        } else if child.is_named() {
            before = level.run.take();
        }
        before
    }

    /// Connects a name with the comments before the declaration that it would name.
    fn document(&mut self, name: Node, kind: Kind, before: Option<Run>) {
        let kind_at = |at: usize| self.around.get(at).map_or(kind, |level| level.kind);
        let mut target = self.around.len();
        if kind.has(Kind::OF_PARENT) {
            target = target.saturating_sub(1);
        }
        if target > 0 && kind_at(target).has(Kind::DECLARATOR) {
            target -= 1;
        }
        for around in [Kind::EXPORT, Kind::ASSIGNMENT, Kind::STATEMENT] {
            if target > 0 && kind_at(target - 1).has(around) {
                target -= 1;
            }
        }
        let (before, declaration) = self.around.get(target).map_or((before, name), |each| (each.before, each.node));
        if let Some(run) = before {
            self.found.docs.attach(name.start_byte(), run, declaration.start_position().row);
        }
    }

    fn roles(&self, node: Node<'t>) -> Option<Roles> {
        (self.rules.roles)(node, &mut self.around.iter().rev().map(|level| level.node), self.source)
    }

    fn is_below(&self, kind: Kind) -> bool {
        self.around.last().is_some_and(|level| level.kind.has(kind))
    }

    fn token(&mut self, node: Node<'t>, kind: Kind, is_broken: bool) {
        if node.is_error() || is_broken && !node.is_named() {
            // Even a keyword can be a name here, because the parser had to guess.
            return self.text(node.byte_range());
        }
        if kind.has(Kind::TEXT) {
            if !is_broken && self.is_below(Kind::ROLES) && self.roles(node).is_none() {
                return;
            }
            return self.quote(node.byte_range(), is_broken);
        }
        if let Some(names) = self.rules.documented.filter(|_| kind.has(Kind::COMMENT)) {
            let (start, names) = (node.start_byte(), names(&self.source[node.byte_range()]));
            let role = if kind.has(Kind::LINKS) { Roles::ANY | Roles::SAID } else { Roles::ANY };
            let names = names.into_iter().map(|name| (start + name.start..start + name.end, role));
            return self.found.names.extend(names);
        }
        // C# writes `@class` for the name `class`.
        let text = self.source[node.byte_range()].trim_start_matches('@');
        if kind.has(Kind::NAME) && text.starts_with(starts_word) {
            let is_open = self.is_below(Kind::ROLES) || self.is_below(Kind::BLOCK);
            let roles = if is_open { self.roles(node) } else { Some(Roles::ANY) };
            self.found.names.extend(roles.map(|roles| (node.byte_range(), roles)));
        }
    }

    /// Takes the names by which code can look for a member: the whole text of a string, or a field in a Go template.
    fn quote(&mut self, range: Range<usize>, is_broken: bool) {
        let text = &self.source[range.clone()];
        let bytes = self.source.as_bytes();
        let [before, behind] = [range.start - 1, range.end].map(|at| bytes.get(at));
        // The text behind `\'` inside of a string is a piece of its own to the parser, and no string.
        let is_escaped = bytes[..range.start - 1].ends_with(b"\\");
        let is_quoted = matches!(before, Some(b'"' | b'\'' | b'`')) && !is_escaped;
        let is_whole = is_quoted && before == behind;
        // Where a string can be the name of a member, it is one until a rule takes it for a value or an address.
        if is_whole && self.is_below(Kind::STRING) || is_quoted && is_broken {
            self.found.names.push((range.clone(), Roles::KEY));
        }
        let is_address = |level: &Level| level.kind.has(Kind::IMPORT) || level.kind.has(Kind::EXPORT);
        if self.around.iter().nth_back(1).is_some_and(is_address) {
            return;
        }
        if is_whole && words(text).next() == Some(0..text.len()) {
            return self.found.quotes.push(range);
        }
        for (open, _) in text.match_indices("{{") {
            let action = text[open + 2..].split(['{', '}']).next().unwrap_or_default();
            let start = range.start + open + 2;
            let fields = words(action).filter(|word| action[..word.start].ends_with('.'));
            self.found.quotes.extend(fields.map(|word| start + word.start..start + word.end));
        }
    }

    /// Takes every word in text that belongs to no token.
    fn text(&mut self, range: Range<usize>) {
        let text = self.source.get(range.clone()).unwrap_or_default();
        if !text.trim().is_empty() {
            let words = words(text).map(|word| {
                // The `width$` of a format is the name `width`.
                let name = self.rules.spelled(text[word.clone()].into());
                let end = if text[word.clone()].starts_with(&*name) { word.start + name.len() } else { word.end };
                range.start + word.start..range.start + end
            });
            self.found.names.extend(words.map(|word| (word, Roles::ANY)));
        }
    }
}

/// The words in the last part of a path between quotes: `kit` in `"../lib/kit"`. Nothing for another name.
fn end_of_path<'s>(source: &'s str, range: &Range<usize>) -> impl Iterator<Item = Range<usize>> + use<'s> {
    let text = Some(&source[range.clone()]).filter(|text| !text.contains(char::is_whitespace));
    let text = text.filter(|_| source[..range.start].ends_with(['"', '\'', '`'])).unwrap_or_default();
    let start = text.trim_end_matches('/').rfind('/').map_or(text.len(), |at| at + 1);
    let first = range.start + start;
    words(&text[start..]).map(move |word| first + word.start..first + word.end)
}

struct Open {
    place: Place,
    usage: Usage,
    span: Span,
    name: NameId,
    is_spaced: bool,
    /// See [`Beside::left_out_of`].
    left_out_of: Option<u32>,
}

impl Builder<'_> {
    /// Reads one tree. The rules take the names they know, and every other name that the walk found becomes a use
    /// without a role, and so does every role that a name still needs.
    pub(crate) fn read_tree(&mut self, tokens: Tokens, rules: impl FnOnce(&mut Self)) {
        let Tokens { mut names, mut quotes, mut errors, docs } = tokens;
        self.docs = docs;
        rules(self);
        let inner = std::mem::take(&mut self.inner);
        if !inner.is_empty() {
            for part in inner {
                names.extend(part.names);
                errors.extend(part.errors);
            }
            names.sort_by_key(|(range, _)| range.start);
            errors.sort_by_key(|range| range.start);
        }
        #[cfg(test)]
        testing::forget(self);
        debug_assert!(self.facts.uses.as_slice().is_sorted_by_key(|each| (each.span.start, each.span.end)));
        for error in &errors {
            let span = self.byte_span(error);
            self.facts.errors.push(span);
        }
        // `require "price"` names a file, and nothing that is called so.
        quotes.retain(|quoted| self.lacking.get(&quoted.start) != Some(&Roles::ANY));
        for quoted in quotes {
            let span = self.byte_span(&quoted);
            let name = self.name(&self.source[quoted]);
            self.facts.quotes.push((name, span));
        }
        let mut open = Vec::new();
        // The first recorded use that does not stand before the current name.
        let mut next = 0;
        for (range, needed) in names {
            let is_said = needed.0 & Roles::SAID.0 != 0;
            let needed = Roles(needed.0 & !Roles::SAID.0);
            let span = self.byte_span(&range);
            let before = &self.source[..range.start];
            // The colon of `:name` belongs to the name.
            let is_opened = |text: &str| text.ends_with(|each: char| each.is_whitespace() || "([{,&*".contains(each));
            let is_spaced = before.ends_with([' ', '\t', '"', '\'', '`']) || before.strip_suffix(':').is_some_and(is_opened);
            let Details { uses, decls, .. } = &mut *self.facts.details;
            let uses = uses.as_mut_slice();
            // A nameless slot can have a zero-width declaration at the start of its written type.
            next += uses[next..].iter().take_while(|each| (each.span.start, each.span.end) < (span.start, span.end)).count();
            let own = uses[next..].iter().take_while(|each| each.span == span);
            let served = own.fold(Roles::default(), |all, each| all | Roles::of(each.place, decls));
            if served != Roles::default() {
                uses[next].is_spaced = is_spaced;
            }
            // What a rule says of a path in broken code or directly behind it is a guess.
            let is_guess = || {
                let error = errors.partition_point(|error| error.start < range.start).checked_sub(1);
                let between = error.map(|at| self.source.get(errors[at].end..range.start - 1));
                between.is_some_and(|between| between.is_none_or(|text| text.trim().is_empty()))
            };
            let mut ends = end_of_path(self.source, &range).peekable();
            let is_lost = ends.peek().is_some() && is_guess();
            let lacking = || self.lacking.get(&range.start).copied().filter(|_| !is_lost).unwrap_or_default();
            let place = needed.open(served).and_then(|_| needed.open(served | lacking()));
            if let Some(place) = place {
                let name = self.name(&self.facts.rules().spelled(canonical(&self.source[range])));
                let usage = if is_said { Usage::Perhaps } else { Usage::Read };
                open.push(Open { place, usage, span, name, is_spaced, left_out_of: None });
            }
            // A path that no rule takes can be the address of a module, and a broken clause can say more about one.
            for end in ends.filter(|_| place.is_some() || is_lost) {
                let (span, name) = (self.byte_span(&end), self.name(&self.source[end]));
                let (place, usage) = (Place::Unplaced, Usage::Read);
                open.push(Open { place, usage, span, name, is_spaced: false, left_out_of: None });
            }
        }
        if !open.is_empty() {
            add_uses(&mut self.facts, open);
        }
    }

    /// Adds the names that stand beside what the rules have read.
    pub(super) fn beside(&mut self, words: &[Beside]) {
        let mut open = Vec::new();
        let written = self.facts.names.len();
        for Beside { name, span, is_bare, is_member, is_key, is_own_key, is_set, is_stored, left_out_of, role: _ } in words {
            if *is_stored && (self.declaring_scope(name).is_none() || self.made.contains(&Name::new(name))) {
                continue;
            }
            let (name, span) = (self.name(name), *span);
            let is_key = *is_key || *is_own_key && name.index() < written;
            let roles = [
                left_out_of.map(|_| (Place::Unplaced, Usage::Perhaps)),
                is_bare.then_some((Place::Bare, Usage::Perhaps)),
                is_member.then_some((Place::Member(Self::unknown()), Usage::Read)),
                is_key.then_some((Place::Argument(Self::unknown()), Usage::Perhaps)),
                is_set.then_some((Place::Argument(Self::unknown()), Usage::Write)),
            ];
            let is_unknown = roles.iter().all(Option::is_none);
            let roles = roles.into_iter().chain([is_unknown.then_some((Place::Unplaced, Usage::Read))]).flatten();
            let left_out_of = *left_out_of;
            open.extend(roles.map(|(place, usage)| Open { place, usage, span, name, is_spaced: false, left_out_of }));
        }
        open.sort_by_key(|each| each.span.start);
        if !open.is_empty() {
            add_uses(&mut self.facts, open);
        }
    }

    /// Adds what the text around a script says to what the script has said.
    pub(super) fn surround(&mut self, script: &Script) {
        self.scope = self.part.unwrap_or(self.scope);
        self.beside(&script.beside);
        if let Some(part) = self.part {
            // The text around it sees what the part declares before the rest.
            let is_around = |each: &&mut Use| each.usage == Usage::Perhaps && each.scope == Self::module_scope();
            self.facts.uses.as_mut_slice().iter_mut().filter(is_around).for_each(|each| each.scope = part);
        }
        self.stand_for_itself();
        self.facts.is_module = true;
        self.facts.note = script.note.clone();
    }

    /// Whoever imports the file by itself gets it as a whole, unless an export says what stands for it.
    pub(super) fn stand_for_itself(&mut self) {
        let names = ["default", WHOLE].map(|name| Some(self.name(name)));
        if self.facts.exports.iter().all(|(_, export)| !names.contains(&export.name)) {
            let target = ExportTarget::Namespace { from: "".into() };
            self.facts.exports.push(Export { name: names[0], target, type_only: false, is_kept: false });
        }
    }
}

/// Puts names that lack a role into their places among the uses, and corrects the numbers that terms refer to.
fn add_uses(facts: &mut FileFacts, open: Vec<Open>) {
    let old = std::mem::take(&mut facts.uses);
    let mut moved = Vec::with_capacity(old.len());
    let mut open = open.into_iter().peekable();
    // The last scope that started before a name leads to the innermost one around it.
    let mut starts: Vec<_> = facts.scopes.iter().map(|(id, each)| (each.span.start, id.index())).collect();
    starts.sort_unstable();
    let around = |facts: &FileFacts, at: Span, mut scope: ScopeId| {
        while let (false, Some(parent)) = (facts.scopes[scope].span.contains(at), facts.scopes[scope].parent) {
            scope = parent;
        }
        scope
    };
    let (mut next, mut last) = (0, ScopeId::new(0));
    let mut add = |facts: &mut FileFacts, each: Open| {
        let Open { place, usage, span, name, is_spaced, left_out_of } = each;
        while let Some((_, started)) = starts.get(next).filter(|(start, _)| *start <= span.start) {
            (next, last) = (next + 1, ScopeId::new(*started));
        }
        last = around(facts, span, last);
        // An arm can stand behind the end of the function that it is a part of: the arm that is read ended it.
        let scope = left_out_of.map_or(last, |at| {
            let before = starts.partition_point(|(start, _)| *start <= at).checked_sub(1);
            around(facts, Span { start: at, end: at }, before.map_or(ScopeId::new(0), |i| ScopeId::new(starts[i].1)))
        });
        let (lexical, opened) = (Lexical::Free, None);
        facts.uses.push(Use { name, span, scope, place, usage, lexical, opened, is_spaced, manner: Manner::Plain });
    };
    for each in old.into_iter() {
        while let Some(before) = open.next_if(|open| open.span.start < each.span.start) {
            add(facts, before);
        }
        moved.push(facts.uses.push(each));
    }
    for each in open {
        add(facts, each);
    }
    for term in facts.terms.as_mut_slice() {
        if let Term::Name(id) | Term::After { call: id, .. } = term {
            *id = moved[id.index()];
        }
    }
}
