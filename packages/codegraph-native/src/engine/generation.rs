//! One immutable state of the project, and how the next one is made from it.

use std::cell::LazyCell;
use std::cmp::Reverse;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use super::facts::{lower, words_of, Bytes, FileFacts, Language, LowerError, Stored, TypePath, UseId};
use super::mentions::{Importers, Mentions, Outdated, Source};
use super::name::{hash_of, HashedMap, HashedSet, Name};
use super::parallel;
use super::resolve::{has_member, resolve_file, resolve_imports, taken_behind_dot, FileResults, ImportResults};
use super::tables::{
    ChangedKeys, Contribution, FileId, FileState, KeyHash, Modules, News, Passed, Passes, PathKey, PathRules, Reader,
    Row, Tables, UnitId,
};
use super::work::{count, Work};

/// What became of a file's text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Read,
    /// Another engine owns the language. The file is known here, so that a path can lead to it.
    Foreign,
    /// Something stands at a path where an import looks, and nobody can or may read it.
    Closed,
    /// Not listed any more. Its number stays reserved.
    Gone,
    Manifest,
    /// The text could not be loaded.
    NoText,
    /// There is a text, but nobody could read more than its words.
    Failed(LowerError),
}

impl Outcome {
    /// 0 for a file that was read, 1 for everything this engine does not index, and then one number for each failure.
    pub(crate) fn code(self) -> u32 {
        match self {
            Self::Read => 0,
            Self::Foreign | Self::Closed | Self::Gone | Self::Manifest => 1,
            Self::NoText => 2,
            Self::Failed(error) => 3 + error as u32,
        }
    }

    /// Whether the same text ends the same way again, so that what is left of it can stand for it. A refusal for size or
    /// depth is a property of the text. A parser or a rule that broke may work the next time, and a text that could not
    /// be loaded was never read.
    pub(crate) fn is_reusable(self) -> bool {
        matches!(self, Self::Read | Self::Failed(LowerError::TooDeep | LowerError::TooLarge))
    }
}

/// The code of a file that was read although its bytes are not UTF-8, beside the codes of [`Outcome`].
const REPLACED_BYTES: u32 = 7;

/// One file of one generation.
#[derive(Clone, Debug)]
pub(crate) struct SourceFile {
    pub path: Arc<str>,
    pub language: Option<Language>,
    /// What TypeScript uses to see whether the text on disk changed.
    pub signature: Option<Arc<str>>,
    pub outcome: Outcome,
    pub facts: Option<Arc<FileFacts>>,
    /// False for a file whose text holds U+FFFD in place of bytes that are no UTF-8.
    pub is_utf8: bool,
    text: u64,
}

impl SourceFile {
    /// About how many bytes a generation holds for the file when everything was asked: facts, rows and results.
    /// Measured on projects of 460 to 10,000 files.
    fn weight(&self) -> usize {
        self.facts.as_ref().map_or(0, |facts| 8 * facts.lines.len() as usize + 7 * 1024)
    }

    /// Whether its facts are those of an earlier generation, so that everything that comes of them alone is the same.
    fn has_facts_of(&self, old: Option<&Self>) -> bool {
        let old = old.and_then(|old| old.facts.as_ref());
        self.facts.as_ref().zip(old).is_some_and(|(is, was)| Arc::ptr_eq(is, was))
    }

    /// What TypeScript shows of the file: the code of its outcome, or that it was read with replaced bytes.
    pub(crate) fn code(&self) -> u32 {
        if !self.is_utf8 && self.outcome == Outcome::Read {
            return REPLACED_BYTES;
        }
        self.outcome.code()
    }

