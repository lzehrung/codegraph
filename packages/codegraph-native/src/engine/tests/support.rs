//! A project in memory, asked by quoting the source.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::engine::answers::{
    dependencies, graph, module_references, references, Declared, DoubtKind, EdgeLabel, Extent, ModuleName, Purpose, References,
};
use crate::engine::facts::{Beside, FileFacts, Language, Script, UseId};
use crate::engine::generation::{Generation, UpdateStats, MOST_OPEN};
use crate::engine::resolve::{ImportTarget, Module, Resolution, Set};
use crate::engine::tables::{FileId, PathRules};
use crate::engine::text::Span;
use crate::engine::update::{Listing, Reading, Update};

/// Runs `work` with the stack that the engine gives its own workers, but without its optimizations.
pub(super) fn on_deep_stack(work: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new().stack_size(64 << 20).spawn(work).unwrap().join().unwrap();
}

#[derive(Clone)]
pub(super) struct Fixture {
    now: Arc<Generation>,
    fold_case: bool,
    room: usize,
    files: BTreeMap<String, String>,
    pub last: UpdateStats,
}

pub(super) fn language_of(path: &str) -> Option<Language> {
    match path.rsplit('.').next()? {
        "go" => Some(Language::Go),
        "ts" | "mts" | "cts" => Some(Language::TypeScript),
        "tsx" => Some(Language::Tsx),
        "js" | "jsx" | "mjs" | "cjs" | "part" => Some(Language::JavaScript),
        "py" | "pyi" => Some(Language::Python),
        "rs" => Some(Language::Rust),
        "cs" => Some(Language::CSharp),
        "java" => Some(Language::Java),
        "kt" | "kts" => Some(Language::Kotlin),
        "c" => Some(Language::C),
        "cc" | "cpp" | "cppm" | "hpp" => Some(Language::Cpp),
        "h" => Some(Language::CHeader),
        "rb" | "rake" | "gemspec" => Some(Language::Ruby),
        "sql" => Some(Language::Sql),
        "swift" => Some(Language::Swift),
        "php" => Some(Language::Php),
        "zig" => Some(Language::Zig),
        "scss" => Some(Language::Scss),
        "css" => Some(Language::Css),
        "less" => Some(Language::LessCss),
        "tf" => Some(Language::Terraform),
        "tfvars" | "hcl" => Some(Language::TerraformValues),
        "json" if path.ends_with(".tfvars.json") => Some(Language::TerraformValues),
        _ => None,
    }
}

/// The script of a `.part` file. Its lines that start with `<` are something else and use each of their words: behind a
/// dot as a member, behind a `-` as a key, elsewhere as a name, in a line that starts with `<<` also as a key, and in front
/// of a `/` as one if the script writes it. In front of a `=` it sets something, behind a `$` it is a store, and behind `<?`
/// nobody knows.
/// What stands between a line `<>` and the next such line has a scope of its own.
fn script_in(path: &str, source: &str) -> Option<Script> {
    if !path.ends_with(".part") {
        return None;
    }
    let (mut text, mut beside, mut at) = (String::new(), Vec::new(), 0);
    for line in source.split_inclusive('\n') {
        if !line.starts_with('<') {
            text.push_str(line);
            at += line.len() as u32;
            continue;
        }
        let mut before = ' ';
        for word in line.split_inclusive(|each: char| !each.is_alphanumeric()) {
            let name = word.trim_end_matches(|each: char| !each.is_alphanumeric());
            let span = Span { start: at, end: at + name.len() as u32 };
            let is_bare = before != '.' && before != '-' && !line.starts_with("<?");
            let is_member = before == '.';
            let is_key = before == '-' || line.starts_with("<<");
            let (is_set, is_stored) = (word.ends_with('='), before == '$');
            let is_own_key = word.ends_with('/');
            if !name.is_empty() {
                let name = name.to_string();
                beside.push(Beside {
                    name,
                    span,
                    is_bare,
                    is_member,
                    is_key,
                    is_own_key,
                    is_set,
                    is_stored,
                    role: 0,
                    left_out_of: None,
                });
            }
            before = word.chars().last().unwrap();
            at += word.len() as u32;
        }
        text.push_str(&" ".repeat(line.trim_end().len()));
        text.push_str(&line[line.trim_end().len()..]);
    }
    let part = source.split_once("\n<>\n").map(|(before, own)| {
        let (start, length) = (before.len() + "\n<>\n".len(), own.find("\n<").map_or(own.len(), |at| at + 1));
        Span { start: start as u32, end: (start + length) as u32 }
    });
    let note = Some(format!("note on {} bytes", source.len()).into());
    Some(Script { language: Language::TypeScript, text, part, beside, note })
}

