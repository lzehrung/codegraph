//! What a name of PHP is known by.
//!
//! The text of a file alone says which full name a written one has: the namespace around it and the `use` clauses above it
//! decide. So each name is known by its full name from the start, and nobody looks for `Row` in two namespaces. Types,
//! functions, constants and variables have rooms of their own. The case of ASCII letters counts only for the last two, and
//! never in a namespace.

use std::borrow::Cow;

use crate::engine::facts::{DeclId, ImportId};
use crate::engine::name::HashedMap;

/// What a name can be. Two of one spelling in different rooms have nothing to do with each other.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Room {
    Type,
    /// A method as well.
    Function,
    /// A constant of a class and a case of an enum as well.
    Constant,
    /// A property, a parameter and the label of an argument as well. What stands around the name tells them apart.
    Variable,
    Namespace,
}

impl Room {
    /// The key of a name that stands in no namespace: a member or a variable.
    pub(crate) fn member(self, name: &str) -> String {
        match self {
            Self::Type => name.to_ascii_lowercase(),
            Self::Function => format!("{}()", name.to_ascii_lowercase()),
            Self::Constant => format!("{name}="),
            Self::Variable => format!("${}", name.trim_start_matches('$')),
            Self::Namespace => format!("{}\\", name.to_ascii_lowercase()),
        }
    }

    /// The key of a full name, without the backslash that it can start with.
    pub(crate) fn full(self, name: &str) -> String {
        let (space, last) = name.rsplit_once('\\').unwrap_or(("", name));
        let between = if space.is_empty() { "" } else { "\\" };
        format!("\\{}{between}{}", space.to_ascii_lowercase(), self.member(last))
    }

    /// The key of a member that code works out while it runs: `$row->$name()`. No text spells it.
    pub(crate) fn computed(self) -> String {
        self.member("->")
    }
}

/// The key for a keyword that means the class with this key: `self`, `static`, `parent`. It keeps its spelling.
pub(super) fn keyword(class: &str) -> String {
    format!("{class} self")
}