    /// What a store keeps of the file, in the order of [`Kept::from_bytes`] and behind its sum. Nothing for one that
    /// has to be read again.
    pub(crate) fn to_bytes(&self) -> Option<Vec<u8>> {
        // Written out, so that somebody has to say of a new field whether it is a part of what is kept.
        let Self { path: _, language: _, signature: _, outcome, facts, is_utf8, text } = self;
        let facts = facts.as_ref().filter(|_| outcome.is_reusable())?;
        let mut bytes = vec![0; size_of::<u64>()];
        (outcome.code() as u8).put(&mut bytes);
        is_utf8.put(&mut bytes);
        text.put(&mut bytes);
        facts.put(&mut bytes);
        let (sum, rest) = bytes.split_at_mut(size_of::<u64>());
        sum.copy_from_slice(&hash_of(&*rest).to_le_bytes());
        Some(bytes)
    }
}

/// What a store kept of a text for this process. It depends on the text, the language and this engine alone.
#[derive(Clone)]
pub(crate) struct Kept {
    outcome: Outcome,
    is_utf8: bool,
    text: u64,
    bytes: Bytes,
    /// Where the facts start in them.
    at: usize,
}

impl Kept {
    /// Nothing for bytes that are damaged.
    pub(crate) fn from_bytes(bytes: &Bytes) -> Option<Self> {
        let all = (**bytes).as_ref();
        let mut rest = all;
        if u64::take(&mut rest)? != hash_of(rest) {
            return None;
        }
        let code = u8::take(&mut rest)?.into();
        let reusable = [Outcome::Read, Outcome::Failed(LowerError::TooDeep), Outcome::Failed(LowerError::TooLarge)];
        let outcome = reusable.into_iter().find(|outcome| outcome.code() == code)?;
        let (is_utf8, text) = Stored::take(&mut rest)?;
        Some(Self { outcome, is_utf8, text, bytes: bytes.clone(), at: all.len() - rest.len() })
    }
}

/// A file to put into the next generation. One without a language is a manifest, unless it is foreign or gone.
pub(crate) struct Change {
    pub file: FileId,
    pub path: Arc<str>,
    pub language: Option<Language>,
    pub signature: Option<Arc<str>>,
    pub kind: ChangeKind,
    pub is_utf8: bool,
}

pub(crate) enum ChangeKind {
    Text(String),
    /// From a store, in place of the text.
    Kept(Kept),
    NoText,
    Foreign,
    Closed,
    Gone,
}

pub(crate) struct Generation {
    pub number: u64,
    /// The number of every path that this generation or one before it listed.
    numbers: Arc<HashedMap<PathKey, FileId>>,
    files: Vec<SourceFile>,
    /// What [`SourceFile::weight`] says of all of them.
    weight: usize,
    /// The listed files in the project's order, which is the order of every answer.
    listed: Vec<FileId>,
    /// The files that nobody lists and that an import leads to, such as data and what a project ignores.
    beside: HashedSet<FileId>,
    tables: Tables,
    /// Filled when somebody asks. A reader of an old generation fills them from the old tables.
    imports: Lazy<ImportResults>,
    results: Lazy<FileResults>,
    passed: Passed,
    importers: OnceLock<Importers>,
    mentions: OnceLock<Mentions>,
    /// What an earlier generation had there.
    outdated: Option<Outdated>,
}

/// Below this many files, numbers of deleted ones are not worth a fresh start.
const MIN_WORN: usize = 64;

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

impl UpdateStats {
    /// The work of two updates in a row. What the second one drops was not kept.
    pub(crate) fn and(self, next: Self) -> Self {
        Self {
            lowered: self.lowered + next.lowered,
            changed_keys: self.changed_keys + next.changed_keys,
            kept_results: next.kept_results,
            dropped_results: self.dropped_results + next.dropped_results,
            facts_us: self.facts_us + next.facts_us,
            tables_us: self.tables_us + next.tables_us,
        }
    }
}

