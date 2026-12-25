//! One immutable state of the project, and how the next one is made from it.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use super::facts::{lower, FileFacts, Language, LowerError};
use super::name::hash_of;
use super::parallel;
use super::resolve::{resolve_file, resolve_imports, FileResults, ImportResults};
use super::tables::{ChangedKeys, Contribution, FileId, FileState, Manifest, PathRules, Reader, Row, Tables, UnitId};

/// What became of a file's text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Read,
    /// Another engine owns the language. The file is known here, so that a path can lead to it.
    Foreign,
    /// Not listed any more. Its number stays reserved.
    Gone,
    Manifest,
    /// The text could not be loaded.
    NoText,
    Failed(LowerError),
}

impl Outcome {
    /// 0 for a file that was read, 1 for a failure, 2 for everything this engine does not index.
    pub(crate) fn code(self) -> u32 {
        match self {
            Self::Read => 0,
            Self::NoText | Self::Failed(_) => 1,
            Self::Foreign | Self::Gone | Self::Manifest => 2,
        }
    }
}

/// One file of one generation.
#[derive(Clone, Debug)]
pub(crate) struct SourceFile {
    pub path: Arc<str>,
    pub language: Option<Language>,
    /// What TypeScript uses to see whether the text on disk changed.
    pub signature: Arc<str>,
    pub outcome: Outcome,
    pub facts: Option<Arc<FileFacts>>,
    text: u64,
}

/// A file to put into the next generation.
#[derive(Debug)]
pub(crate) struct Change {
    pub file: FileId,
    pub path: Arc<str>,
    pub language: Option<Language>,
    pub signature: Arc<str>,
    pub kind: ChangeKind,
}

#[derive(Debug)]
pub(crate) enum ChangeKind {
    Text(String),
    NoText,
    Foreign,
    Gone,
}

pub(crate) struct Generation {
    pub number: u64,
    files: Vec<SourceFile>,
    /// The listed files in the project's order, which is the order of every answer.
    listed: Vec<FileId>,
    tables: Tables,
    /// Filled when somebody asks. A reader of an old generation fills them from the old tables.
    imports: Lazy<ImportResults>,
    results: Lazy<FileResults>,
}

/// One value per file, worked out on the first request.
type Lazy<T> = Vec<OnceLock<Arc<T>>>;

/// What an update did, for tests and reports.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct UpdateStats {
    pub lowered: u32,
    pub changed_keys: u32,
    /// Files whose earlier results still hold.
    pub kept_results: u32,
    pub dropped_results: u32,
    /// Microseconds spent on the facts and rows of the changed files, and on the tables.
    pub facts_us: u32,
    pub tables_us: u32,
}

impl Generation {
    pub(crate) fn empty(rules: PathRules) -> Self {
        let (imports, results) = (Vec::new(), Vec::new());
        Self { number: 0, files: Vec::new(), listed: Vec::new(), tables: Tables::new(rules), imports, results }
    }

    /// The generation after `changes`. This one stays as it is, also for files nobody has asked about yet.
    pub(crate) fn next(&self, changes: Vec<Change>, listed: Vec<FileId>, threads: usize) -> (Self, UpdateStats) {
        let rules = self.tables.rules();
        let threads = parallel::threads_for(changes.len(), threads);
        let started = Instant::now();
        let built = parallel::map(&changes, threads, |change| self.build(rules, change));
        let mut stats = UpdateStats { facts_us: started.elapsed().as_micros() as u32, ..UpdateStats::default() };
        let mut files = self.files.clone();
        let mut states = Vec::with_capacity(built.len());
        for (change, (file, rows)) in changes.iter().zip(built) {
            stats.lowered += u32::from(file.outcome == Outcome::Read);
            states.push((change.file, FileState { path: file.path.clone(), rows }));
            if change.file.index() == files.len() {
                files.push(file);
            } else {
                files[change.file.index()] = file;
            }
        }
        let started = Instant::now();
        let (tables, changed) = self.tables.with(states);
        stats.tables_us = started.elapsed().as_micros() as u32;
        stats.changed_keys = changed.len() as u32;
        let same_facts = |index: usize| match (self.files.get(index).map(|old| &old.facts), &files[index].facts) {
            (Some(Some(old)), Some(new)) => Arc::ptr_eq(old, new),
            _ => false,
        };
        let imports =
            carry_over(&self.imports, files.len(), |index, old| same_facts(index) && !touched(&old.reads, &changed));
        let results = carry_over(&self.results, files.len(), |index, old| {
            let holds = same_facts(index) && !touched(&old.reads, &changed);
            stats.kept_results += u32::from(holds);
            stats.dropped_results += u32::from(!holds);
            holds
        });
        (Self { number: self.number + 1, files, listed, tables, imports, results }, stats)
    }

