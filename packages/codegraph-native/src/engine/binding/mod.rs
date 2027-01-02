//! The engine as Node sees it: generations that answer questions, and updates that make one from another.
//!
//! Declarations cross as numbers (file, declaration). TypeScript turns them into the objects of its own module index,
//! so every answer refers to the same objects as the maps do.

mod columns;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use napi::bindgen_prelude::{BufferSlice, Error, ObjectFinalize, Result, Uint32Array, Uint8Array};
use napi::Env;
use napi_derive::napi;

use super::answers::{self, Answer, Declared, Extent, ModuleName, Purpose};
use super::arena::Id;
use super::facts::{Beside, Bytes, Language, Script};
use super::generation::{Generation, UpdateStats, MOST_OPEN};
use super::mentions::About;
use super::name::Name;
use super::parallel;
use super::tables::{FileId, PathRules};
use super::text::Span;
use super::update::{Listing, Reading, Update, UpdateError};
use columns::{DeclarationColumns, GlobColumns, GraphColumns, ModuleColumns, ScopeColumns};

/// A listed file: its absolute path with forward slashes, the language id if this engine owns it, and what
/// TypeScript compares to see whether it changed.
#[napi(object)]
pub struct EngineFile {
    pub path: String,
    pub language: Option<String>,
    pub signature: Option<String>,
}

/// A manifest with its text, or without one if it exists and could not be read.
#[napi(object)]
pub struct EngineManifest {
    pub path: String,
    pub text: Option<String>,
}

/// What of a text is script, for a file that holds something else as well. `text` has blanks in place of that, at the length
/// of the whole. `names` are the names that the rest uses, and `places` where each stands and what it can be:
/// [start, end, roles]. The roles are 1 for what the script binds to the name, 2 for a member of some object, 4 for the
/// `count` of `$count`, 8 for a property of the file's own object or the key of a literal, 16 for a property of another such
/// file that it sets, and 32 for a key if the script writes the name. Without one nobody knows what it is. In front of that,
/// `places` has the [start, end] of the part of the script with a scope of its own, or two zeros. `note` comes back with the
/// module of the file (`ModuleColumns`). For a file that [`EngineUpdate::torn`] names, the names are what another reader has
/// found, with the roles that the rules of the language have for it.
#[napi(object)]
pub struct EngineScript {
    pub language: String,
    pub text: String,
    pub names: Vec<String>,
    pub places: Uint32Array,
    pub note: Option<String>,
}

impl EngineScript {
    fn read(self) -> Option<Script> {
        let Self { language, text, names, places, note } = self;
        let (part, places) = places.split_at_checked(2)?;
        let beside = names.into_iter().zip(places.chunks_exact(3)).map(|(name, place)| Beside {
            name,
            span: Span { start: place[0], end: place[1] },
            is_bare: place[2] & 1 != 0,
            is_member: place[2] & 2 != 0,
            is_stored: place[2] & 4 != 0,
            is_key: place[2] & 8 != 0,
            is_set: place[2] & 16 != 0,
            is_own_key: place[2] & 32 != 0,
            role: place[2],
            left_out_of: None,
        });
        let beside = beside.collect();
        let part = (part[1] > 0).then(|| Span { start: part[0], end: part[1] });
        Some(Script { language: Language::from_id(&language)?, text, part, beside, note: note.map(Into::into) })
    }
}

/// What an update did, and how many of the owned files failed for a reason that may be gone the next time.
#[napi(object)]
pub struct EngineWork {
    pub lowered: u32,
    pub changed_keys: u32,
    pub kept_results: u32,
    pub dropped_results: u32,
    pub facts_us: u32,
    pub tables_us: u32,
    pub unsettled: u32,
}