impl Generation {
    pub(crate) fn empty(rules: PathRules) -> Self {
        Self {
            number: 0,
            numbers: Arc::default(),
            files: Vec::new(),
            weight: 0,
            listed: Vec::new(),
            beside: HashedSet::default(),
            tables: Tables::new(rules),
            imports: Vec::new(),
            results: Vec::new(),
            passed: Passed::default(),
            importers: OnceLock::new(),
            mentions: OnceLock::new(),
            outdated: None,
        }
    }

    /// About how many bytes it holds when everything was asked.
    pub(crate) fn weight(&self) -> usize {
        self.weight
    }

    /// The generation after `changes`. This one stays as it is, also for files nobody has asked about yet.
    pub(crate) fn next(
        &self,
        numbers: Arc<HashedMap<PathKey, FileId>>,
        changes: Vec<Change>,
        listed: Vec<FileId>,
        beside: HashedSet<FileId>,
        threads: usize,
    ) -> (Self, UpdateStats) {
        let rules = self.rules();
        let threads = parallel::threads_for(changes.len(), threads);
        let started = Instant::now();
        // Whoever starts the largest text last keeps all other threads waiting, so it goes first.
        let size = |change: &Change| if let ChangeKind::Text(text) = &change.kind { text.len() } else { 0 };
        let mut order: Vec<_> = changes.iter().collect();
        if threads > 1 {
            order.sort_by_key(|change| Reverse(size(change)));
        }
        let built = parallel::map(&order, threads, |change| self.build(rules, change));
        let mut stats = UpdateStats { facts_us: started.elapsed().as_micros() as u32, ..UpdateStats::default() };
        let (mut files, mut weight) = (self.files.clone(), self.weight);
        let mut states = Vec::with_capacity(built.len());
        let mut built: Vec<_> = order.into_iter().zip(built).collect();
        built.sort_unstable_by_key(|(change, _)| change.file);
        for (change, (file, rows)) in built {
            let old = files.get(change.file.index());
            let is_read = matches!(change.kind, ChangeKind::Text(_));
            stats.lowered += u32::from(is_read && file.facts.is_some() && !file.has_facts_of(old));
            weight = weight + file.weight() - old.map_or(0, SourceFile::weight);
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
        let imports = carry_over(&self.imports, files.len(), |index, old| {
            files[index].has_facts_of(self.files.get(index)) && !touched(&old.reads, &changed)
        });
        let mut next = Self {
            number: self.number + 1,
            numbers,
            files,
            weight,
            listed,
            beside,
            tables,
            imports,
            results: Vec::new(),
            passed: Passed::default(),
            importers: OnceLock::new(),
            mentions: OnceLock::new(),
            outdated: None,
        };
        let news = LazyCell::new(|| self.news(&next));
        next.results = carry_over(&self.results, next.files.len(), |index, old| {
            let is_same = next.files[index].has_facts_of(self.files.get(index));
            // What modules give is asked for again, and the results only fall if the answer is another one.
            let holds = is_same && !touched(&old.reads.keys, &changed) && news.leaves(&old.reads, &next);
            stats.kept_results += u32::from(holds);
            stats.dropped_results += u32::from(!holds);
            holds
        });
        next.outdated = self.outdated(&next);
        (next, stats)
    }

    /// What the next generation has to tell about the names that modules give.
    fn news(&self, next: &Self) -> News {
        let mut news = News::default();
        for index in 0..next.files.len() {
            let file = FileId(index as u32);
            if !is_kept(&self.imports, &next.imports, index) {
                news.note(self.passes(file), next.passes(file));
            }
        }
        news
    }

    /// What is left of [`Self::mentions`] for the next generation, if anybody asked for it.
    fn outdated(&self, next: &Self) -> Option<Outdated> {
        let mut outdated = self.mentions.get().map(Outdated::from).or_else(|| self.outdated.clone())?;
        for (index, file) in next.files.iter().enumerate() {
            let id = FileId(index as u32);
            let old = self.files.get(index);
            if file.language.is_none() && old.is_none_or(|old| old.language.is_none()) {
                continue;
            }
            let has_leads =
                |facts: &FileFacts| !facts.rules().renames_imports || is_kept(&self.imports, &next.imports, index);
            let is_same = file.has_facts_of(old)
                && old.is_some_and(|old| old.is_utf8 == file.is_utf8)
                && file.facts.as_ref().is_some_and(|facts| has_leads(facts));
            if !is_same {
                outdated.files.entry(id).or_insert_with(|| self.source(id));
            }
        }
        Some(outdated)
    }

    /// What decides about a file in [`Self::mentions`], or nothing for one that this engine does not read.
    fn source(&self, id: FileId) -> Option<Source> {
        let SourceFile { language, facts, is_utf8, .. } = self.files.get(id.index())?;
        let has_clauses = facts.as_ref().is_some_and(|facts| facts.rules().renames_imports);
        let leads = if has_clauses { self.imports(id).cloned() } else { None };
        Some(Source { family: (*language)?.family(), facts: facts.clone(), leads, is_utf8: *is_utf8 })
    }

    /// Which units import from which.
    pub(crate) fn importers(&self) -> &Importers {
        self.importers.get_or_init(|| Importers::new(&self.listed, |file| self.imports(file), |file| self.unit(file)))
    }

    /// Which files have to do with a name or a module.
    pub(crate) fn mentions(&self) -> &Mentions {
        self.mentions_with(1)
    }

    /// The same, with so many threads if nobody asked before.
    pub(crate) fn mentions_with(&self, threads: usize) -> &Mentions {
        let source = |file| self.source(file);
        self.mentions.get_or_init(|| Mentions::new(self.outdated.as_ref(), &self.listed, source, threads))
    }

    pub(crate) fn rules(&self) -> &PathRules {
        self.tables.rules()
    }

    pub(crate) fn numbers(&self) -> &Arc<HashedMap<PathKey, FileId>> {
        &self.numbers
    }

    /// The file that a listing describes just as this generation has it. Another spelling of the path is a difference,
    /// because answers show it and rows stand in path order.
    pub(crate) fn known(&self, path: &str, language: Option<Language>, signature: Option<&str>) -> Option<&SourceFile> {
        let file = self.file(*self.numbers.get(&self.rules().key(path))?);
        let is_same = *file.path == *path && file.signature.as_deref() == signature && file.language == language;
        (is_same && file.outcome != Outcome::Gone).then_some(file)
    }

    /// The files that are not deleted.
    pub(crate) fn files_left(&self) -> impl Iterator<Item = FileId> + '_ {
        let left = |(_, file): &(usize, &SourceFile)| file.outcome != Outcome::Gone;
        self.files.iter().enumerate().filter(left).map(|(index, _)| FileId(index as u32))
    }