fn is_manifest(path: &str) -> bool {
    const NAMES: [&str; 10] = [
        "composer.json",
        ".build-directory",
        ".csproj",
        "go.mod",
        "go.work",
        "node_modules",
        "package.json",
        "pyproject.toml",
        "tsconfig.base.json",
        "tsconfig.json",
    ];
    NAMES.iter().any(|name| path.ends_with(&format!("/{name}")))
}

/// What discovery leaves out of a project.
fn is_unlisted(path: &str) -> bool {
    path.starts_with("/p/ignored/") || path.ends_with(".json") && !is_manifest(path) && language_of(path).is_none()
}

/// What stands on the disk in place of a text that cannot be read.
pub(super) const UNREAD: &str = "\0unread";

/// An update that has all its texts.
pub(super) struct Started {
    pub update: Update,
    pub texts: Vec<Reading>,
    manifests: Vec<(Arc<str>, Option<String>)>,
}

impl Started {
    pub(super) fn finish(&self) -> (Arc<Generation>, UpdateStats) {
        let (generation, stats) = self.update.finish(self.texts.clone(), self.manifests.clone(), 1).unwrap();
        (Arc::new(generation), stats)
    }
}

impl Fixture {
    pub(super) fn new(files: &[(&str, &str)]) -> Self {
        Self::on_disk(files, false)
    }

    /// A project on a file system that may take two spellings of a path for one file.
    pub(super) fn on_disk(files: &[(&str, &str)], fold_case: bool) -> Self {
        Self::with_room(files, fold_case, MOST_OPEN)
    }

    /// A project in which so many bytes of closed files can stay open for the next question.
    pub(super) fn with_room(files: &[(&str, &str)], fold_case: bool, room: usize) -> Self {
        let mut fixture = Self {
            now: Arc::new(Generation::empty(PathRules { root: "/p".into(), fold_case }, room)),
            fold_case,
            room,
            files: files.iter().map(|(path, text)| (format!("/p/{path}"), text.to_string())).collect(),
            last: UpdateStats::default(),
        };
        fixture.build();
        fixture
    }

    /// The same files, none of them read yet, in an engine that never saw another state.
    pub(super) fn unread(&self) -> Self {
        let rules = PathRules { root: "/p".into(), fold_case: self.fold_case };
        Self { now: Arc::new(Generation::empty(rules, self.room)), ..self.clone() }
    }

    /// Writes a file, or deletes it, and makes the next generation.
    pub(super) fn edit(&mut self, path: &str, text: Option<&str>) -> Arc<Generation> {
        self.write(path, text);
        self.build()
    }

    pub(super) fn write(&mut self, path: &str, text: Option<&str>) {
        let path = format!("/p/{path}");
        match text {
            Some(text) => self.files.insert(path, text.to_string()),
            None => self.files.remove(&path),
        };
    }

    /// Gives a file another path in one step.
    pub(super) fn rename(&mut self, from: &str, to: &str) -> Arc<Generation> {
        let text = self.files.remove(&format!("/p/{from}")).unwrap();
        self.edit(to, Some(&text))
    }

    /// Makes the next generation from the files as they are.
    pub(super) fn build(&mut self) -> Arc<Generation> {
        self.take_over(&self.start());
        self.now()
    }

    /// Continues from the generation that an update makes.
    pub(super) fn take_over(&mut self, started: &Started) -> (Arc<Generation>, UpdateStats) {
        (self.now, self.last) = started.finish();
        loop {
            let on_disk =
                self.now.sought().into_iter().filter(|path| is_unlisted(path) && self.files.contains_key(path));
            let (closed, files) = on_disk.partition(|path| self.files[path] == UNREAD);
            let Some((next, work)) = self.now.beside(files, closed, Vec::new(), 1) else { break };
            (self.now, self.last) = (Arc::new(next), self.last.and(work));
        }
        (self.now(), self.last)
    }