/// `kind` is 0 for a declaration, 1 for a whole module, 2 for something outside the project, 3 for nothing, 4 for an open
/// question whose number is in `reason`, 5 for a file that could not be read, with its outcome in `reason`, and 6 for all
/// that the file without code in `file` holds. If the asked file takes the name from a module, `from` is the file of
/// that plus one, and `exported` the name there. If the asked name is that of a declaration of the file and leads nowhere
/// else, `declares` is the number of the declaration plus one. A module opens at the start of `file`, or if it is a package
/// of several files at the import there whose number plus one is `decl`.
/// `how` is a number of `How`, plus [`LIKELY`] for a declaration that nobody can prove. Kind 8 is a place that only another
/// build reads. If [`EngineGeneration::read_elsewhere`] needs the texts of `files` first, there are some. Otherwise
/// `declared` is the declaration that the name means there. Kind 9 is an implicit local with no declaration.
#[derive(Default)]
#[napi(object)]
pub struct EngineDefinition {
    pub kind: u32,
    pub file: u32,
    pub decl: u32,
    pub how: u32,
    pub reason: u32,
    pub from: u32,
    pub exported: Option<String>,
    pub declares: u32,
    pub files: Option<Uint32Array>,
    pub declared: Option<DeclarationColumns>,
}

/// Sites as [file, range, how, place, import, member], doubts as [kind, file, range], and twins as [file, declaration].
/// A range is that of the graph columns, [line, column, index] of both ends. An import is its number in the file, and a
/// member the number of its name in `names` if it stands behind the module that the import binds; both are stored plus
/// one. Obstacles have the form of doubts and only stand against a rename. Shorthands are [file, index, whether the
/// property gets the new name], for each name to change that stands for a property and a variable at once.
#[napi(object)]
pub struct EngineReferences {
    pub names: Vec<String>,
    pub sites: Uint32Array,
    pub doubts: Uint32Array,
    /// Whether nothing else can be a use.
    pub complete: bool,
    pub obstacles: Uint32Array,
    pub twins: Uint32Array,
    pub shorthands: Uint32Array,
    /// Whether the new name of a member is also the one of a variable, such as the parameter that declares a field.
    pub is_variable: bool,
}

/// How many ways there are to reach a declaration.
const LIKELY: u32 = answers::How::Tentative as u32 + 1;

/// A bug in the engine must surface as an error of this one call, never as a crash of the process.
fn guarded<T>(work: impl FnOnce() -> T) -> Result<T> {
    catch_unwind(AssertUnwindSafe(work)).map_err(|panic| {
        let text = panic.downcast_ref::<String>().map(String::as_str);
        let text = text.or_else(|| panic.downcast_ref::<&str>().copied()).unwrap_or("unknown cause");
        Error::from_reason(format!("The Rust engine failed: {text}"))
    })
}

/// One update on its way. It changes nothing that anybody else can see, however it ends.
#[napi]
pub struct EngineUpdate {
    update: Update,
}

#[napi]
impl EngineUpdate {
    /// The positions of the listed files whose text `finish` needs.
    #[napi]
    pub fn stale(&self) -> Uint32Array {
        self.update.stale().iter().map(|index| *index as u32).collect::<Vec<_>>().into()
    }

    /// Takes what a store has for the stale files, in their order. Those whose facts came through are not stale any more.
    #[napi]
    pub fn restore(&mut self, found: Vec<Option<Uint8Array>>, threads: u32) -> Result<()> {
        if found.len() != self.update.stale().len() {
            return Err(refused(UpdateError::WrongTexts));
        }
        let found: Vec<_> = found.into_iter().map(|bytes| bytes.map(|bytes| Arc::new(bytes) as Bytes)).collect();
        guarded(|| self.update.restore(&found, threads as usize))
    }

    /// The stale files, by their place in the list, whose rules take what another reader finds in a text with a mistake.
    #[napi]
    pub fn takes_found(&self) -> Uint32Array {
        self.update.takes_found().map(|at| at as u32).collect::<Vec<_>>().into()
    }

