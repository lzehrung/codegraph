//! The engine as Node sees it: a project that takes listings and texts, and generations that answer questions.
//!
//! Declarations cross as numbers (file, declaration). TypeScript turns them into the objects of its own module index,
//! so every answer refers to the same objects as the maps do.

mod columns;

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;

use napi::bindgen_prelude::{Error, Result, Uint32Array};
use napi_derive::napi;

use super::answers::{self, Answer, Declared, Purpose};
use super::arena::Id;
use super::facts::Language;
use super::generation::Generation;
use super::project::{Listing, Project};
use super::tables::{FileId, PathRules};
use columns::{GraphColumns, ModuleColumns};

/// A listed file: its absolute path with forward slashes, the language id if this engine owns it, and what
/// TypeScript compares to see whether it changed.
#[napi(object)]
pub struct EngineFile {
    pub path: String,
    pub language: Option<String>,
    pub signature: String,
}

/// A `go.mod` or `go.work` with its text.
#[napi(object)]
pub struct EngineManifest {
    pub path: String,
    pub text: String,
}

/// What an update did.
#[napi(object)]
pub struct EngineUpdate {
    pub lowered: u32,
    pub changed_keys: u32,
    pub kept_results: u32,
    pub dropped_results: u32,
    pub facts_us: u32,
    pub tables_us: u32,
}

/// `kind` is 0 for a declaration, 1 for a module, 2 for something outside the project, 3 for nothing, 4 for an open
/// question whose number is in `reason`.
#[napi(object)]
pub struct EngineDefinition {
    pub kind: u32,
    pub file: u32,
    pub decl: u32,
    pub how: u32,
    pub reason: u32,
}

/// Sites as [file, line, column, index, length, how, place], doubts as [kind, file, line, column, index, length], and
/// twins as [file, declaration].
#[napi(object)]
pub struct EngineReferences {
    pub sites: Uint32Array,
    pub doubts: Uint32Array,
    pub twins: Uint32Array,
}

/// A bug in the engine must surface as an error of this one call, never as a crash of the process.
fn guarded<T>(work: impl FnOnce() -> T) -> Result<T> {
    catch_unwind(AssertUnwindSafe(work)).map_err(|panic| {
        let text = panic.downcast_ref::<String>().map(String::as_str);
        let text = text.or_else(|| panic.downcast_ref::<&str>().copied()).unwrap_or("unknown cause");
        Error::from_reason(format!("The Rust engine failed: {text}"))
    })
}

#[napi]
pub struct EngineProject {
    project: Project,
    staged: Vec<Listing>,
    update: Option<EngineUpdate>,
}

#[napi]
impl EngineProject {
    #[napi(constructor)]
    pub fn new(root: String, fold_case: bool) -> Self {
        let rules = PathRules { root: root.into(), fold_case };
        Self { project: Project::new(rules), staged: Vec::new(), update: None }
    }

    /// Takes the complete new listing and returns the positions of the files whose text `commit` needs.
    #[napi]
    pub fn stage(&mut self, files: Vec<EngineFile>) -> Result<Vec<u32>> {
        let listing = files.into_iter().map(|file| Listing {
            path: file.path.into(),
            language: file.language.as_deref().and_then(Language::from_id),
            signature: file.signature.into(),
        });
        self.staged = listing.collect();
        let stale = guarded(|| self.project.stale(&self.staged))?;
        Ok(stale.iter().enumerate().filter(|(_, stale)| **stale).map(|(index, _)| index as u32).collect())
    }

    /// Publishes the staged listing as the next generation. `texts` belong to the positions `stage` returned; nothing
    /// stands for a file that could not be read.
    #[napi]
    pub fn commit(
        &mut self,
        positions: Vec<u32>,
        texts: Vec<Option<String>>,
        manifests: Vec<EngineManifest>,
        threads: u32,
    ) -> Result<EngineGeneration> {
        let listing = std::mem::take(&mut self.staged);
        let texts: HashMap<usize, Option<String>> = positions.into_iter().map(|at| at as usize).zip(texts).collect();
        let manifests = manifests.into_iter().map(|each| (Arc::from(each.path), each.text)).collect();
        let (generation, stats) = guarded(|| self.project.commit(listing, texts, manifests, threads as usize))?;
        self.update = Some(EngineUpdate {
            lowered: stats.lowered,
            changed_keys: stats.changed_keys,
            kept_results: stats.kept_results,
            dropped_results: stats.dropped_results,
            facts_us: stats.facts_us,
            tables_us: stats.tables_us,
        });
        Ok(EngineGeneration { generation })
    }

    #[napi]
    pub fn last_update(&mut self) -> Option<EngineUpdate> {
        self.update.take()
    }
}

/// One immutable state of a project. It answers the same for as long as somebody holds it.
#[napi]
pub struct EngineGeneration {
    generation: Arc<Generation>,
}

#[napi]
impl EngineGeneration {
    /// The numbers of the listed files, in listing order.
    #[napi]
    pub fn files(&self) -> Uint32Array {
        self.generation.listed().iter().map(|file| file.0).collect::<Vec<_>>().into()
    }

    /// Works out every result now instead of when it is asked for.
    #[napi]
    pub fn resolve_all(&self, threads: u32) -> Result<()> {
        guarded(|| self.generation.resolve_all(threads as usize))
    }

    /// The contents of the module index of these files.
    #[napi]
    pub fn modules(&self, files: Uint32Array) -> Result<ModuleColumns> {
        guarded(|| columns::modules(&self.generation, files.iter().map(|file| FileId(*file))))
    }

    /// The edges that start in these files.
    #[napi]
    pub fn graph(&self, files: Uint32Array, threads: u32) -> Result<GraphColumns> {
        let files: Vec<_> = files.iter().map(|file| FileId(*file)).collect();
        guarded(|| columns::graph(&self.generation, &answers::graph(&self.generation, &files, threads as usize)))
    }

    #[napi]
    pub fn definition(&self, file: u32, line: u32, column: u32) -> Result<EngineDefinition> {
        let answer = guarded(|| answers::definition(&self.generation, FileId(file), line, column))?;
        let none = EngineDefinition { kind: 3, file: 0, decl: 0, how: 0, reason: 0 };
        Ok(match answer {
            Answer::Found(to, how) => {
                EngineDefinition { kind: 0, file: to.file.0, decl: to.decl.index() as u32, how: how as u32, reason: 0 }
            }
            Answer::Module => EngineDefinition { kind: 1, ..none },
            Answer::External => EngineDefinition { kind: 2, ..none },
            Answer::Nothing => none,
            Answer::Open(reason) => EngineDefinition { kind: 4, reason: reason as u32, ..none },
        })
    }

    #[napi]
    pub fn references(&self, file: u32, decl: u32, rename: bool) -> Result<EngineReferences> {
        let target = Declared { file: FileId(file), decl: Id::new(decl as usize) };
        let purpose = if rename { Purpose::Rename } else { Purpose::Read };
        guarded(|| columns::references(&self.generation, &answers::references(&self.generation, target, purpose)))
    }

    /// The listed files whose module index differs from the one in `other`.
    #[napi]
    pub fn changed_modules(&self, other: &EngineGeneration) -> Result<Uint32Array> {
        let changed =
            guarded(|| self.generation.changed_modules(&other.generation).map(|file| file.0).collect::<Vec<_>>())?;
        Ok(changed.into())
    }
}
