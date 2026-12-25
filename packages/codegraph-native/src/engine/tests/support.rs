//! A project in memory, asked by quoting the source.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use crate::engine::answers::{graph, references, Declared, EdgeLabel, Purpose};
use crate::engine::facts::{Language, UseId};
use crate::engine::generation::{Generation, UpdateStats};
use crate::engine::project::{Listing, Project};
use crate::engine::resolve::{ImportTarget, Module, Resolution};
use crate::engine::tables::{FileId, Manifest, PathRules};

pub(super) struct Fixture {
    project: Project,
    files: BTreeMap<String, String>,
    pub last: UpdateStats,
}

fn language_of(path: &str) -> Option<Language> {
    match path.rsplit('.').next()? {
        "go" => Some(Language::Go),
        "ts" | "mts" | "cts" => Some(Language::TypeScript),
        "tsx" => Some(Language::Tsx),
        "js" | "jsx" | "mjs" | "cjs" => Some(Language::JavaScript),
        _ => None,
    }
}

impl Fixture {
    pub(super) fn new(files: &[(&str, &str)]) -> Self {
        let mut fixture = Self {
            project: Project::new(PathRules { root: "/p".into(), fold_case: false }),
            files: files.iter().map(|(path, text)| (format!("/p/{path}"), text.to_string())).collect(),
            last: UpdateStats::default(),
        };
        fixture.build();
        fixture
    }

    /// Writes a file, or deletes it, and makes the next generation.
    pub(super) fn edit(&mut self, path: &str, text: Option<&str>) -> Arc<Generation> {
        let path = format!("/p/{path}");
        match text {
            Some(text) => self.files.insert(path, text.to_string()),
            None => self.files.remove(&path),
        };
        self.build()
    }

    fn build(&mut self) -> Arc<Generation> {
        let (manifests, sources): (Vec<_>, Vec<_>) = self.files.iter().partition(|(path, _)| Manifest::is_one(path));
        let listing = sources.iter().map(|(path, text)| Listing {
            path: path.as_str().into(),
            language: language_of(path),
            signature: text.as_str().into(),
        });
        let texts: HashMap<_, _> =
            sources.iter().enumerate().map(|(index, (_, text))| (index, Some(text.to_string()))).collect();
        let manifests = manifests.into_iter().map(|(path, text)| (path.as_str().into(), text.clone())).collect();
        let (generation, stats) = self.project.commit(listing.collect(), texts, manifests, 1);
        self.last = stats;
        generation
    }

    pub(super) fn now(&self) -> Arc<Generation> {
        self.project.current().clone()
    }

    /// The same files in an engine that never saw another state.
    pub(super) fn fresh(&self) -> Arc<Generation> {
        let files: Vec<_> = self.files.iter().map(|(path, text)| (&path["/p/".len()..], text.as_str())).collect();
        Self::new(&files).now()
    }
}

pub(super) fn file_id(generation: &Generation, path: &str) -> FileId {
    let path = format!("/p/{path}");
    let found = generation.listed().iter().find(|id| *generation.file(**id).path == *path);
    *found.unwrap_or_else(|| panic!("{path} is not listed"))
}

fn place(generation: &Generation, file: FileId, offset: u32, name: &str) -> String {
    let facts = generation.facts(file).unwrap();
    let (line, column) = facts.lines.line_and_column(offset);
    format!("{}:{line}:{column} {name}", &generation.file(file).path["/p/".len()..])
}

/// What a resolution means, in words that do not depend on file numbers.
pub(super) fn describe(generation: &Generation, file: FileId, resolution: Resolution) -> String {
    let facts = generation.facts(file).unwrap();
    match resolution {
        Resolution::Local(decl) => {
            place(generation, file, facts.decls[decl].span.start, facts.text(facts.decls[decl].name))
        }
        Resolution::Target(symbol) => {
            let facts = generation.facts(symbol.file).unwrap();
            let decl = &facts.decls[facts.decl_with_stable(symbol.stable).unwrap()];
            place(generation, symbol.file, decl.span.start, facts.text(decl.name))
        }
        Resolution::Module(Module::File(file)) => format!("module {}", &generation.file(file).path["/p/".len()..]),
        Resolution::Module(Module::Package(_)) => "package".into(),
        other => format!("{other:?}"),
    }
}

/// Every identifier of every file with its result, every declaration with its references, and the graph: the measure
/// for "updated equals fresh".
pub(super) fn everything(generation: &Generation) -> Vec<String> {
    let mut lines = Vec::new();
    let at = |declared: Declared| {
        let facts = generation.facts(declared.file).unwrap();
        let decl = &facts.decls[declared.decl];
        place(generation, declared.file, decl.span.start, facts.text(decl.name))
    };
    for &file in generation.listed() {
        let Some(facts) = generation.facts(file) else { continue };
        let results = generation.results(file).unwrap();
        for (id, each) in facts.uses.iter() {
            let from = place(generation, file, each.span.start, facts.text(each.name));
            lines.push(format!("{from} -> {}", describe(generation, file, results.uses[id.index()])));
        }
        let imports = generation.imports(file).unwrap();
        let leads = imports.targets.iter().map(|target| Some(*target)).chain(imports.exports.iter().copied());
        let leads = leads.map(|lead| match lead {
            Some(ImportTarget::File(file)) => generation.file(file).path.to_string(),
            other => format!("{other:?}"),
        });
        lines.push(format!("{} loads {:?}", generation.file(file).path, leads.collect::<Vec<_>>()));
        for decl in facts.decls.ids() {
            let target = Declared { file, decl };
            let found = references(generation, target, Purpose::Rename);
            let used = |file: FileId, at: Option<UseId>| {
                let start = at.map_or(0, |at| generation.facts(file).unwrap().uses[at].span.start);
                format!("{}@{start}", generation.file(file).path)
            };
            let sites: Vec<_> = found.sites.iter().map(|site| used(site.file, Some(site.at))).collect();
            let doubts: Vec<_> =
                found.doubts.iter().map(|doubt| (doubt.kind.code(), used(doubt.file, doubt.at))).collect();
            let twins: Vec<_> = found.twins.iter().map(|twin| at(*twin)).collect();
            lines.push(format!("{} used {sites:?} doubts {doubts:?} twins {twins:?}", at(target)));
        }
    }
    let graph = graph(generation, generation.listed(), 1);
    let edge = |from: Declared, to: Declared, label: EdgeLabel| format!("{} {label:?} {}", at(from), at(to));
    lines.extend(graph.edges.iter().map(|each| edge(each.from, each.to, each.label)));
    lines.extend(
        graph.outer_calls.iter().map(|call| format!("{:?} calls {} at {:?}", call.origin, at(call.to), call.at)),
    );
    lines
}

/// The result at the `nth` place where `quote` occurs, at the character after the `|` in it.
pub(super) fn ask(generation: &Generation, path: &str, source: &str, quote: &str) -> Vec<String> {
    let inside = quote.find('|').unwrap_or(0);
    let quote = quote.replace('|', "");
    let byte = source.find(&quote).unwrap_or_else(|| panic!("{path} does not contain {quote}")) + inside;
    let offset = source[..byte].encode_utf16().count() as u32;
    let file = file_id(generation, path);
    let facts = generation.facts(file).unwrap();
    let results = generation.results(file).unwrap();
    facts.uses_at(offset).map(|id| describe(generation, file, results.uses[id.index()])).collect()
}