    /// Those of them whose text has a mistake. `texts` only needs the texts of such files.
    #[napi]
    pub fn torn(&self, texts: Vec<Option<String>>, threads: u32) -> Result<Uint32Array> {
        let torn = guarded(|| self.update.torn(&texts, threads as usize))?;
        Ok(torn.into_iter().map(|at| at as u32).collect::<Vec<_>>().into())
    }

    /// Makes the next generation. `texts` belong to the stale files in their order; nothing stands for one that could
    /// not be read. `scripts` say of a text what of it is script, unless all is. `signed` says of each text whether it is
    /// the content that the signature of the file names, and `utf8` whether the bytes of the file are UTF-8.
    #[napi]
    #[allow(clippy::too_many_arguments, reason = "each list crosses the border by itself")]
    pub fn finish(
        &self,
        env: Env,
        texts: Vec<Option<String>>,
        scripts: Vec<Option<EngineScript>>,
        signed: Vec<bool>,
        utf8: Vec<bool>,
        manifests: Vec<EngineManifest>,
        threads: u32,
    ) -> Result<EngineGeneration> {
        // Pairing cuts the longer lists to the shortest one, so each is checked before.
        if [texts.len(), scripts.len(), signed.len(), utf8.len()] != [self.update.stale().len(); 4] {
            return Err(refused(UpdateError::WrongTexts));
        }
        let manifests = manifests.into_iter().map(|each| (Arc::from(each.path), each.text)).collect();
        let readings = texts.into_iter().zip(scripts).zip(signed.into_iter().zip(utf8));
        let readings = readings.map(|((text, script), (is_signed, is_utf8))| {
            let script = script.and_then(EngineScript::read);
            Reading { text, script, is_signed, is_utf8 }
        });
        let readings = readings.collect();
        let finished = guarded(|| self.update.finish(readings, manifests, threads as usize))?;
        let (generation, work) = finished.map_err(refused)?;
        EngineGeneration::new(env, generation, work, threads as usize)
    }
}

fn refused(error: UpdateError) -> Error {
    Error::from_reason(match error {
        UpdateError::WrongTexts => "The Rust engine needs one text for each file it asked for.",
        UpdateError::Repeated => "The Rust engine was given a file twice.",
    })
}

/// One immutable state of a project. It answers the same for as long as somebody holds it.
#[napi(custom_finalize)]
pub struct EngineGeneration {
    generation: Arc<Generation>,
    work: UpdateStats,
    /// How many threads its answers may use, 0 for as many as the machine has.
    threads: usize,
    /// How many bytes the garbage collector believes that it holds.
    told: i64,
}

/// More makes no difference, except that the collector stops the program for states that all are in use.
const MOST_TOLD: usize = 128 << 20;

impl EngineGeneration {
    /// The collector of JavaScript sees nothing of what the engine holds. Until its own heap has grown to four times of
    /// what it last found in use, it leaves states behind that nobody needs, with all that an update makes for them.
    fn new(env: Env, generation: Generation, work: UpdateStats, threads: usize) -> Result<Self> {
        let told = generation.weight().min(MOST_TOLD) as i64;
        env.adjust_external_memory(told)?;
        Ok(Self { generation: Arc::new(generation), work, threads, told })
    }

    /// Answers a question, and closes the files that it and those before it have opened if they are many.
    fn answer<T>(&mut self, question: impl FnOnce(&Generation) -> T) -> Result<T> {
        let answer = guarded(|| question(&self.generation));
        if let Some(settled) = self.generation.settled() {
            self.generation = Arc::new(settled);
        }
        answer
    }
}

impl ObjectFinalize for EngineGeneration {
    fn finalize(self, env: Env) -> Result<()> {
        env.adjust_external_memory(-self.told).map(drop)
    }
}

/// Set when the process ends. The system takes its memory back at once, and faster than piece by piece.
static LEAVES_MEMORY: AtomicBool = AtomicBool::new(false);