    /// An update from the newest generation to the files as they are now. Nothing changes until somebody takes it over.
    pub(super) fn start(&self) -> Started {
        let listed = self.files.iter().filter(|(path, _)| !is_unlisted(path));
        let (manifests, sources): (Vec<_>, Vec<_>) = listed.partition(|(path, _)| is_manifest(path));
        let listing = sources.iter().map(|(path, text)| Listing {
            path: path.as_str().into(),
            language: language_of(path),
            signature: language_of(path).map(|_| text.as_str().into()),
        });
        let update = Update::new(&self.now, listing.collect());
        let read = |text: &String| (text != UNREAD).then(|| text.clone());
        // This stands where bytes were no text.
        let is_utf8 = |text: &str| !text.contains('\u{FFFD}');
        let reading = |index: &usize| {
            let (path, text) = sources[*index];
            Reading { text: read(text), script: script_in(path, text), is_signed: true, is_utf8: is_utf8(text) }
        };
        let texts = update.stale().iter().map(reading).collect();
        let manifests = manifests.into_iter().map(|(path, text)| (path.as_str().into(), read(text))).collect();
        Started { update, texts, manifests }
    }

    pub(super) fn now(&self) -> Arc<Generation> {
        self.now.clone()
    }

    /// The same files in an engine that never saw another state.
    pub(super) fn fresh(&self) -> Arc<Generation> {
        let files: Vec<_> = self.files.iter().map(|(path, text)| (&path["/p/".len()..], text.as_str())).collect();
        Self::on_disk(&files, self.fold_case).now()
    }
}

pub(super) fn file_id(generation: &Generation, path: &str) -> FileId {
    let path = format!("/p/{path}");
    let found = generation.listed().iter().find(|id| *generation.file(**id).path == *path);
    *found.unwrap_or_else(|| panic!("{path} is not listed"))
}

pub(super) fn place(generation: &Generation, file: FileId, offset: u32, name: &str) -> String {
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
        Resolution::Several(set) | Resolution::OneOf(set) => {
            let Set { targets, rest, .. } = &generation.results(file).unwrap().sets[set as usize];
            let rest = rest.filter(|_| matches!(resolution, Resolution::Several(_)));
            let each = targets.iter().map(|target| Resolution::from(*target)).chain(rest);
            let shown = each.map(|each| describe(generation, file, each)).collect::<Vec<_>>().join(" + ");
            if matches!(resolution, Resolution::OneOf(_)) {
                format!("one of {shown}")
            } else {
                shown
            }
        }
        Resolution::Module(Module::File(file)) => format!("module {}", &generation.file(file).path["/p/".len()..]),
        Resolution::Module(Module::Package(..)) => "package".into(),
        other => format!("{other:?}"),
    }
}

/// Every identifier of every file with its result, every declaration, module and import with its references, and the
/// graph: the measure for "updated equals fresh".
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
            lines.push(format!("{from} -> {}", describe(generation, file, results.of(id))));
        }
        let imports = generation.imports(file).unwrap();
        let leads = imports.targets.iter().map(|target| Some(*target)).chain(imports.exports.iter().copied());
        let leads = leads.map(|lead| match lead {
            Some(ImportTarget::File(file)) => generation.file(file).path.to_string(),
            other => format!("{other:?}"),
        });
        lines.push(format!("{} loads {:?}", generation.file(file).path, leads.collect::<Vec<_>>()));
        for import in facts.imports.ids().map(Some).chain([None]) {
            let listed = listed_as(generation, &module_references(generation, ModuleName { file, import }, 1));
            lines.push(format!("{} {import:?} {listed:?}", generation.file(file).path));
        }
        for decl in facts.decls.ids() {
            let target = Declared { file, decl };
            let found = references(generation, target, Purpose::Rename, 1);
            let used = |file: FileId, at: Option<UseId>| {
                let start = at.map_or(0, |at| generation.facts(file).unwrap().uses[at].span.start);
                format!("{}@{start}", generation.file(file).path)
            };
            let sites: Vec<_> = found.sites.iter().map(|site| used(site.file, Some(site.at))).collect();
            let doubts = found.doubts.iter().chain(&found.obstacles);
            let doubts: Vec<_> = doubts.map(|doubt| (doubt.kind.code(), used(doubt.file, doubt.at))).collect();
            let twins: Vec<_> = found.twins.iter().map(|twin| at(*twin)).collect();
            lines.push(format!("{} used {sites:?} doubts {doubts:?} twins {twins:?}", at(target)));
        }
    }
    let graph = graph(generation, generation.listed(), Extent::All, 1);
    // A file without code has no declarations.
    let to_data = |to: Declared| generation.facts(to.file).is_none().then(|| generation.file(to.file).path.to_string());
    let edge = |from: Declared, to: Declared, label: EdgeLabel| {
        format!("{} {label:?} {}", at(from), to_data(to).unwrap_or_else(|| at(to)))
    };
    lines.extend(graph.edges.iter().map(|each| edge(each.from, each.to, each.label)));
    lines.extend(
        graph.outer_calls.iter().map(|call| format!("{:?} calls {} at {:?}", call.origin, at(call.to), call.at)),
    );
    // What all states share has no details, because there they would stay.
    let mut heads = generation.listed().iter().filter_map(|id| generation.head(*id));
    assert!(!heads.any(FileFacts::is_opened));
    lines
}