    /// How many files this engine owns without a last word about their text.
    pub(crate) fn unsettled(&self) -> usize {
        let owned = self.listed.iter().map(|id| self.file(*id)).filter(|file| file.language.is_some());
        owned.filter(|file| !file.outcome.is_reusable()).count()
    }

    /// Names every text that the answers follow, also of manifests that are not listed. The numbers of the files, which
    /// are others in another process, make no difference.
    pub(crate) fn texts(&self) -> u64 {
        let files = self.files_left().map(|id| self.file(id));
        files.fold(0, |sum, file| sum.wrapping_add(hash_of((&file.path, file.code(), file.text))))
    }

    /// Whether most of its numbers belong to deleted files.
    pub(crate) fn is_worn(&self) -> bool {
        self.files.len() > 2 * self.files_left().count().max(MIN_WORN)
    }

    /// A project at the same place without files.
    pub(crate) fn emptied(&self) -> Self {
        Self::empty(self.rules().clone())
    }

    fn build(&self, rules: &PathRules, change: &Change) -> (SourceFile, Contribution) {
        let mut file = SourceFile {
            path: change.path.clone(),
            language: change.language,
            signature: change.signature.clone(),
            outcome: Outcome::Gone,
            facts: None,
            is_utf8: change.is_utf8,
            text: 0,
        };
        let text = match &change.kind {
            ChangeKind::Text(text) => Some(text.as_str()),
            ChangeKind::Kept(Kept { outcome, is_utf8, text, bytes, at }) => {
                let stored = &mut &(**bytes).as_ref()[*at..];
                let mut facts = FileFacts::take(stored).expect("the sum says that this engine wrote them");
                let rows = Row::of_file(rules, change.file, &change.path, change.language, Some(&facts));
                // Others find in the rows what they need of the file, and nobody asks most files for more.
                facts.leave_details(bytes.clone(), *at);
                let (outcome, is_utf8, text, facts) = (*outcome, *is_utf8, *text, Some(Arc::new(facts)));
                return (SourceFile { outcome, is_utf8, text, facts, ..file }, rows);
            }
            ChangeKind::NoText => None,
            ChangeKind::Gone => return (file, Contribution::default()),
            ChangeKind::Foreign => {
                file.outcome = Outcome::Foreign;
                return (file, Row::of_file(rules, change.file, &change.path, None, None));
            }
            ChangeKind::Closed => {
                file.outcome = Outcome::Closed;
                return (file, Row::of_closed(rules, &change.path));
            }
        };
        file.text = text.map_or(0, hash_of);
        let old = self.files.get(change.file.index());
        let Some(language) = change.language else {
            file.outcome = Outcome::Manifest;
            // Every update brings all of them, and most say what they said before.
            if old.is_some_and(|old| old.outcome == Outcome::Manifest && old.text == file.text) {
                return (file, self.tables.rows_of(change.file));
            }
            count(Work::FactsBuilt, 1);
            return (file, Row::of_manifest(rules, &change.path, text));
        };
        let rows_of = |facts: Option<&FileFacts>| Row::of_file(rules, change.file, &change.path, Some(language), facts);
        let Some(text) = text else {
            file.outcome = Outcome::NoText;
            return (file, rows_of(None));
        };
        let is_same =
            |old: &&SourceFile| old.outcome.is_reusable() && old.text == file.text && old.language == file.language;
        if let Some(same) = old.filter(is_same) {
            if let Some(facts) = &same.facts {
                // A new time stamp on the same text. The facts, and with them every result, stay the same objects.
                file.outcome = same.outcome;
                file.facts = Some(facts.clone());
                return (file, rows_of(Some(facts)));
            }
        }
        count(Work::FactsBuilt, 1);
        // A bug in one lowering must cost one file, not the project.
        let lowered = catch_unwind(AssertUnwindSafe(|| {
            let (facts, problem) = lower(language, text);
            let rows = rows_of(Some(&facts));
            (facts, problem, rows)
        }));
        let (facts, problem, rows) = lowered.unwrap_or_else(|_| {
            let facts = words_of(language, text);
            let rows = rows_of(Some(&facts));
            (facts, Some(LowerError::Failed), rows)
        });
        file.outcome = problem.map_or(Outcome::Read, Outcome::Failed);
        file.facts = Some(Arc::new(facts));
        (file, rows)
    }