impl Drop for EngineGeneration {
    fn drop(&mut self) {
        if LEAVES_MEMORY.load(Ordering::Relaxed) {
            std::mem::forget(self.generation.clone());
        }
    }
}

#[napi]
impl EngineGeneration {
    /// From here on no generation is taken apart, because the process ends.
    #[napi]
    pub fn leave_memory() {
        LEAVES_MEMORY.store(true, Ordering::Relaxed);
    }

    /// A project without files, from which every other generation comes.
    #[napi(factory)]
    pub fn empty(root: String, fold_case: bool) -> Self {
        let generation = Generation::empty(PathRules { root: root.into(), fold_case }, MOST_OPEN);
        Self { generation: Arc::new(generation), work: UpdateStats::default(), threads: 0, told: 0 }
    }

    /// Starts an update to the complete new listing.
    #[napi]
    pub fn update(&self, files: Vec<EngineFile>) -> Result<EngineUpdate> {
        let listing = files.into_iter().map(|file| Listing {
            path: file.path.into(),
            language: file.language.as_deref().and_then(Language::from_id),
            signature: file.signature.map(Arc::from),
        });
        let listing = listing.collect();
        Ok(EngineUpdate { update: guarded(|| Update::new(&self.generation, listing))? })
    }

    /// What it took to make this generation.
    #[napi]
    pub fn work(&self) -> EngineWork {
        let UpdateStats { lowered, changed_keys, kept_results, dropped_results, facts_us, tables_us } = self.work;
        let unsettled = self.generation.unsettled() as u32;
        EngineWork { lowered, changed_keys, kept_results, dropped_results, facts_us, tables_us, unsettled }
    }

    /// The numbers of the listed files, in listing order.
    #[napi]
    pub fn files(&self) -> Uint32Array {
        self.generation.listed().iter().map(|file| file.0).collect::<Vec<_>>().into()
    }

    /// The path of a file by its number.
    #[napi]
    pub fn path(&self, file: u32) -> String {
        self.generation.file(FileId(file)).path.to_string()
    }

    /// The paths that decide where imports lead and that nobody lists: those of files that an import would take before the
    /// one it leads to, if they were there, and those of the files that `beside` added.
    #[napi]
    pub fn sought(&self) -> Result<Vec<String>> {
        guarded(|| self.generation.sought())
    }

    /// The same state with exactly those files beside the listed ones, some of those that were sought. Imports can lead to
    /// them. At the `closed` paths stands something that nobody can or may read. The `manifests` stay until the next call.
    /// Nothing if it has all of that already. After any other answer it can seek further paths.
    #[napi]
    pub fn beside(
        &self,
        env: Env,
        files: Vec<String>,
        closed: Vec<String>,
        manifests: Vec<EngineManifest>,
    ) -> Result<Option<EngineGeneration>> {
        let manifests = manifests.into_iter().map(|each| (each.path, each.text.unwrap_or_default())).collect();
        let next = guarded(|| self.generation.beside(files, closed, manifests, self.threads))?;
        next.map(|(generation, work)| Self::new(env, generation, self.work.and(work), self.threads)).transpose()
    }

    /// The contents of the module index of these files, without what their declarations say, and without the files that
    /// say what they said in `base`. Those that spell `word` get a mark. Without `has_edges` the dependencies that only the
    /// file graph shows are missing.
    #[napi]
    pub fn modules(
        &self,
        files: Uint32Array,
        word: String,
        has_edges: bool,
        base: Option<&EngineGeneration>,
    ) -> Result<ModuleColumns> {
        let (files, word) = (files.iter().map(|file| FileId(*file)), Name::new(&word));
        guarded(|| {
            let generation = &self.generation.aside();
            let files = match base {
                Some(base) => generation.news_since(&base.generation, files),
                None => files.collect(),
            };
            columns::modules(generation, &files, word, has_edges, self.threads)
        })
    }

