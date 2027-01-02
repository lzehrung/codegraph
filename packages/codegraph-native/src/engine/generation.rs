//! One immutable state of the project, and how the next one is made from it.

use std::cell::LazyCell;
use std::cmp::Reverse;
use std::ops::Deref;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Instant;

use super::facts::{
    in_other_build, lower, words_of, AtRest, Bytes, DeclId, FileFacts, Language, LowerError, Script, Stored, TypePath,
    UseId,
};
use super::mentions::{said, About, Importers, Mentions, Outdated, Source};
use super::name::{hash_of, HashedMap, HashedSet, Name};
use super::parallel;
use super::resolve::{
    has_member, likely, resolve_field_callability, resolve_file, resolve_imports, FieldCallability, FileResults,
    ImportResults, Likely, Resolution,
};
use super::rules::Sharing;
use super::tables::{
    ChangedKeys, Contribution, FileId, FileState, KeyHash, Modules, News, Passed, Passes, PathKey, PathRules, Reader,
    Row, Tables, ThingKey, UnitId,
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
    /// See [`Generation::head`].
    facts: Option<Arc<FileFacts>>,
    /// See [`said`].
    said: Arc<[KeyHash]>,
    /// False for a file whose text holds U+FFFD in place of bytes that are no UTF-8.
    pub is_utf8: bool,
    text: u64,
}

impl SourceFile {
    /// The same leads must be checked when carrying a mentions index over as when making it.
    fn needs_leads(facts: &FileFacts) -> bool {
        let rules = facts.rules();
        rules.renames_imports || rules.takes_text || facts.imports.len() != 0
    }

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

    /// Takes over what the text says. At hand stays only what others ask of every file.
    fn take_facts(&mut self, facts: &FileFacts, at_rest: AtRest) {
        (self.said, self.facts) = (said(facts), Some(Arc::new(facts.closed(at_rest))));
    }

    /// What a store keeps of the file, in the order of [`Kept::from_bytes`] and behind its sum. Nothing for one that
    /// has to be read again.
    pub(crate) fn to_bytes(&self) -> Option<Vec<u8>> {
        // Written out, so that somebody has to say of a new field whether it is a part of what is kept.
        let Self { path: _, language: _, signature: _, outcome, facts, said: _, is_utf8, text } = self;
        let facts = facts.as_ref().filter(|_| outcome.is_reusable())?.at_rest()?.as_slice();
        let mut bytes = Vec::with_capacity(facts.len() + 3 * size_of::<u64>());
        bytes.resize(size_of::<u64>(), 0);
        (outcome.code() as u8).put(&mut bytes);
        is_utf8.put(&mut bytes);
        text.put(&mut bytes);
        bytes.extend_from_slice(facts);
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
    facts: AtRest,
}

impl Kept {
    fn of(file: &SourceFile) -> Option<Self> {
        let facts = file.facts.as_ref()?.at_rest()?.clone();
        Some(Self { outcome: file.outcome, is_utf8: file.is_utf8, text: file.text, facts })
    }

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
        let facts = AtRest { bytes: bytes.clone(), at: all.len() - rest.len() };
        Some(Self { outcome, is_utf8, text, facts })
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
    Text(String, Option<Script>),
    /// Somebody has read it already.
    Lowered(String, Arc<FileFacts>),
    /// From a store, in place of the text.
    Kept(Kept),
    NoText,
    Foreign,
    Closed,
    Gone,
}

/// A name a program reads as data, with one witness for each type or unresolved reader.
#[derive(Default)]
pub(crate) struct Observations {
    pub named: HashedMap<ThingKey, (FileId, UseId)>,
    pub local: HashedMap<FileId, (FileId, UseId)>,
    pub public: Option<(FileId, UseId)>,
}

/// One immutable state of the project, in which all files are closed: most of what they say is only there as bytes.
pub(crate) struct State {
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
    /// See [`Generation::likely`]. An update keeps none, because nobody notes what they come from.
    likely: Lazy<Likely>,
    callable_fields: Vec<CallableFields>,
    passed: Passed,
    importers: OnceLock<Importers>,
    mentions: OnceLock<Mentions>,
    /// Runtime name reads depend on resolved type paths. Recompute after any edit.
    pub observed: OnceLock<Observations>,
    /// What an earlier generation had there.
    outdated: Option<Outdated>,
}

/// A state as questions see it, with the files that are open. An open file takes three times the memory of a closed one, so
/// whoever has asked much goes on with a new view of the same state ([`Self::settled`]). An older view lives as long as a
/// question works on it.
pub(crate) struct Generation {
    state: Arc<State>,
    /// What questions to this view have asked for.
    opened: Arc<Open>,
    /// What was open when it began: files that the update has just read, or popular ones. The others go with this view.
    before: Vec<Arc<Open>>,
    /// How many bytes of closed files can stay open for the next view.
    room: usize,
}

/// See [`Generation::room`]. Whoever asks about every declaration of a project comes back to nearly all files, and opening
/// them each time takes ten times as long as the answers.
pub(crate) const MOST_OPEN: usize = 32 << 20;

/// The room for a look at many files that lead to the same others again and again.
const MOST_SHARED: usize = MOST_OPEN / 2;

/// If more files leave something out, another build only reads the one that somebody asks about.
const MOST_ELSEWHERE: usize = 512;

/// The build in which every symbol is the other way round. Nobody makes it before a question lands in a place that only it
/// reads.
#[derive(Default)]
struct OtherBuild {
    /// What it has read, which only follows from the texts. Nothing for a file whose text nobody could give.
    files: HashedMap<FileId, Option<SourceFile>>,
    /// The project with these files in place of the usual ones.
    made: Option<Arc<Generation>>,
}

/// Files with all that they say at hand.
struct Open {
    files: Lazy<FileFacts>,
    other: Mutex<OtherBuild>,
    /// How many bytes they have when they are closed.
    bytes: AtomicUsize,
    /// How many of those belong to files that somebody has asked about, and not only to what these lead to.
    asked: AtomicUsize,
}

impl Open {
    fn new(files: usize) -> Self {
        let files = (0..files).map(|_| OnceLock::new()).collect();
        Self { files, other: Mutex::default(), bytes: AtomicUsize::new(0), asked: AtomicUsize::new(0) }
    }