    /// The files among these whose modules say something else than in `base`: another text, or imports that lead
    /// elsewhere. Another spelling of a path is news for whoever names it, so then all of them do.
    pub(crate) fn news_since(&self, base: &Self, files: impl Iterator<Item = FileId>) -> Vec<FileId> {
        let is_respelled = self.files.iter().zip(&base.files).any(|(file, old)| file.path != old.path);
        let is_same = |id: &FileId| {
            let has_code = |old: &SourceFile| old.code() == self.file(*id).code();
            // Where the imports lead is only taken over together with the text.
            base.files.get(id.index()).is_some_and(has_code) && is_kept(&base.imports, &self.imports, id.index())
        };
        files.filter(|id| is_respelled || !is_same(id)).collect()
    }

    /// Whether a text is the one that the facts of the file were read from.
    pub(crate) fn holds(&self, id: FileId, text: &str) -> bool {
        self.file(id).facts.is_some() && self.file(id).text == hash_of(text)
    }

    pub(crate) fn file(&self, id: FileId) -> &SourceFile {
        &self.files[id.index()]
    }

    /// The listed files in project order.
    pub(crate) fn listed(&self) -> &[FileId] {
        &self.listed
    }

    pub(crate) fn facts(&self, id: FileId) -> Option<&FileFacts> {
        self.files.get(id.index())?.facts.as_deref()
    }