    /// The declarations of these files and what they export.
    #[napi]
    pub fn declarations(&mut self, files: Uint32Array) -> Result<DeclarationColumns> {
        let files: Vec<_> = files.iter().map(|file| FileId(*file)).collect();
        let threads = parallel::threads_for(files.len(), self.threads);
        self.answer(|generation| {
            // Nobody asks soon again for all that a walk through many files has seen.
            let own = if files.len() > 1 { Some(generation.aside()) } else { None };
            let generation = own.as_ref().unwrap_or(generation);
            parallel::map(&files, threads, |file| generation.facts(*file).is_some());
            columns::declarations(generation, files.iter().copied(), None)
        })
    }

    /// The scopes of a file with what they bind. Nothing for a file without facts.
    #[napi]
    pub fn scopes(&mut self, file: u32) -> Result<Option<ScopeColumns>> {
        self.answer(|generation| generation.facts(FileId(file)).map(|facts| columns::scopes(facts)))
    }

    /// The files with an occurrence that code outside the file could name. A caller still needs to resolve each site.
    #[napi]
    pub fn spelling_candidates(&self, name: String) -> Result<Uint32Array> {
        guarded(|| {
            let files = self.generation.mentions_with(self.threads).of([About::Name(Name::new(&name))]);
            files.into_iter().map(|file| file.0).collect::<Vec<_>>().into()
        })
    }

    /// Named graph edges for wildcard imports of a scope, including an enum or a nested module.
    #[napi]
    pub fn glob_imports(&self, files: Uint32Array) -> Result<GlobColumns> {
        guarded(|| columns::globs(&self.generation.aside(), &files))
    }

    /// The edges that start in these files. Without `members_only` they include the names that functions import.
    #[napi]
    pub fn graph(&self, files: Uint32Array, members_only: bool) -> Result<GraphColumns> {
        let files: Vec<_> = files.iter().map(|file| FileId(*file)).collect();
        let extent = if members_only { Extent::Members } else { Extent::All };
        guarded(|| columns::graph(&self.generation, &answers::graph(&self.generation, &files, extent, self.threads)))
    }