    fn get(&self, id: FileId) -> Option<&Arc<FileFacts>> {
        self.files.get(id.index())?.get()
    }

    /// Whether a file fits in without going over the `room`. From then on it counts.
    fn has_room(&self, bytes: usize, room: usize) -> bool {
        let fits = self.bytes.fetch_add(bytes, Ordering::Relaxed) + bytes <= room;
        if !fits {
            self.bytes.fetch_sub(bytes, Ordering::Relaxed);
        }
        fits
    }
}

impl Deref for Generation {
    type Target = State;

    fn deref(&self) -> &State {
        &self.state
    }
}

/// Below this many files, numbers of deleted ones are not worth a fresh start.
const MIN_WORN: usize = 64;

/// One value per file, worked out on the first request.
type Lazy<T> = Vec<OnceLock<Arc<T>>>;
type CallableFields = OnceLock<Mutex<HashedMap<DeclId, Arc<FieldCallability>>>>;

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
    fn new(state: State, mut before: Open, room: usize) -> Self {
        let other = std::mem::take(&mut before.other);
        let opened = Arc::new(Open { other, ..Open::new(state.files.len()) });
        Self { state: Arc::new(state), opened, before: vec![Arc::new(before)], room }
    }

    /// The room for what an update leaves open, and for a look at many files. All of a project with 5 MB of source fits in.
    /// With the whole room, one of 27 MB takes 90 MB more, and no answer comes measurably sooner.
    fn small_room(&self) -> usize {
        self.room / 4
    }

    /// A view of the same state for a look at many files. What it opens goes with it.
    pub(crate) fn aside(&self) -> Self {
        let before = std::iter::once(&self.opened).chain(&self.before).cloned().collect();
        let (state, opened) = (self.state.clone(), Arc::new(Open::new(self.files.len())));
        Self { state, opened, before, room: self.small_room() }
    }

    /// The same after a question about one file. A view that is full of what other files say gets more room, because the next
    /// question leads to most of it again.
    pub(crate) fn settled_after(&self, file: FileId) -> Option<Self> {
        let own = self.head(file).map_or(0, FileFacts::bytes_at_rest);
        let asked = self.opened.asked.fetch_add(own, Ordering::Relaxed) + own;
        let mut next = self.settled()?;
        if 2 * asked < self.opened.bytes.load(Ordering::Relaxed) {
            next.room = next.room.max((2 * next.room).min(MOST_SHARED));
        }
        Some(next)
    }

