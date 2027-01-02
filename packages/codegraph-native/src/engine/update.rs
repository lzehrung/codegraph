//! One update: what is listed now, which texts that takes, and the generation that comes of it.
//!
//! An update owns its listing and only reads its base. So two updates of one project cannot see each other, and one
//! that fails or that nobody finishes leaves nothing behind. Which generation counts as the newest is up to whoever
//! asked for the update.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, PoisonError};

use super::facts::{lower_sound, Bytes, FileFacts, Language, Script};
use super::generation::{Change, ChangeKind, Generation, Kept, Outcome, UpdateStats};
use super::name::{HashedMap, HashedSet};
use super::parallel;
use super::tables::FileId;
use super::work::{count, Work};

/// A file as TypeScript discovered it.
#[derive(Clone, Debug)]
pub(crate) struct Listing {
    pub path: Arc<str>,
    /// Nothing for a file that another engine owns.
    pub language: Option<Language>,
    /// What names the content of an owned file. Without it the file is read again every time.
    pub signature: Option<Arc<str>>,
}

/// What reading a stale file gave.
#[derive(Clone, Debug)]
pub(crate) struct Reading {
    /// Nothing when the file could not be read.
    pub text: Option<String>,
    /// What of the text is script, if the file holds something else as well.
    pub script: Option<Script>,
    /// Whether this is the content that the signature names. It is not when the file changed after it was listed, and
    /// the signature must not vouch for it when the file changes back.
    pub is_signed: bool,
    /// Whether the bytes of the file are UTF-8. Where they are not, the text holds U+FFFD in place of them.
    pub is_utf8: bool,
}