    /// Names the sources of this engine. What it keeps of a text means nothing to another build.
    #[napi]
    pub fn built_from(&self) -> &'static str {
        env!("ENGINE_SOURCES")
    }

    /// Names every text that the answers follow, also of manifests that are not listed.
    #[napi]
    pub fn texts(&self) -> String {
        format!("{:016x}", self.generation.texts())
    }

    /// What a store needs to know these files again without their texts, or nothing for one that has to be read again.
    #[napi]
    pub fn keep<'env>(&self, env: &'env Env, files: Uint32Array) -> Result<Vec<Option<BufferSlice<'env>>>> {
        let bytes_of = |file: &u32| self.generation.file(FileId(*file)).to_bytes();
        let threads = parallel::threads_for(files.len(), self.threads);
        let kept = guarded(|| parallel::map(&files, threads, bytes_of))?;
        // Copies, because V8 frees memory of the addon on another thread, which can abort a process that is exiting.
        kept.into_iter().map(|bytes| bytes.map(|bytes| BufferSlice::copy_from(env, bytes)).transpose()).collect()
    }

    /// Whether a text is the one that the positions of the file belong to.
    #[napi]
    pub fn holds(&self, file: u32, text: String) -> Result<bool> {
        guarded(|| self.generation.holds(FileId(file), &text))
    }

    /// Takes the texts of the files that an answer of kind 8 names, with nothing for one that nobody could read.
    #[napi]
    pub fn read_elsewhere(&self, files: Uint32Array, texts: Vec<Option<String>>) -> Result<()> {
        let texts = files.iter().map(|file| FileId(*file)).zip(texts).collect();
        guarded(|| self.generation.read_elsewhere(texts, self.threads))
    }

    #[napi]
    pub fn definition(&mut self, file: u32, line: u32, column: u32) -> Result<EngineDefinition> {
        let (file, threads) = (FileId(file), self.threads);
        self.answer(|generation| {
            let answer = answers::definition(generation, file, line, column);
            let declares = answers::declared_at(generation, file, line, column);
            let declares = declares.map_or(0, |decl| decl.index() as u32 + 1);
            let way = if let Answer::Found(_, _, way) | Answer::Module(_, _, way) = answer { way } else { None };
            let (from, exported) = (way.map_or(0, |way| way.from.0 + 1), way.map(|way| way.name.to_string()));
            let none = EngineDefinition { kind: 3, from, exported, declares, ..Default::default() };
            let open = if answers::is_undecided(generation, file, line, column) { LIKELY } else { 0 };
            match answer {
                Answer::Found(to, how, _) => {
                    let how = how as u32 + open;
                    EngineDefinition { kind: 0, file: to.file.0, decl: to.decl.index() as u32, how, ..none }
                }
                Answer::Likely(to, how) => {
                    let how = how as u32 + LIKELY;
                    EngineDefinition { kind: 0, file: to.file.0, decl: to.decl.index() as u32, how, ..none }
                }
                Answer::LikelyModule(to) => {
                    EngineDefinition { kind: 1, file: to.0, how: answers::How::Import as u32 + LIKELY, ..none }
                }
                Answer::Module(to, how, _) => {
                    let decl = to.import.map_or(0, |import| import.index() as u32 + 1);
                    EngineDefinition { kind: 1, file: to.file.0, decl, how: how as u32 + open, ..none }
                }
                Answer::Data(file) => EngineDefinition { kind: 6, file: file.0, ..none },
                Answer::Directory => EngineDefinition { kind: 7, ..none },
                Answer::External => EngineDefinition { kind: 2, ..none },
                Answer::Implicit => EngineDefinition { kind: 9, ..none },
                Answer::Nothing => none,
                Answer::Open(reason) => EngineDefinition { kind: 4, reason: reason as u32, ..none },
                Answer::Unavailable(outcome) => EngineDefinition { kind: 5, reason: outcome.code(), ..none },
                Answer::LeftOut => match generation.elsewhere(file, threads) {
                    Err(files) => {
                        let files = files.into_iter().map(|file| file.0).collect::<Vec<_>>();
                        EngineDefinition { kind: 8, files: Some(files.into()), ..none }
                    }
                    Ok(other) => {
                        let (to, how) = match answers::definition(&other, file, line, column) {
                            Answer::Found(to, how, _) => (to, how as u32),
                            Answer::Likely(to, how) => (to, how as u32 + LIKELY),
                            _ => return EngineDefinition { kind: 8, ..none },
                        };
                        let declared = Some(columns::declarations(&other, std::iter::once(to.file), Some(to.decl)));
                        EngineDefinition {
                            kind: 8,
                            file: to.file.0,
                            decl: to.decl.index() as u32,
                            how,
                            declared,
                            ..none
                        }
                    }
                },
            }
        })
    }

    /// The uses of a declaration, or everything that a new name for it has to reach.
    #[napi]
    pub fn references(&mut self, file: u32, decl: u32, new_name: Option<String>) -> Result<EngineReferences> {
        let target = Declared { file: FileId(file), decl: Id::new(decl as usize) };
        let (new_name, threads) = (new_name.as_deref(), self.threads);
        self.answer(|generation| {
            let found = match new_name {
                Some(name) => answers::rename_references(generation, target, name, threads),
                None => answers::references(generation, target, Purpose::Read, threads),
            };
            columns::references(generation, &found)
        })
    }

    /// The places that write the name of a module, by the `file` and `decl` of its definition.
    #[napi]
    pub fn module_references(&mut self, file: u32, decl: u32) -> Result<EngineReferences> {
        let module = ModuleName { file: FileId(file), import: decl.checked_sub(1).map(|at| Id::new(at as usize)) };
        let threads = self.threads;
        self.answer(|generation| {
            columns::references(generation, &answers::module_references(generation, module, threads))
        })
    }
}