    /// The results of one file, worked out on the first request.
    pub(crate) fn results(&self, id: FileId) -> Option<&Arc<FileResults>> {
        let facts = self.facts(id)?;
        let resolve = || Arc::new(resolve_file(id, facts, Reader::new(&self.tables, self)));
        Some(self.results[id.index()].get_or_init(resolve))
    }

    /// The first of some uses in a file that would mean something else behind its dot if it had another name.
    pub(crate) fn taken_behind_dot(&self, id: FileId, uses: impl Iterator<Item = UseId>, name: Name) -> Option<UseId> {
        taken_behind_dot(id, self.facts(id)?, Reader::new(&self.tables, self), uses, name)
    }

    /// Whether the type with a path has a member of this name, its own or one that it gets from another type.
    pub(crate) fn has_member(&self, id: FileId, ty: TypePath, name: Name) -> bool {
        self.facts(id).is_some_and(|facts| has_member(id, facts, Reader::new(&self.tables, self), ty, name))
    }

    /// What all files say together, for a question that starts at an answer.
    pub(crate) fn reader(&self) -> Reader<'_> {
        Reader::new(&self.tables, self)
    }

    /// Where the imports of one file lead.
    pub(crate) fn imports(&self, id: FileId) -> Option<&Arc<ImportResults>> {
        let facts = self.facts(id)?;
        let resolve = || Arc::new(resolve_imports(id, facts, Reader::new(&self.tables, self)));
        Some(self.imports[id.index()].get_or_init(resolve))
    }

    /// The paths that decide where imports lead and that nobody lists: where one looks for a file in vain, best first for
    /// each import, and where one leads to a file of [`Self::beside`].
    pub(crate) fn sought(&self) -> Vec<String> {
        let imports =
            || self.listed.iter().filter_map(|file| Some((self.facts(*file)?.language.family(), self.imports(*file)?)));
        let (mut known, mut asked) = (HashedSet::default(), HashedSet::default());
        let in_vain = imports().flat_map(|(family, imports)| imports.sought.iter().map(move |place| (family, place)));
        // Many files import the same module.
        let in_vain = in_vain.filter(|place| asked.insert(*place));
        let in_vain = in_vain.flat_map(|(family, (path, end, count))| (family.rules().files_behind)(path, end, *count));
        let reached = imports().flat_map(|(_, imports)| imports.reached.iter());
        let reached = reached.filter(|file| self.beside.contains(file)).map(|file| self.file(*file).path.to_string());
        in_vain.chain(reached).filter(|path| known.insert(self.rules().key(path))).collect()
    }

    /// The files that nobody lists.
    pub(crate) fn unlisted(&self) -> &HashedSet<FileId> {
        &self.beside
    }

    /// This state with exactly these files beside the listed ones, so that imports can lead there, and with something that
    /// nobody can read at the `closed` paths. Nothing if it has them already.
    ///
    /// Whoever adds some or takes some away has to look at [`Self::sought`] again, because an import that loses its file
    /// looks further. A file that no import leads to any more is none of these. So what is left in the end does not depend
    /// on where it started.
    pub(crate) fn beside(
        &self,
        files: Vec<String>,
        closed: Vec<String>,
        threads: usize,
    ) -> Option<(Self, UpdateStats)> {
        let mut numbers = self.numbers.clone();
        let mut beside = HashedSet::default();
        let mut changes = Vec::new();
        let mut change = |file, path, kind| {
            changes.push(Change { file, path, language: None, signature: None, kind, is_utf8: true });
        };
        let files = files.into_iter().map(|path| (path, Outcome::Foreign));
        for (path, outcome) in files.chain(closed.into_iter().map(|path| (path, Outcome::Closed))) {
            let (key, next) = (self.rules().key(&path), FileId(numbers.len() as u32));
            let known = numbers.get(&key).copied();
            let file = known.unwrap_or_else(|| *Arc::make_mut(&mut numbers).entry(key).or_insert(next));
            let is_known = |known: &SourceFile| known.outcome == outcome && *known.path == *path;
            if !self.beside.contains(&file) || !is_known(self.file(file)) {
                let kind = if outcome == Outcome::Closed { ChangeKind::Closed } else { ChangeKind::Foreign };
                change(file, path.into(), kind);
            }
            beside.insert(file);
        }
        for &file in self.beside.iter().filter(|file| !beside.contains(file)) {
            change(file, self.file(file).path.clone(), ChangeKind::Gone);
        }
        if changes.is_empty() {
            return None;
        }
        changes.sort_by_key(|change| change.file);
        Some(self.next(numbers, changes, self.listed.clone(), beside, threads))
    }

    /// Works out the results of many files side by side. Resolving is the expensive part of an answer, and it is only
    /// shared out when several files were never asked about.
    pub(crate) fn resolve(&self, files: &[FileId], threads: usize) {
        let is_open = |id: &&FileId| self.results.get(id.index()).is_some_and(|results| results.get().is_none());
        let open: Vec<_> = files.iter().filter(is_open).copied().collect();
        if open.len() > 1 {
            parallel::map(&open, parallel::threads_for(open.len(), threads), |file| {
                self.results(*file);
            });
        }
    }

    /// The Go package or ECMAScript module a file belongs to.
    pub(crate) fn unit(&self, id: FileId) -> Option<UnitId> {
        self.tables.unit(id)
    }
}