/// The offset of the character after the `|` where `quote` first occurs.
pub(super) fn offset_of(path: &str, source: &str, quote: &str) -> u32 {
    let inside = quote.find('|').unwrap_or(0);
    let quote = quote.replace('|', "");
    let byte = source.find(&quote).unwrap_or_else(|| panic!("{path} does not contain {quote}")) + inside;
    source[..byte].encode_utf16().count() as u32
}

/// The results at the character after the `|` in `quote`, one per role of the token.
pub(super) fn ask(generation: &Generation, path: &str, source: &str, quote: &str) -> Vec<String> {
    let offset = offset_of(path, source, quote);
    let file = file_id(generation, path);
    let facts = generation.facts(file).unwrap();
    let results = generation.results(file).unwrap();
    facts.uses_at(offset).map(|id| describe(generation, file, results.of(id))).collect()
}

/// The places that use the declaration at the character after the `|` in `quote`, then whatever keeps the list from
/// being complete, and for a rename whatever else stands against it.
pub(super) fn uses_of(generation: &Generation, path: &str, source: &str, quote: &str, purpose: Purpose) -> Vec<String> {
    listed_as(generation, &references(generation, declared_in(generation, path, source, quote), purpose, 1))
}

/// The declaration at the character after the `|` in `quote`.
pub(super) fn declared_in(generation: &Generation, path: &str, source: &str, quote: &str) -> Declared {
    let offset = offset_of(path, source, quote);
    let file = file_id(generation, path);
    let facts = generation.facts(file).unwrap();
    let declared = facts.decls.iter().find(|(_, decl)| decl.span.start == offset).map(|(id, _)| id);
    Declared { file, decl: declared.unwrap_or_else(|| panic!("{quote} declares nothing")) }
}

/// The places of a list, then whatever keeps it from being complete and stands against a new name.
pub(super) fn listed_as(generation: &Generation, found: &References) -> Vec<String> {
    let at = |file: FileId, id: UseId| {
        let facts = generation.facts(file).unwrap();
        place(generation, file, facts.uses[id].span.start, facts.text(facts.uses[id].name))
    };
    let doubts = found.doubts.iter().chain(&found.obstacles).map(|doubt| {
        if let DoubtKind::Quoted(span) = doubt.kind {
            return format!("Quoted {}", place(generation, doubt.file, span.start, "it"));
        }
        let place =
            doubt.at.map_or(generation.file(doubt.file).path["/p/".len()..].to_string(), |id| at(doubt.file, id));
        format!("{:?} {place}", doubt.kind)
    });
    found.sites.iter().map(|site| at(site.file, site.at)).chain(doubts).collect()
}

/// Which files and packages a file depends on, each with the name that brings it. A `+` says that a `using` is needed.
pub(super) fn depends(project: &Fixture, path: &str) -> Vec<String> {
    let now = project.now();
    let file = file_id(&now, path);
    let mut found = dependencies(&now, &[file], true, 1);
    let each = found.remove(&file).unwrap().into_iter().map(|each| {
        let target = match each.target {
            ImportTarget::File(file) => now.file(file).path["/p/".len()..].to_string(),
            other => format!("{other:?}"),
        };
        format!("{target} {}{}", if each.is_brought { "+" } else { "" }, each.from)
    });
    each.collect()
}
