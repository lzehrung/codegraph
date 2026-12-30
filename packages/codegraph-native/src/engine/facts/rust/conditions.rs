//! `#[cfg(...)]`: what must hold for code to be in a build, and what single words say about the usual one.

use super::*;

/// Whether a word holds in the usual build, the tests of a Unix machine. Nothing for one that a manifest or a flag sets.
pub(crate) fn usual(word: &str) -> Option<bool> {
    match word.split_once(" = ") {
        Some(("target_os", os)) => Some(os == "\"linux\""),
        Some(("target_family", family)) => Some(family == "\"unix\""),
        None if matches!(word, "test" | "unix" | "debug_assertions") => Some(true),
        None if word == "windows" => Some(false),
        _ => None,
    }
}

impl Condition {
    /// Whether it holds if `is` says that of each word. Nothing if that depends on a word that nobody knows.
    pub(crate) fn holds(&self, is: &dyn Fn(&str) -> Option<bool>) -> Option<bool> {
        let (each, wanted) = match self {
            Self::Is(word) => return is(word),
            Self::Not(each) | Self::Any(each) => (each, true),
            Self::All(each) => (each, false),
        };
        let found: Vec<_> = each.iter().map(|one| one.holds(is)).collect();
        let is_decided = found.contains(&Some(wanted)) || !found.contains(&None);
        let holds = found.contains(&Some(wanted)) == wanted;
        is_decided.then_some(holds != matches!(self, Self::Not(_)))
    }

    /// What it says about single words where it holds, or where it does not.
    pub(crate) fn told<'c>(&'c self, holds: bool, words: &mut Vec<(&'c str, bool)>) {
        match (self, holds) {
            (Self::Is(word), _) => words.push((word, holds)),
            (Self::All(each), true) => each.iter().for_each(|one| one.told(true, words)),
            (Self::Not(each), true) | (Self::Any(each), false) => each.iter().for_each(|one| one.told(false, words)),
            _ => {}
        }
    }
}

impl Rust<'_, '_> {
    /// The conditions in a list.
    pub(super) fn conditions(&self, list: Node) -> Vec<Condition> {
        let words = parts(list).filter(|word| word.kind() == "identifier");
        words
            .map(|word| {
                let (text, next) = (self.b.text(word), word.next_sibling());
                let inner = || next.map_or(Vec::new(), |list| self.conditions(list));
                match (text, next.map_or("", |next| next.kind())) {
                    ("not", "token_tree") => Condition::Not(inner()),
                    ("any", "token_tree") => Condition::Any(inner()),
                    ("all", "token_tree") => Condition::All(inner()),
                    (_, "=") => {
                        let value = next.and_then(|next| next.next_sibling()).map_or("", |value| self.b.text(value));
                        Condition::Is(format!("{text} = {value}").into())
                    }
                    _ => Condition::Is(text.into()),
                }
            })
            .collect()
    }

    /// Reads an item or a statement that only some builds have.
    pub(super) fn under(&mut self, mut conditions: Vec<Condition>, item: Node) -> TermId {
        let own = if conditions.len() == 1 { conditions.remove(0) } else { Condition::All(conditions) };
        let (span, around) = (self.b.span(item), self.b.facts.conditions.last().and_then(|(_, around)| around.clone()));
        self.b.facts.conditions.push((span.start, Some(own)));
        let value = self.node(item);
        self.b.facts.conditions.push((span.end, around));
        value
    }
}