pub(crate) struct Update {
    base: Arc<Generation>,
    listing: Vec<Listing>,
    /// Positions of the listed files that must be read again, because the base has none like them.
    stale: Vec<usize>,
    /// What a store had for others that the base does not know, by their positions.
    kept: Vec<(usize, Kept)>,
    /// What [`Self::torn`] has read on the way, by the position of the file.
    lowered: Mutex<HashedMap<usize, Arc<FileFacts>>>,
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
            let known = base.known(&each.path, each.language, each.signature.as_deref());
            each.signature.is_some() && known.is_some_and(|file| file.outcome.is_reusable())
        };
        let is_stale = |(_, each): &(usize, &Listing)| each.language.is_some() && !is_known(each);
        let stale: Vec<_> = listing.iter().enumerate().filter(is_stale).map(|(index, _)| index).collect();
        count(Work::FilesRead, stale.len());
        Self { base, listing, stale, kept: Vec::new(), lowered: Mutex::default() }
    }

    /// Takes what a store has for the stale files, in their order, or nothing for one. A file whose facts came through is
    /// not stale any more.
    pub(crate) fn restore(&mut self, found: &[Option<Bytes>], threads: usize) {
        let threads = parallel::threads_for(found.len(), threads);
        let found = parallel::map(found, threads, |bytes| bytes.as_ref().and_then(Kept::from_bytes));
        let previously_kept = self.kept.len();
        for (at, kept) in std::mem::take(&mut self.stale).into_iter().zip(found) {
            match kept {
                Some(kept) => self.kept.push((at, kept)),
                None => self.stale.push(at),
            }
        }
        // A later restore can fill an earlier hole; finish consumes these in listing order.
        if previously_kept != 0 && previously_kept != self.kept.len() {
            self.kept.sort_unstable_by_key(|(at, _)| *at);
        }
    }

    pub(crate) fn stale(&self) -> &[usize] {
        &self.stale
    }

    /// The places among the stale files of those whose rules take what another reader has found.
    pub(crate) fn takes_found(&self) -> impl Iterator<Item = usize> + '_ {
        let takes = |index: &usize| self.listing[*index].language.is_some_and(|language| language.rules().takes_found);
        self.stale.iter().enumerate().filter(move |(_, index)| takes(index)).map(|(at, _)| at)
    }

    /// The stale files with a mistake in their text for which [`Self::finish`] takes what another reader has found there,
    /// by their place among the stale ones.
    pub(crate) fn torn(&self, texts: &[Option<String>], threads: usize) -> Vec<usize> {
        let asked: Vec<_> = self.stale.iter().zip(texts).enumerate().collect();
        let is_torn = |(at, (index, text)): &(usize, (&usize, &Option<String>))| {
            let Listing { path, language, .. } = &self.listing[**index];
            let (language, text) = (language.filter(|language| language.rules().takes_found)?, text.as_ref()?);
            // Whatever goes wrong here goes wrong in `finish` as well, which says so.
            let read = catch_unwind(AssertUnwindSafe(|| lower_sound(language, path, text))).ok()?.ok()?;
            let Some(facts) = read else { return Some(*at) };
            self.lowered.lock().unwrap_or_else(PoisonError::into_inner).insert(**index, Arc::new(facts));
            None
        };
        let threads = parallel::threads_for(asked.len(), threads);
        parallel::map(&asked, threads, is_torn).into_iter().flatten().collect()
    }

    /// Makes the next generation from the texts of the stale files, in their order, and all manifests. What has no text
    /// could not be read. Such a file is stale again the next time.
    pub(crate) fn finish(
        &self,
        readings: Vec<Reading>,
        manifests: Vec<(Arc<str>, Option<String>)>,
        threads: usize,
    ) -> Result<(Generation, UpdateStats), UpdateError> {
        if readings.len() != self.stale.len() {
            return Err(UpdateError::WrongTexts);
        }
        let mut lowered = std::mem::take(&mut *self.lowered.lock().unwrap_or_else(PoisonError::into_inner));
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
        let mut readings = self.stale.iter().zip(readings).peekable();
        let mut kept = self.kept.iter().peekable();
        for (index, each) in self.listing.iter().enumerate() {
            let Listing { path, language, signature } = each.clone();
            let file = number(&path);
            if !present.insert(file) {
                return Err(UpdateError::Repeated);
            }
            listed.push(file);
            let read = readings.next_if(|(stale, _)| **stale == index).map(|(_, reading)| reading);
            let signature = signature.filter(|_| read.as_ref().is_none_or(|reading| reading.is_signed));
            let is_utf8 = read.as_ref().is_none_or(|reading| reading.is_utf8);
            let kept = kept.next_if(|(at, _)| *at == index).map(|(_, kept)| ChangeKind::Kept(kept.clone()));
            let kind = match (language, read) {
                (Some(_), Some(Reading { text, script, .. })) => {
                    Some(text.map_or(ChangeKind::NoText, |text| match lowered.remove(&index) {
                        Some(facts) => ChangeKind::Lowered(text, facts),
                        None => ChangeKind::Text(text, script),
                    }))
                }
                (Some(_), None) => kept,
                (None, _) if read_below.contains(&rules.key(&path)) => None,
                (None, _) => {
                    // It can have been a manifest that nobody reads any more, or something that nobody could read.
                    let known = self.base.known(&path, None, None).map(|known| known.outcome);
                    (known != Some(Outcome::Foreign)).then_some(ChangeKind::Foreign)
                }
            };
            changes.extend(kind.map(|kind| Change { file, path, language, signature, kind, is_utf8 }));
        }
        for (path, text) in manifests {
            let file = number(&path);
            present.insert(file);
            let kind = text.map_or(ChangeKind::NoText, |text| ChangeKind::Text(text, None));
            changes.push(Change { file, path, language: None, signature: None, kind, is_utf8: true });
        }
        // What nobody lists stays until somebody has looked whether it is still there ([`Generation::beside`]).
        let beside: HashedSet<_> = self.base.unlisted().difference(&present).copied().collect();
        for file in self.base.files_left().filter(|file| !present.contains(file) && !beside.contains(file)) {
            let path = self.base.file(file).path.clone();
            let kind = ChangeKind::Gone;
            changes.push(Change { file, path, language: None, signature: None, kind, is_utf8: true });
        }
        // New numbers must arrive in order.
        changes.sort_by_key(|change| change.file);
        Ok(self.base.next(numbers, changes, listed, beside, threads))
    }
}