impl Modules for Generation {
    fn passes(&self, module: FileId) -> &Passes {
        const NOTHING: &Passes = &Passes::NOTHING;
        self.imports(module).map_or(NOTHING, |leads| &leads.passes)
    }

    fn passed(&self) -> &Passed {
        &self.passed
    }

    fn facts(&self, file: FileId) -> Option<&FileFacts> {
        self.facts(file)
    }
}

/// Whether a result comes from something that changed. Its reads are sorted, and an edit changes few keys.
fn touched(reads: &[KeyHash], changed: &ChangedKeys) -> bool {
    let halvings = reads.len().checked_ilog2().unwrap_or(0) as usize + 1;
    if changed.len() * halvings < reads.len() {
        let mut changed = changed.iter().inspect(|_| count(Work::ReadsCompared, halvings));
        return changed.any(|key| reads.binary_search(key).is_ok());
    }
    let mut reads = reads.iter().inspect(|_| count(Work::ReadsCompared, 1));
    reads.any(|key| changed.contains(key))
}

/// Whether a value was taken over. One that is merely there can have been worked out anew since.
fn is_kept<T>(old: &Lazy<T>, new: &Lazy<T>, index: usize) -> bool {
    let [was, is] = [old, new].map(|values| values.get(index).and_then(OnceLock::get));
    was.zip(is).is_some_and(|(was, is)| Arc::ptr_eq(was, is))
}

/// The values of the last generation that still hold.
fn carry_over<T>(old: &Lazy<T>, len: usize, mut holds: impl FnMut(usize, &T) -> bool) -> Lazy<T> {
    let keep = |index: usize| old.get(index).and_then(OnceLock::get).filter(|value| holds(index, value)).cloned();
    (0..len).map(keep).map(|value| value.map_or_else(OnceLock::new, OnceLock::from)).collect()
}