    /// The view for the next question, if this one has used up its room.
    pub(crate) fn settled(&self) -> Option<Self> {
        let is_full = self.opened.bytes.load(Ordering::Relaxed) > self.room;
        is_full.then(|| {
            *self.other() = OtherBuild::default();
            Self { before: vec![self.opened.clone()], room: self.room, ..self.aside() }
        })
    }

    fn other(&self) -> MutexGuard<'_, OtherBuild> {
        self.opened.other.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn empty(rules: PathRules, room: usize) -> Self {
        let state = State {
            number: 0,
            numbers: Arc::default(),
            files: Vec::new(),
            weight: 0,
            listed: Vec::new(),
            beside: HashedSet::default(),
            tables: Tables::new(rules),
            imports: Vec::new(),
            results: Vec::new(),
            likely: Vec::new(),
            callable_fields: Vec::new(),
            passed: Passed::default(),
            importers: OnceLock::new(),
            mentions: OnceLock::new(),
            observed: OnceLock::new(),
            outdated: None,
        };
        Self::new(state, Open::new(0), room)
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
        let size = |change: &Change| if let ChangeKind::Text(text, _) = &change.kind { text.len() } else { 0 };
        let mut order: Vec<_> = changes.iter().collect();
        if threads > 1 {
            order.sort_by_key(|change| Reverse(size(change)));
        }
        let open = Open::new(numbers.len());
        let built = parallel::map(&order, threads, |change| self.build(rules, change, &open));
        let mut stats = UpdateStats { facts_us: started.elapsed().as_micros() as u32, ..UpdateStats::default() };
        let (mut files, mut weight) = (self.files.clone(), self.weight);
        let mut states = Vec::with_capacity(built.len());
        let mut built: Vec<_> = order.into_iter().zip(built).collect();
        built.sort_unstable_by_key(|(change, _)| change.file);
        for (change, (file, rows)) in built {
            let old = files.get(change.file.index());
            let is_read = matches!(change.kind, ChangeKind::Text(..) | ChangeKind::Lowered(..));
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
        // Whoever has edited one file goes on with the others, first with those that questions have asked for.
        for last in std::iter::once(&self.opened).chain(&self.before) {
            for (index, file) in files.iter().enumerate() {
                let id = FileId(index as u32);
                let is_left = file.has_facts_of(self.files.get(index)) && open.get(id).is_none();
                let Some((head, facts)) = file.facts.as_ref().zip(last.get(id)).filter(|_| is_left) else { continue };
                if open.has_room(head.bytes_at_rest(), self.small_room()) {
                    open.files[index].get_or_init(|| facts.clone());
                }
            }
        }
        let likely = files.iter().map(|_| OnceLock::new()).collect();
        let is_left = |id: &FileId| files[id.index()].has_facts_of(self.files.get(id.index()));
        let read_elsewhere =
            self.other().files.iter().filter(|(id, _)| is_left(id)).map(|(id, file)| (*id, file.clone())).collect();
        let open = Open { other: Mutex::new(OtherBuild { files: read_elsewhere, made: None }), ..open };
        let state = State {
            number: self.number + 1,
            numbers,
            files,
            weight,
            listed,
            beside,
            tables,
            imports,
            results: Vec::new(),
            likely,
            callable_fields: Vec::new(),
            passed: Passed::default(),
            importers: OnceLock::new(),
            mentions: OnceLock::new(),
            observed: OnceLock::new(),
            outdated: None,
        };
        let mut next = Self::new(state, open, self.room);
        let news = LazyCell::new(|| self.news(&next));
        let results = carry_over(&self.results, next.files.len(), |index, old| {
            let is_same = next.files[index].has_facts_of(self.files.get(index));
            // What modules give is asked for again, and the results only fall if the answer is another one.
            let holds = is_same && !touched(&old.reads.keys, &changed) && news.leaves(&old.reads, &next);
            stats.kept_results += u32::from(holds);
            stats.dropped_results += u32::from(!holds);
            holds
        });
        let callable_fields = (0..next.files.len())
            .map(|index| {
                let Some(old) = self.callable_fields.get(index).and_then(OnceLock::get) else { return OnceLock::new() };
                if !next.files[index].has_facts_of(self.files.get(index)) {
                    return OnceLock::new();
                }
                let old = old.lock().unwrap_or_else(PoisonError::into_inner);
                let kept: HashedMap<_, _> = old
                    .iter()
                    .filter_map(|(&id, result)| {
                        let reads = &result.reads;
                        (!touched(&reads.keys, &changed) && news.leaves(reads, &next)).then(|| (id, result.clone()))
                    })
                    .collect();
                if kept.is_empty() {
                    OnceLock::new()
                } else {
                    OnceLock::from(Mutex::new(kept))
                }
            })
            .collect();
        let outdated = self.outdated(&next);
        drop(news);
        let state = Arc::get_mut(&mut next.state).expect("nobody else has the state yet");
        (state.results, state.callable_fields, state.outdated) = (results, callable_fields, outdated);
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
                |facts: &FileFacts| !SourceFile::needs_leads(facts) || is_kept(&self.imports, &next.imports, index);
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
        let SourceFile { language, facts, said, is_utf8, .. } = self.files.get(id.index())?;
        let has_clauses = facts.as_deref().is_some_and(SourceFile::needs_leads);
        let leads = if has_clauses { self.imports(id).cloned() } else { None };
        let (facts, said) = (facts.clone(), said.clone());
        Some(Source { family: (*language)?.family(), facts, said, leads, is_utf8: *is_utf8 })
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
        Self::empty(self.rules().clone(), self.room)
    }

    /// Reads one file. It stays `open` if there is room for it, because whoever has just read a file asks about it next.
    fn build(&self, rules: &PathRules, change: &Change, open: &Open) -> (SourceFile, Contribution) {
        let mut file = SourceFile {
            path: change.path.clone(),
            language: change.language,
            signature: change.signature.clone(),
            outcome: Outcome::Gone,
            facts: None,
            said: Arc::default(),
            is_utf8: change.is_utf8,
            text: 0,
        };
        let (text, script) = match &change.kind {
            ChangeKind::Text(text, script) => (Some(text.as_str()), script.as_ref()),
            ChangeKind::Lowered(text, _) => (Some(text.as_str()), None),
            ChangeKind::Kept(Kept { outcome, is_utf8, text, facts: at_rest }) => {
                (file.outcome, file.is_utf8, file.text) = (*outcome, *is_utf8, *text);
                let facts = FileFacts::from_rest(at_rest);
                let rows = Row::of_file(rules, change.file, &change.path, change.language, Some(&facts));
                file.take_facts(&facts, at_rest.clone());
                return (file, rows);
            }
            ChangeKind::NoText => (None, None),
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
        let is_same = |old: &&SourceFile| {
            old.outcome.is_reusable() && old.text == file.text && old.language == file.language
                && (old.path == file.path || old.path.rsplit_once('.').map(|p| p.1) == file.path.rsplit_once('.').map(|p| p.1))
        };
        if let Some(same) = old.filter(is_same) {
            if let Some(facts) = &same.facts {
                // A new time stamp on the same text. The facts, and with them every result, stay the same objects.
                file.outcome = same.outcome;
                (file.facts, file.said) = (Some(facts.clone()), same.said.clone());
                let is_moved = file.path != same.path;
                let rows = if is_moved { rows_of(self.facts(change.file)) } else { self.tables.rows_of(change.file) };
                return (file, rows);
            }
        }
        count(Work::FactsBuilt, 1);
        // A bug in one lowering must cost one file, not the project.
        let lowered = catch_unwind(AssertUnwindSafe(|| {
            let (facts, problem) = if let ChangeKind::Lowered(_, facts) = &change.kind {
                (facts.clone(), None)
            } else {
                let (facts, problem) = lower(language, &change.path, text, script);
                (Arc::new(facts), problem)
            };
            let rows = rows_of(Some(&facts));
            (facts, problem, rows)
        }));
        let (facts, problem, rows) = lowered.unwrap_or_else(|_| {
            let facts = words_of(language, text, script);
            let rows = rows_of(Some(&facts));
            (Arc::new(facts), Some(LowerError::Failed), rows)
        });
        file.outcome = problem.map_or(Outcome::Read, Outcome::Failed);
        let at_rest = facts.to_rest();
        let stays = open.has_room(at_rest.as_slice().len(), self.small_room());
        file.take_facts(&facts, at_rest);
        if stays {
            open.files[change.file.index()].get_or_init(|| facts);
        }
        (file, rows)
    }

    /// The files among these whose modules say something else than in `base`: another text, or imports that lead
    /// elsewhere, or names where a file has no imports. Another spelling of a path is news for whoever names it, so then all of them do.
    pub(crate) fn news_since(&self, base: &Self, files: impl Iterator<Item = FileId>) -> Vec<FileId> {
        let is_respelled = self.files.iter().zip(&base.files).any(|(file, old)| file.path != old.path);
        let is_same = |id: &FileId| {
            let has_code = |old: &SourceFile| old.code() == self.file(*id).code();
            let leads_alike = || {
                let has_imports = self.head(*id).is_none_or(|facts| facts.rules().sharing != Sharing::Program);
                has_imports || is_kept(&base.results, &self.results, id.index())
            };
            // Where the imports lead is only taken over together with the text.
            let is_same_text = base.files.get(id.index()).is_some_and(has_code);
            is_same_text && is_kept(&base.imports, &self.imports, id.index()) && leads_alike()
        };
        files.filter(|id| is_respelled || !is_same(id)).collect()
    }

    /// Whether a text is the one that the facts of the file were read from.
    pub(crate) fn holds(&self, id: FileId, text: &str) -> bool {
        self.file(id).facts.is_some() && self.file(id).text == hash_of(text)
    }

    /// The project in which another build reads a file that the usual one leaves something out of, or the files whose texts
    /// it needs for that. All files that leave something out belong to it, because its names can stand in each of them.
    pub(crate) fn elsewhere(&self, file: FileId, threads: usize) -> Result<Arc<Self>, Vec<FileId>> {
        let family = self.file(file).language.map(Language::family);
        let mut wanted = self.mentions_with(threads).of(family.map(About::LeavesOut));
        if wanted.len() > MOST_ELSEWHERE {
            wanted = vec![file];
        }
        let mut other = self.other();
        let needed: Vec<_> = wanted.iter().filter(|id| !other.files.contains_key(id)).copied().collect();
        if !needed.is_empty() {
            return Err(needed);
        }
        if other.files.len() > wanted.len() {
            *other =
                OtherBuild { files: wanted.iter().filter_map(|id| other.files.remove_entry(id)).collect(), made: None };
        }
        let made = other.made.take().map_or_else(
            || Arc::new(self.made_of(&other.files, threads)),
            |made| made.settled().map_or(made, Arc::new),
        );
        Ok(other.made.insert(made).clone())
    }

    /// This state with other facts for some files. They count as open ones here.
    fn made_of(&self, files: &HashedMap<FileId, Option<SourceFile>>, threads: usize) -> Self {
        let change = |(id, file): (&FileId, &Option<SourceFile>)| {
            let (kept, SourceFile { path, language, signature, is_utf8, .. }) =
                (Kept::of(file.as_ref()?)?, file.clone()?);
            self.opened.bytes.fetch_add(kept.facts.as_slice().len(), Ordering::Relaxed);
            Some(Change { file: *id, path, language, signature, kind: ChangeKind::Kept(kept), is_utf8 })
        };
        let mut changes: Vec<_> = files.iter().filter_map(change).collect();
        changes.sort_by_key(|change| change.file);
        self.aside().next(self.numbers.clone(), changes, self.listed.clone(), self.beside.clone(), threads).0
    }

    /// Takes the texts that [`Self::elsewhere`] has asked for. A file whose text nobody can give stays as it is.
    pub(crate) fn read_elsewhere(&self, texts: Vec<(FileId, Option<String>)>, threads: usize) {
        let aside = self.aside();
        let read = parallel::map(&texts, parallel::threads_for(texts.len(), threads), |(file, text)| {
            let SourceFile { path, language, signature, is_utf8, .. } = self.file(*file).clone();
            let kind = ChangeKind::Text(in_other_build(language?, text.as_ref()?)?, None);
            let change = Change { file: *file, path, language, signature, kind, is_utf8 };
            Some(aside.build(self.rules(), &change, &aside.opened).0)
        });
        let mut other = self.other();
        other.files.extend(texts.iter().map(|(file, _)| *file).zip(read));
        other.made = None;
    }

    pub(crate) fn file(&self, id: FileId) -> &SourceFile {
        &self.files[id.index()]
    }

    /// The listed files in project order.
    pub(crate) fn listed(&self) -> &[FileId] {
        &self.listed
    }

    /// What a file says. The first question that needs it opens the file.
    pub(crate) fn facts(&self, id: FileId) -> Option<&FileFacts> {
        let head = self.head(id)?;
        let open = || {
            self.opened.bytes.fetch_add(head.bytes_at_rest(), Ordering::Relaxed);
            self.at_hand(id).cloned().unwrap_or_else(|| Arc::new(head.opened()))
        };
        Some(self.opened.files[id.index()].get_or_init(open))
    }

    /// The facts of a file that is open here.
    fn at_hand(&self, id: FileId) -> Option<&Arc<FileFacts>> {
        self.opened.get(id).or_else(|| self.before.iter().find_map(|open| open.get(id)))
    }

    /// The same without the details, for which no file has to be open.
    pub(crate) fn head(&self, id: FileId) -> Option<&FileFacts> {
        self.files.get(id.index())?.facts.as_deref()
    }

    /// The files that are open here.
    #[cfg(test)]
    pub(crate) fn opened(&self) -> impl Iterator<Item = FileId> + '_ {
        (0..self.files.len()).map(|index| FileId(index as u32)).filter(|id| self.at_hand(*id).is_some())
    }

    /// The results of one file, worked out on the first request.
    pub(crate) fn results(&self, id: FileId) -> Option<&Arc<FileResults>> {
        let facts = self.facts(id)?;
        let resolve = || Arc::new(resolve_file(id, facts, Reader::new(&self.tables, self)));
        Some(self.results[id.index()].get_or_init(resolve))
    }

    /// The declaration that an open use most likely means. The first question works it out for all of the file, because
    /// going through the file for each of them takes longer than the rest.
    pub(crate) fn likely(&self, id: FileId, of: UseId) -> Option<Resolution> {
        let (facts, results) = (self.facts(id)?, self.results(id)?);
        let all = self.likely[id.index()].get_or_init(|| Arc::new(likely(id, facts, self.reader(), results)));
        all.get(&of).copied()
    }

    /// The graph alone asks whether a field is callable. Its reads do not invalidate the names of the file.
    pub(crate) fn field_is_callable(&self, file: FileId, decl: DeclId) -> bool {
        let Some(facts) = self.facts(file) else { return false };
        let mut fields = self.callable_fields[file.index()]
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        fields
            .entry(decl)
            .or_insert_with(|| Arc::new(resolve_field_callability(file, facts, Reader::new(&self.tables, self), decl)))
            .callable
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
        let facts = self.head(id)?;
        let resolve = || Arc::new(resolve_imports(id, facts, Reader::new(&self.tables, self)));
        Some(self.imports[id.index()].get_or_init(resolve))
    }

    /// The paths that decide where imports lead and that nobody lists: where one looks for a file in vain, best first for
    /// each import, and where one leads to a file of [`Self::beside`].
    pub(crate) fn sought(&self) -> Vec<String> {
        let imports =
            || self.listed.iter().filter_map(|file| Some((self.head(*file)?.language.family(), self.imports(*file)?)));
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

    /// This state with exactly these files beside the listed ones, so that imports can lead there, with something that
    /// nobody can read at the `closed` paths, and with these manifests besides its own. Nothing if it has them already.
    ///
    /// Whoever adds some or takes some away has to look at [`Self::sought`] again, because an import that loses its file
    /// looks further. A file that no import leads to any more is none of these. So what is left in the end does not depend
    /// on where it started.
    pub(crate) fn beside(
        &self,
        files: Vec<String>,
        closed: Vec<String>,
        manifests: Vec<(String, String)>,
        threads: usize,
    ) -> Option<(Self, UpdateStats)> {
        let mut numbers = self.numbers.clone();
        let mut beside = HashedSet::default();
        let mut changes = Vec::new();
        let mut change = |file, path, kind| {
            changes.push(Change { file, path, language: None, signature: None, kind, is_utf8: true });
        };
        let files = files.into_iter().map(|path| (path, ChangeKind::Foreign));
        let closed = closed.into_iter().map(|path| (path, ChangeKind::Closed));
        let manifests = manifests.into_iter().map(|(path, text)| (path, ChangeKind::Text(text, None)));
        for (path, kind) in files.chain(closed).chain(manifests) {
            let (key, next) = (self.rules().key(&path), FileId(numbers.len() as u32));
            let known = numbers.get(&key).copied();
            let file = known.unwrap_or_else(|| *Arc::make_mut(&mut numbers).entry(key).or_insert(next));
            let (outcome, text) = match &kind {
                ChangeKind::Closed => (Outcome::Closed, 0),
                ChangeKind::Text(text, _) => (Outcome::Manifest, hash_of(text.as_str())),
                _ => (Outcome::Foreign, 0),
            };
            let is_known =
                |known: &SourceFile| known.outcome == outcome && known.text == text && *known.path == *path;
            if !self.beside.contains(&file) || !is_known(self.file(file)) {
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