    fn build(&self, rules: &PathRules, change: &Change) -> (SourceFile, Contribution) {
        let mut file = SourceFile {
            path: change.path.clone(),
            language: change.language,
            signature: change.signature.clone(),
            outcome: Outcome::Gone,
            facts: None,
            text: 0,
        };
        let text = match &change.kind {
            ChangeKind::Text(text) => text,
            ChangeKind::Gone => return (file, Contribution::default()),
            ChangeKind::Foreign => {
                file.outcome = Outcome::Foreign;
                return (file, Row::of_file(rules, change.file, &change.path, None, None));
            }
            ChangeKind::NoText => {
                file.outcome = Outcome::NoText;
                return (file, Row::of_file(rules, change.file, &change.path, change.language, None));
            }
        };
        if Manifest::is_one(&change.path) {
            file.outcome = Outcome::Manifest;
            return (file, Row::of_manifest(rules, &change.path, text));
        }
        file.text = hash_of(text);
        let old = self.files.get(change.file.index());
        let same = old.filter(|old| old.text == file.text && old.language == file.language && old.facts.is_some());
        if let Some(same) = same {
            // A new time stamp on the same text. The facts, and with them every result, stay the same objects.
            file.facts = same.facts.clone();
            file.outcome = Outcome::Read;
        } else if let Some(language) = change.language {
            // A bug in one lowering must cost one file, not the project.
            let lowered = catch_unwind(AssertUnwindSafe(|| lower(language, text))).unwrap_or(Err(LowerError::Failed));
            file.outcome = lowered.as_ref().map_or_else(|error| Outcome::Failed(*error), |_| Outcome::Read);
            file.facts = lowered.ok().map(Arc::new);
        }
        let rows = Row::of_file(rules, change.file, &change.path, change.language, file.facts.as_deref());
        (file, rows)
    }

    pub(crate) fn file(&self, id: FileId) -> &SourceFile {
        &self.files[id.index()]
    }

    /// The listed files in project order.
    pub(crate) fn listed(&self) -> &[FileId] {
        &self.listed
    }

    pub(crate) fn len(&self) -> usize {
        self.files.len()
    }

    pub(crate) fn facts(&self, id: FileId) -> Option<&FileFacts> {
        self.files.get(id.index())?.facts.as_deref()
    }

    /// The results of one file, worked out on the first request.
    pub(crate) fn results(&self, id: FileId) -> Option<&Arc<FileResults>> {
        let facts = self.facts(id)?;
        Some(self.results[id.index()].get_or_init(|| Arc::new(resolve_file(id, facts, Reader::new(&self.tables)))))
    }

    /// Where the imports of one file lead.
    pub(crate) fn imports(&self, id: FileId) -> Option<&Arc<ImportResults>> {
        let facts = self.facts(id)?;
        Some(self.imports[id.index()].get_or_init(|| Arc::new(resolve_imports(id, facts, Reader::new(&self.tables)))))
    }

    pub(crate) fn is_resolved(&self, id: FileId) -> bool {
        self.results.get(id.index()).is_some_and(|results| results.get().is_some())
    }

    /// The Go package or ECMAScript module a file belongs to.
    pub(crate) fn unit(&self, id: FileId) -> Option<UnitId> {
        self.tables.unit(id)
    }

    /// Works out the results of every file, for answers that need all of them.
    pub(crate) fn resolve_all(&self, threads: usize) {
        let missing = |id: &FileId| self.facts(*id).is_some() && self.results[id.index()].get().is_none();
        let open: Vec<_> = self.listed.iter().copied().filter(missing).collect();
        if !open.is_empty() {
            parallel::map(&open, parallel::threads_for(open.len(), threads), |id| {
                self.results(*id);
            });
        }
    }

    /// The files whose module index is not the very same as in `other`.
    pub(crate) fn changed_modules<'a>(&'a self, other: &'a Self) -> impl Iterator<Item = FileId> + 'a {
        let facts = |generation: &'a Self, id: FileId| generation.files.get(id.index())?.facts.as_ref();
        let same = move |id: FileId| {
            let same_facts =
                facts(self, id).zip(facts(other, id)).is_some_and(|(left, right)| Arc::ptr_eq(left, right));
            same_facts
                && self.imports(id).zip(other.imports(id)).is_some_and(|(left, right)| left.targets == right.targets)
        };
        self.listed.iter().copied().filter(move |id| !same(*id))
    }
}

fn touched(reads: &[super::tables::KeyHash], changed: &ChangedKeys) -> bool {
    !changed.is_empty() && reads.iter().any(|key| changed.contains(key))
}

/// The values of the last generation that still hold.
fn carry_over<T>(old: &Lazy<T>, len: usize, mut holds: impl FnMut(usize, &T) -> bool) -> Lazy<T> {
    let keep = |index: usize| old.get(index).and_then(OnceLock::get).filter(|value| holds(index, value)).cloned();
    (0..len).map(keep).map(|value| value.map_or_else(OnceLock::new, OnceLock::from)).collect()
}