/// Only a word that no rule took is known by its text, and nobody knows whether its case counts.
pub(crate) fn normal(name: Cow<'_, str>) -> Cow<'_, str> {
    if let Some(inner) = name.strip_prefix("${").and_then(|rest| rest.strip_suffix('}')) {
        return format!("${}", inner.to_ascii_lowercase()).into();
    }
    if name.contains(|each: char| each.is_ascii_uppercase()) { name.to_ascii_lowercase().into() } else { name }
}

/// What a written name means.
pub(super) struct Meant {
    pub full: String,
    /// The global name that counts if the namespace has none.
    pub or_global: bool,
    /// The clause that says it.
    pub import: Option<Taken>,
}

/// What a `use` clause takes.
#[derive(Clone)]
pub(super) struct Taken {
    pub full: String,
    pub import: ImportId,
    /// The other name that it gets here.
    pub alias: Option<DeclId>,
}

/// The namespace around the code, and what its `use` clauses give other names.
#[derive(Default)]
pub(super) struct Space {
    pub name: String,
    pub imports: HashedMap<String, Taken>,
}

impl Space {
    /// The full name of something that is declared here.
    pub(super) fn is_global(&self) -> bool {
        self.name.is_empty()
    }

    pub(super) fn own(&self, name: &str) -> String {
        if self.name.is_empty() {
            name.into()
        } else {
            format!("{}\\{name}", self.name)
        }
    }

    pub(super) fn meant(&self, room: Room, written: &str) -> Meant {
        let plain = |full: String| Meant { full, or_global: false, import: None };
        if let Some(full) = written.strip_prefix('\\') {
            return plain(full.into());
        }
        const HERE: &str = "namespace\\";
        if written.get(..HERE.len()).is_some_and(|start| start.eq_ignore_ascii_case(HERE)) {
            return plain(self.own(&written[HERE.len()..]));
        }
        let (first, rest) = written.split_once('\\').map_or((written, None), |(first, rest)| (first, Some(rest)));
        let key = if rest.is_some() { Room::Type } else { room }.member(first);
        match (self.imports.get(&key), rest) {
            (Some(taken), rest) => {
                let full = rest.map_or(taken.full.clone(), |rest| format!("{}\\{rest}", taken.full));
                Meant { full, or_global: false, import: Some(taken.clone()) }
            }
            (None, rest) => {
                let is_shared = matches!(room, Room::Function | Room::Constant);
                Meant { full: self.own(written), or_global: is_shared && rest.is_none() && !self.name.is_empty(), import: None }
            }
        }
    }
}

/// The names that a text between quotes can stand for, if it is nothing else than one: `App\Row`, `App\Row::read`, `read`.
pub(super) fn quoted(text: &str) -> Vec<String> {
    let text = text.strip_prefix('\\').unwrap_or(text);
    let (name, member) = text.split_once("::").map_or((text, None), |(name, member)| (name, Some(member)));
    let is_word = |word: &str| {
        let starts = word.starts_with(|first: char| first == '_' || first.is_ascii_alphabetic() || !first.is_ascii());
        starts && word.chars().all(|each| each == '_' || each.is_ascii_alphanumeric() || !each.is_ascii())
    };
    if !name.split('\\').chain(member).all(is_word) {
        return Vec::new();
    }
    let mut keys = vec![Room::Type.full(name)];
    match member {
        Some(member) => keys.extend([Room::Function.member(member), Room::Constant.member(member)]),
        None => {
            keys.push(Room::Function.full(name));
            keys.extend((!name.contains('\\')).then(|| Room::Function.member(name)));
        }
    }
    keys
}

/// The names of methods that a comment tells a test library to call or to look for: `@dataProvider rows`.
pub(crate) fn in_comment(text: &str) -> Vec<std::ops::Range<usize>> {
    const TAGS: [(&str, bool); 4] = [("@dataProvider", false), ("@depends", false), ("@covers", true), ("@uses", true)];
    let mut found = Vec::new();
    // Only a doc comment has tags.
    let text = if text.starts_with("/**") { text } else { "" };
    for (at, tag, needs_class) in TAGS.iter().flat_map(|(tag, needs)| text.match_indices(tag).map(|(at, tag)| (at, tag, *needs))) {
        let line = text[at + tag.len()..].lines().next().unwrap_or_default();
        // `@dependsUsingShallowClone other`
        let words = line.split_once([' ', '\t']).map(|(_, rest)| rest.trim_start()).unwrap_or_default();
        let word = words.split_whitespace().next().unwrap_or_default();
        let (class, last) = word.rsplit_once("::").unwrap_or(("", word));
        let last = last.trim_end_matches("*/").trim_end_matches("()");
        // The last two name a class without a method as well.
        if !last.is_empty() && (!class.is_empty() || !needs_class) {
            let start = last.as_ptr() as usize - text.as_ptr() as usize;
            found.push(start..start + last.len());
        }
    }
    found.sort_by_key(|range| range.start);
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_keeps_the_case_that_counts() {
        assert_eq!(Room::Type.full("App\\Row"), "\\app\\row");
        assert_eq!(Room::Function.full("read"), "\\read()");
        assert_eq!(Room::Constant.full("App\\SIZE"), "\\app\\SIZE=");
        assert_eq!(Room::Variable.member("$Row"), "$Row");
        // Only ASCII letters have two cases.
        assert_eq!(Room::Type.full("Ärger"), "\\Ärger");
    }

    #[test]
    fn a_comment_names_what_a_test_library_calls() {
        let names = |text: &str| in_comment(text).into_iter().map(|at| text[at].to_string()).collect::<Vec<_>>();
        assert_eq!(names("/**\n * @dataProvider rows\n * @return Row\n */"), ["rows"]);
        assert_eq!(names("/** @depends Other::testRead */"), ["testRead"]);
        assert_eq!(names("/** @dependsUsingShallowClone one */"), ["one"]);
        assert_eq!(names("/** @covers \\App\\Row::read() */"), ["read"]);
        assert!(names("/** @covers \\App\\Row */").is_empty());
        assert!(names("/** @var Row $rows */").is_empty());
    }
}

/// Whether PHP itself has a function, a class or a constant with the name. Then nobody can declare another one without a
/// namespace.
pub(crate) fn is_built_in(room: Room, name: &str) -> bool {
    let line = match room {
        Room::Function => 1,
        Room::Type => 2,
        Room::Constant => 3,
        _ => return false,
    };
    let names = include_str!("built_in.txt").lines().nth(line).unwrap_or_default();
    let is_it = |each: &str| if room == Room::Constant { each == name } else { each.eq_ignore_ascii_case(name) };
    names.split(' ').any(is_it)
}
