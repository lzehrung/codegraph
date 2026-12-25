//! The changeable half of the engine: which path has which number, and which generation is the newest.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::facts::Language;
use super::generation::{Change, ChangeKind, Generation, Outcome, SourceFile, UpdateStats};
use super::tables::{FileId, PathKey, PathRules};

/// A file as TypeScript discovered it.
#[derive(Clone, Debug)]
pub(crate) struct Listing {
    pub path: Arc<str>,
    /// Nothing for a file that another engine owns.
    pub language: Option<Language>,
    pub signature: Arc<str>,
}

pub(crate) struct Project {
    rules: PathRules,
    numbers: HashMap<PathKey, FileId>,
    current: Arc<Generation>,
}

impl Project {
    pub(crate) fn new(rules: PathRules) -> Self {
        Self { numbers: HashMap::new(), current: Arc::new(Generation::empty(rules.clone())), rules }
    }

    #[cfg(test)]
    pub(crate) fn current(&self) -> &Arc<Generation> {
        &self.current
    }

    /// Which of the listed files must be read again, because their signature or language is not the known one.
    pub(crate) fn stale(&self, listing: &[Listing]) -> Vec<bool> {
        let is_known = |each: &Listing| {
            let known = self.known(each);
            known.is_some_and(|file| matches!(file.outcome, Outcome::Read | Outcome::Failed(_)))
        };
        listing.iter().map(|each| each.language.is_some() && !is_known(each)).collect()
    }

    /// The file of the newest generation that the listing describes as it is.
    fn known(&self, listing: &Listing) -> Option<&SourceFile> {
        let file = self.current.file(*self.numbers.get(&self.rules.key(&listing.path))?);
        let is_same = file.signature == listing.signature && file.language == listing.language;
        // Another spelling of the path is a change, because answers show it and rows stand in path order.
        (is_same && file.path == listing.path).then_some(file)
    }

    /// Makes the next generation from the new listing, the texts of its stale files and all manifests.
    ///
    /// A listed file whose text is missing counts as unreadable: `texts` must cover [`Self::stale`].
    pub(crate) fn commit(
        &mut self,
        listing: Vec<Listing>,
        mut texts: HashMap<usize, Option<String>>,
        manifests: Vec<(Arc<str>, String)>,
        threads: usize,
    ) -> (Arc<Generation>, UpdateStats) {
        let stale = self.stale(&listing);
        let is_foreign = |each: &Listing| self.known(each).is_some_and(|file| file.outcome == Outcome::Foreign);
        let foreign: Vec<_> = listing.iter().map(|each| each.language.is_none() && is_foreign(each)).collect();
        let mut changes = Vec::new();
        let mut listed = Vec::with_capacity(listing.len());
        let mut present = vec![false; self.current.len()];
        // Discovery can list a manifest too. It is still one file, with the one change that carries its text.
        let read_below: HashSet<_> = manifests.iter().map(|(path, _)| self.rules.key(path)).collect();
        let manifests = manifests.into_iter().map(|(path, text)| {
            let listing = Listing { path, language: None, signature: "".into() };
            (listing, Some(ChangeKind::Text(text)))
        });
        let count = listing.len();
        let sources = listing.into_iter().enumerate().map(|(index, each)| {
            let kind = match (each.language, stale[index]) {
                (None, _) if foreign[index] || read_below.contains(&self.rules.key(&each.path)) => None,
                (None, _) => Some(ChangeKind::Foreign),
                (Some(_), false) => None,
                (Some(_), true) => Some(texts.remove(&index).flatten().map_or(ChangeKind::NoText, ChangeKind::Text)),
            };
            (each, kind)
        });
        for (index, (each, kind)) in sources.chain(manifests).enumerate() {
            let next = FileId(self.numbers.len() as u32);
            let file = *self.numbers.entry(self.rules.key(&each.path)).or_insert(next);
            if index < count {
                listed.push(file);
            }
            if let Some(seen) = present.get_mut(file.index()) {
                *seen = true;
            }
            let Listing { path, language, signature } = each;
            if let Some(kind) = kind {
                changes.push(Change { file, path, language, signature, kind });
            }
        }
        for (index, _) in present.iter().enumerate().filter(|(_, present)| !**present) {
            let file = FileId(index as u32);
            let old = self.current.file(file);
            if old.outcome != Outcome::Gone {
                let (path, signature) = (old.path.clone(), "".into());
                changes.push(Change { file, path, language: None, signature, kind: ChangeKind::Gone });
            }
        }
        // New numbers must arrive in order, and removed files keep theirs.
        changes.sort_by_key(|change| change.file);
        let (next, stats) = self.current.next(changes, listed, threads);
        self.current = Arc::new(next);
        (self.current.clone(), stats)
    }
}
