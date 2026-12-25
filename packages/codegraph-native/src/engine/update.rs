//! One update: what is listed now, which texts that takes, and the generation that comes of it.
//!
//! An update owns its listing and only reads its base. So two updates of one project cannot see each other, and one
//! that fails or that nobody finishes leaves nothing behind. Which generation counts as the newest is up to whoever
//! asked for the update.

use std::sync::Arc;

use super::facts::Language;
use super::generation::{Change, ChangeKind, Generation, Outcome, UpdateStats};
use super::name::HashedSet;
use super::tables::FileId;

/// A file as TypeScript discovered it.
#[derive(Clone, Debug)]
pub(crate) struct Listing {
    pub path: Arc<str>,
    /// Nothing for a file that another engine owns.
    pub language: Option<Language>,
    pub signature: Arc<str>,
}

pub(crate) struct Update {
    base: Arc<Generation>,
    listing: Vec<Listing>,
    /// Positions of the listed files that must be read again, because the base has none like them.
    stale: Vec<usize>,
}

/// Why an update has no result. Its base is as good as before.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpdateError {
    /// There must be one text, or the word that it cannot be read, for each stale file.
    WrongTexts,
    /// A file is listed twice.
    Repeated,
}

impl Update {
    pub(crate) fn new(base: &Arc<Generation>, listing: Vec<Listing>) -> Self {
        // Deleted files keep their numbers. Once they are most of all, starting over is cheaper than dragging them on.
        let base = if base.is_worn() { Arc::new(base.emptied()) } else { base.clone() };
        let is_known = |each: &Listing| {
            let known = base.known(&each.path, each.language, &each.signature);
            known.is_some_and(|file| matches!(file.outcome, Outcome::Read | Outcome::Failed(_)))
        };
        let is_stale = |(_, each): &(usize, &Listing)| each.language.is_some() && !is_known(each);
        let stale = listing.iter().enumerate().filter(is_stale).map(|(index, _)| index).collect();
        Self { base, listing, stale }
    }

    pub(crate) fn stale(&self) -> &[usize] {
        &self.stale
    }

    /// Makes the next generation from the texts of the stale files, in their order, and all manifests. A file whose
    /// text is missing counts as unreadable and is stale again the next time.
    pub(crate) fn finish(
        &self,
        texts: Vec<Option<String>>,
        manifests: Vec<(Arc<str>, String)>,
        threads: usize,
    ) -> Result<(Generation, UpdateStats), UpdateError> {
        if texts.len() != self.stale.len() {
            return Err(UpdateError::WrongTexts);
        }
        let mut numbers = self.base.numbers().clone();
        let rules = self.base.rules();
        let mut number = |path: &str| {
            let key = rules.key(path);
            let next = FileId(numbers.len() as u32);
            let known = numbers.get(&key).copied();
            known.unwrap_or_else(|| *Arc::make_mut(&mut numbers).entry(key).or_insert(next))
        };
        let mut changes = Vec::new();
        let mut present = HashedSet::default();
        let mut listed = Vec::with_capacity(self.listing.len());
        // Discovery can list a manifest too. It is still one file, with the one change that carries its text.
        let read_below: HashedSet<_> = manifests.iter().map(|(path, _)| rules.key(path)).collect();
        let mut texts = self.stale.iter().zip(texts).peekable();
        for (index, each) in self.listing.iter().enumerate() {
            let Listing { path, language, signature } = each.clone();
            let file = number(&path);
            if !present.insert(file) {
                return Err(UpdateError::Repeated);
            }
            listed.push(file);
            let read = texts.next_if(|(stale, _)| **stale == index).map(|(_, text)| text);
            let kind = match (language, read) {
                (Some(_), read) => read.map(|text| text.map_or(ChangeKind::NoText, ChangeKind::Text)),
                (None, _) if read_below.contains(&rules.key(&path)) => None,
                (None, _) => self.base.known(&path, None, &signature).is_none().then_some(ChangeKind::Foreign),
            };
            changes.extend(kind.map(|kind| Change { file, path, language, signature, kind }));
        }
        for (path, text) in manifests {
            let file = number(&path);
            present.insert(file);
            changes.push(Change { file, path, language: None, signature: "".into(), kind: ChangeKind::Text(text) });
        }
        for file in self.base.files_left().filter(|file| !present.contains(file)) {
            let path = self.base.file(file).path.clone();
            changes.push(Change { file, path, language: None, signature: "".into(), kind: ChangeKind::Gone });
        }
        // New numbers must arrive in order.
        changes.sort_by_key(|change| change.file);
        Ok(self.base.next(numbers, changes, listed, threads))
    }
}
