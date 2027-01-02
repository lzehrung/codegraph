//! Tables as they cross into JavaScript: rows of 32-bit words and one list of strings, so that a project takes a
//! handful of calls instead of one per object. The files in `src/engine` read the same layout.

use std::collections::HashMap;

use napi::bindgen_prelude::Uint32Array;
use napi_derive::napi;

use super::{EngineReferences, Generation, Id};
use crate::engine::answers::{
    dependencies, Declared, Dependency, Doubt, DoubtKind, EdgeLabel, Graph, Origin, References,
};
use crate::engine::facts::{
    Binder, BuildTag, Builder, Decl, DeclId, DeclKind, ExportId, ExportTarget, FileFacts, Flags, Import, ImportId, ImportKind,
    Lexical, Literal, Place, PublicApi, Scope, ScopeKind, SignatureId, Standing, Term, TermId, Typing, Usage, Use, UseId, Way,
    EXPORTS_PATH, WHOLE,
};
use crate::engine::name::{HashedMap, HashedSet, Name};
use crate::engine::resolve::{ImportResults, ImportTarget};
use crate::engine::rules::{ModuleName, OverloadOwner, Sharing};
use crate::engine::tables::FileId;
use crate::engine::text::Span;

/// `files`: [file, outcome, imports, errors, build tag, marks, note, public-name count]. The marks are 1 for a file with
/// export clauses, 2 if it spells the given word, 4 for renameable imports, 8 for an unchecked list, 16 for a literal one,
/// 32 for a program whose files share their names, 64 for module names relative to the path, 128 for textual
/// includes, 256 for a language that supplies the names of wildcard imports and 512 if `has_edges` left dependencies out.
/// The mark 16 identifies a text that passes names on to another reader.
/// `imports`: [kind, from, local, imported, target kind, target file or path string, marks, local range, imported
/// range]. The marks are 1 for types only, 2 for tests only and 4 for `require`. The kind 5 is a package around another import, on which the file does not depend by itself.
/// What other builds take in place of those, and what an export names, stands behind them as imports that bind nothing.
/// `errors`: [start, end].
/// `public_names`: the names of each literal list, as string numbers.
/// A string, a count or a declaration that may be missing is stored plus one. A range is that of [`GraphColumns`],
/// with a line of 0 when the name is missing.
#[napi(object)]
pub struct ModuleColumns {
    pub strings: Vec<String>,
    pub files: Uint32Array,
    pub imports: Uint32Array,
    pub errors: Uint32Array,
    pub public_names: Uint32Array,
}

/// Graph-only names: [importing file, visible name, declaring file, declaration].
#[napi(object)]
pub struct GlobColumns {
    pub strings: Vec<String>,
    pub imports: Uint32Array,
}

pub(super) fn globs(g: &Generation, files: &[u32]) -> GlobColumns {
    let mut strings = Strings::new(g);
    let mut imports = Vec::new();
    for file in files.iter().copied().map(FileId) {
        let Some(facts) = g.facts(file) else { continue };
        let Some(globs) = facts.rules().globs else { continue };
        globs(g, file, facts, &mut |word, target| {
            imports.extend([file.0, strings.add(word), target.file.0, target.decl.index() as u32]);
        });
    }
    GlobColumns { strings: strings.list, imports: imports.into() }
}

/// What the declarations of files say, which is most of all that there is to say about them.
///
/// `files`: [file, declarations, exports, whether it has export clauses].
/// `decls`: [declaration, name, kind with own marks in its upper 16 bits, shared flags, range of the name,
/// least arguments, most arguments, owner, documentation]. The only own mark read by Node is Python's class receiver.
/// `exports`: [kind, name, declaration, from, imported, target kind, target file, type only]. Kinds are a declaration of
/// the file, a name, a module and all names of another module, and an unknown object whose members the file exports (0,
/// 2, 3, 4, 5). When the file passes on what it imports, a 1 stands in place of the declaration. The last word is 1 for
/// types only, plus 2 for the one value of a module.
#[napi(object)]
pub struct DeclarationColumns {
    pub strings: Vec<String>,
    pub files: Uint32Array,
    pub decls: Uint32Array,
    pub exports: Uint32Array,
}

/// What the scopes of one file bind, and where a bare name means it.
///
/// `scopes`: [kind, start, end, parent plus one], in the order of their numbers.
/// `decls`: [declaration, scope], without labels.
/// `loaded`: [import, scope], for the names that a declaration takes from `require`.
/// `uses`: [whether it is an import, the number of the import or declaration, range], without the names in both of those.
/// A name that only resolving binds has a 2 and no number: one of a wildcard import, or of any import in Java.
#[napi(object)]
pub struct ScopeColumns {
    pub scopes: Uint32Array,
    pub decls: Uint32Array,
    pub loaded: Uint32Array,
    pub uses: Uint32Array,
}

pub(super) fn scopes(facts: &FileFacts) -> ScopeColumns {
    let parent = |scope: &Scope| scope.parent.map_or(0, |id| id.index() as u32 + 1);
    let scopes = facts.scopes.iter().flat_map(|(_, each)| [each.kind as u32, each.span.start, each.span.end, parent(each)]);
    let decls = facts.decls.iter().filter(|(_, decl)| decl.kind != DeclKind::Label && decl.narrows.is_none());
    let decls = decls.flat_map(|(id, decl)| [id.index() as u32, decl.scope.index() as u32]);
    let loaded = facts.imports.iter().filter(|(_, each)| each.by_require() && each.local.is_some());
    let loaded = loaded.flat_map(|(id, each)| [id.index() as u32, each.scope.index() as u32]);
    let bound = |binder| match binder {
        Binder::Decl(id) => Some([0, facts.meant(id).index() as u32]),
        Binder::Import(id) => Some([1, id.index() as u32]),
        Binder::Stars { .. } => None,
    };
    // Only resolving binds the names of packages. One without a name of its own is known by the end of its path.
    let called = |each: &Import| each.local.map(|name| facts.name(name)).or(each.from.rsplit('/').next().map(Name::new));
    let packages = facts.imports.iter().filter(|(_, each)| matches!(each.kind, ImportKind::Namespace));
    let packages: HashedMap<_, _> = packages.filter_map(|(id, each)| Some((called(each)?, id))).collect();
    let means = |each: &Use| match each.lexical {
        Lexical::Local(id) => bound(Binder::Decl(id)),
        Lexical::Import(id) => bound(Binder::Import(id)),
        Lexical::Among(id) => facts.among[id].each.iter().find_map(|each| bound(*each)),
        Lexical::Free if each.place == Place::Bare => bound(Binder::Import(*packages.get(&facts.name(each.name))?)),
        Lexical::Free | Lexical::Unsure => None,
    };
    let has_stars = facts.imports.iter().any(|(_, each)| each.kind == ImportKind::Star);
    let imported: HashedSet<_> = facts.imports.iter().filter_map(|(_, each)| Some(facts.name(each.local?))).collect();
    let is_open = |each: &Use| {
        let is_free = each.lexical == Lexical::Free && each.place == Place::Bare;
        is_free && (has_stars || imported.contains(&facts.name(each.name)))
    };
    let means = |each: &Use| means(each).or_else(|| is_open(each).then_some([2, u32::MAX]));
    let is_use = |each: &Use| !matches!(each.place, Place::Declaration(_));
    let uses = facts.uses.iter().filter(|(_, each)| is_use(each));
    let uses = uses.filter_map(|(_, each)| Some((means(each)?, range(facts, each.span))));
    let uses = uses.flat_map(|(bound, range)| bound.into_iter().chain(range));
    let [scopes, decls] = [scopes.collect::<Vec<_>>(), decls.collect()].map(Uint32Array::from);
    let [loaded, uses] = [loaded.collect::<Vec<_>>(), uses.collect()].map(Uint32Array::from);
    ScopeColumns { scopes, decls, loaded, uses }
}

/// `edges`: [from file, from declaration, to file, to declaration, label, flags, range of the site], with a line of
/// 0 when the edge has no site. Flags: 1 for overridable, 2 for a callable field (the target of a call or the member),
/// 4 where the methods of a type are related to those that an interface or a trait asks for.
/// `calls`: [file, range of the origin, origin, to file, to declaration, range of the call] for calls outside any named
/// function. The origin is 0 for the module, or the kind of a function without a name plus one.
/// `joined`: [file, declaration, file, declaration] for each that only announces something, and what stands for it.
///
/// A range is [line, column, index] of its start and then of its end.
#[napi(object)]
pub struct GraphColumns {
    pub edges: Uint32Array,
    pub calls: Uint32Array,
    pub joined: Uint32Array,
}

/// Each distinct string once.
struct Strings<'g> {
    list: Vec<String>,
    known: HashMap<&'g str, u32>,
    reader: crate::engine::tables::Reader<'g>,
}

impl<'g> Strings<'g> {
    fn new(generation: &'g Generation) -> Self {
        Self { list: Vec::new(), known: HashMap::new(), reader: generation.reader() }
    }

    fn target(&mut self, target: ImportTarget) -> [u32; 2] {
        match target {
            ImportTarget::Missing => [0, 0],
            ImportTarget::File(file) => [1, file.0],
            ImportTarget::Outside => [2, 0],
            ImportTarget::Directory(key) => {
                self.reader.space_path(key).map_or([0, 0], |path| [3, self.add(path)])
            }
        }
    }

    fn add(&mut self, text: &'g str) -> u32 {
        if let Some(known) = self.known.get(text) {
            return *known;
        }
        let index = self.add_owned(text.to_string());
        self.known.insert(text, index);
        index
    }

    fn add_owned(&mut self, text: String) -> u32 {
        self.list.push(text);
        self.list.len() as u32 - 1
    }
}

/// Both ends, because `module.\n name` spans lines, and so does a quoted name that continues on the next one.
fn range(facts: &FileFacts, span: Span) -> [u32; 6] {
    let [(line, column), (end_line, end_column)] = [span.start, span.end].map(|at| facts.lines.line_and_column(at));
    [line, column, span.start, end_line, end_column, span.end]
}

fn optional_range(facts: &FileFacts, span: Option<Span>) -> [u32; 6] {
    span.map_or([0; 6], |span| range(facts, span))
}

pub(super) fn modules(
    generation: &Generation,
    files: &[FileId],
    word: Name,
    has_edges: bool,
    threads: usize,
) -> ModuleColumns {
    let dependencies = dependencies(generation, files, has_edges, threads);
    let mut strings = Strings::new(generation);
    let mut rows: [Vec<u32>; 3] = Default::default();
    let mut public_names = Vec::new();
    for &file in files {
        let [heads, imports, errors] = &mut rows;
        let outcome = generation.file(file).code();
        let Some((facts, targets)) = generation.head(file).zip(generation.imports(file)) else {
            heads.extend([file.0, outcome, 0, 0, 0, 0, 0, 0]);
            continue;
        };
        // Few files load anything, and the others need not be opened.
        let is_loading = facts.imports.iter().any(|(_, import)| import.kind == ImportKind::Dynamic);
        let opened = if is_loading { generation.facts(file) } else { None };
        let loaded = opened.map(loaded_names).unwrap_or_default();
        // A shared program's source imports carry visibility. Inferred dependencies
        // have no such mark and must not expand like a written wildcard.
        let visibility = |from: &str, target: ImportTarget, members: bool| {
            let ImportTarget::File(file) = target else { return 0 };
            let Some(other) = generation.head(file) else { return 0 };
            let same = facts.package.map(|n| facts.name(n)) == other.package.map(|n| other.name(n));
            let package = other.package.is_some_and(|n| other.text(n) == from);
            u32::from(members) << 1 | u32::from(package) << 2 | u32::from(same) << 3
        };
        for (id, import) in facts.imports.iter() {
            let name = loaded.get(&id);
            let lead = targets.targets[id.index()];
            let is_prefix = matches!(lead, ImportTarget::Directory(_))
                && facts.imports.as_slice().get(id.index() + 1).is_some_and(|next| {
                    next.place == import.place
                        && next.local.is_none()
                        && next.from.strip_prefix(&*import.from).is_some_and(|tail| tail.starts_with('.'))
                });
            let (kind, imported) = match import.kind {
                _ if facts.rules().takes_text => (3, None),
                _ if name.is_some() => (0, None),
                ImportKind::Namespace if is_prefix => (5, None),
                // The index has no word of its own for a module that is loaded as a whole.
                ImportKind::Namespace | ImportKind::Whole => (0, None),
                ImportKind::Named(name) => (1, Some(name)),
                ImportKind::Default => (2, None),
                ImportKind::Star => (3, None),
                ImportKind::Effect | ImportKind::Dynamic => (4, None),
                ImportKind::Around => (5, None),
            };
            let local = import.local.or(name.map(|decl| decl.name)).map_or(0, |name| strings.add(facts.text(name)) + 1);
            let imported = imported.map_or(0, |name| strings.add(facts.text(name)) + 1);
            imports.extend([kind, strings.add(&import.from), local, imported]);
            imports.extend(strings.target(lead));
            let passes_on = facts.rules().globs.is_some() && facts.rules().takes_text && match &facts.public_api {
                PublicApi::Forwards(list) if import.kind == ImportKind::Effect => {
                    list.binary_search_by_key(&id.index(), |c| c.import.index()).is_ok()
                }
                _ => import.kind == ImportKind::Whole,
            };
            imports.push(if is_program(facts) {
                visibility(&import.from, lead, !import.type_only) | taken_as(facts, import) << 4
            } else {
                u32::from(import.type_only)
                    | u32::from(import.way == Way::ForTests) << 1
                    | u32::from(import.by_require()) << 2
                    | u32::from(import.way == Way::Within) << 3
                    | u32::from(passes_on) << 4
            });
            imports.extend(optional_range(facts, import.local_span.or(name.map(|decl| decl.span))));
            imports.extend(optional_range(facts, import.imported_span));
        }
        // Other builds take the same names from other files, on which the file depends as well.
        let named = |id: ExportId| match &facts.exports[id].target {
            ExportTarget::From { from, .. } | ExportTarget::Namespace { from } | ExportTarget::Star { from } => {
                Some(from)
            }
            _ => None,
        };
        let others = targets.other_targets.iter().map(|(id, other)| (&facts.imports[*id].from, *other, false));
        let passed_on = targets.other_exports.iter().filter_map(|(id, other)| Some((named(*id)?, *other, false)));
        let exported = facts.exports.iter().filter_map(|(id, export)| {
            Some((named(id)?, targets.exports[id.index()].unwrap_or(ImportTarget::Missing), export.type_only))
        });
        // `#[cfg(test)] pub mod kit;` is an import as well.
        let has_tests = facts.imports.iter().any(|(_, import)| import.way == Way::ForTests);
        let is_for_tests = |from: &str| {
            let mut own = facts.imports.iter().filter(|(_, import)| *import.from == *from).map(|(_, import)| import);
            own.next().is_some_and(|first| first.way == Way::ForTests && own.all(|import| import.way == Way::ForTests))
        };
        // The address of the file itself is empty, and leads to no other one.
        let exported = exported.filter(|(from, ..)| !from.is_empty() && !(has_tests && is_for_tests(from)));
        // A prefix does not replace the full written specifier if both lead to the same file.
        let prefixes = targets.dependency_prefixes.iter().map(|id| (&facts.imports[*id].from, targets.targets[id.index()], false));
        let mut loads = facts.imports.len() as u32;
        for (from, other, type_only) in others.chain(passed_on).chain(exported).chain(prefixes) {
            loads += 1;
            let kind = if is_program(facts) { 3 } else { 4 };
            imports.extend([kind, strings.add(from), 0, 0]);
            imports.extend(strings.target(other));
            imports.push(if is_program(facts) { visibility(from, other, false) } else { u32::from(type_only) });
            imports.extend([0; 12]);
        }
        for Dependency { from, target: other, is_brought, is_likely } in dependencies.get(&file).into_iter().flatten() {
            loads += 1;
            imports.extend([if *is_brought { 3 } else { 4 }, strings.add(from), 0, 0]);
            imports.extend(strings.target(*other));
            imports.push(u32::from(*is_likely) << 4);
            imports.extend([0; 12]);
        }
        errors.extend(facts.errors.iter().flat_map(|error| [error.start, error.end]));
        let tag = facts.build_tag.as_ref().and_then(|tag| match tag {
            BuildTag::Is(tag) => Some(strings.add(tag)),
            // The mark is part of the name on the other side, so it needs a string of its own.
            BuildTag::Not(tag) => Some(strings.add_owned(format!("!{tag}"))),
            BuildTag::Other(_) | BuildTag::Test => None,
        });
        heads.extend([file.0, outcome, loads, facts.errors.len() as u32]);
        let is_spelled = facts.names.iter().any(|(_, name)| name == word);
        let marks = u32::from(facts.rules().exported.is_some()) | u32::from(is_spelled) << 1;
        let marks = marks | u32::from(facts.rules().renames_imports) << 2;
        let marks = marks | u32::from(matches!(facts.public_api, PublicApi::Unchecked)) << 3;
        let marks = marks | u32::from(is_program(facts)) << 5;
        let address = (facts.rules().module_name)(&generation.file(file).path, None);
        let is_relative = matches!(address, Some(ModuleName::Relative(_)));
        let marks = marks | u32::from(is_relative) << 6;
        let marks = marks | u32::from(facts.rules().takes_text) << 7;
        let marks = marks | u32::from(facts.rules().globs.is_some()) << 8;
        let marks = marks | u32::from(!has_edges && facts.rules().depends_silently) << 9;
        let before = public_names.len();
        let marks = if let PublicApi::Listed(names) = &facts.public_api {
            public_names.extend(names.iter().map(|name| strings.add(facts.text(*name))));
            marks | 16
        } else {
            marks
        };
        let note = facts.note.as_deref().map_or(0, |note| strings.add(note) + 1);
        heads.extend([tag.map_or(0, |tag| tag + 1), marks, note, (public_names.len() - before) as u32]);
    }
    let [files, imports, errors] = rows.map(Uint32Array::from);
    ModuleColumns { strings: strings.list, files, imports, errors, public_names: public_names.into() }
}

/// The variables that `const kit = await import("./kit")` makes a name of a whole module, like `import * as kit`.
fn loaded_names(facts: &FileFacts) -> HashMap<ImportId, &Decl> {
    let named = facts.decls.iter().filter_map(|(_, decl)| {
        let Typing::Value(value) = decl.typing else { return None };
        let Term::Await(loaded) = facts.terms[value] else { return None };
        let Term::Loaded(import) = facts.terms[loaded] else { return None };
        Some((import, decl))
    });
    named.collect()
}

/// What these files declare, or only that one declaration.
pub(super) fn declarations(
    generation: &Generation,
    files: impl Iterator<Item = FileId>,
    only: Option<DeclId>,
) -> DeclarationColumns {
    let mut strings = Strings::new(generation);
    let mut rows: [Vec<u32>; 3] = Default::default();
    for file in files {
        let [heads, decls, exports] = &mut rows;
        let Some((facts, targets)) = generation.facts(file).zip(generation.imports(file)) else {
            heads.extend([file.0, 0, 0, 0]);
            continue;
        };
        let receivers: HashedMap<u32, &str> = receivers(facts).collect();
        let overloads = facts.rules().overloads;
        let presentation = facts.rules().presentation;
        let mut above_overloads = HashMap::new();
        let mut listed = 0;
        for (id, decl) in facts.decls.iter() {
            if facts.is_copy(decl) || decl.kind == DeclKind::Label || only.is_some_and(|only| only != id) {
                continue;
            }
            listed += 1;
            let [least, most] = decl.signature.map_or([0, 0], |id| arity(facts, id));
            let top = is_program(facts) && !decl.flags.has(Flags::MEMBER) && facts.scopes[decl.scope].kind == ScopeKind::Namespace;
            let callable_field = decl.flags.has(Flags::MEMBER) && decl.flags.has(Flags::CALLABLE) && least != 0;
            let mut flags = decl.flags;
            let owner = match receivers.get(&(id.index() as u32)) {
                _ if top => 0,
                Some(receiver) => strings.add(receiver) + 1,
                None if overloads == Some(OverloadOwner::StaticImports)
                    && decl.flags.has(Flags::MEMBER)
                    && decl.flags.has(Flags::EXPORTED)
                    && decl.flags.has(Flags::STATIC)
                    && facts.scopes[decl.scope].kind == ScopeKind::Type =>
                {
                    // Both visibilities keep a static member inside its package for imports.
                    if flags.has(Flags::INTERNAL) {
                        flags |= Flags::GUARDED;
                    }
                    facts.scopes[decl.scope]
                        .decl
                        .map_or(0, |owner| strings.add_owned(format!("member:{}", facts.decls[owner].span.start)) + 1)
                }
                None if (decl.kind == DeclKind::Function || callable_field) && overloads.is_some() => {
                    strings.add_owned(container(facts, decl)) + 1
                }
                None => 0,
            };
            let shown_as = presentation.map(|show| show(decl));
            let is_inside = shown_as.as_ref().is_some_and(|show| show.expression_local)
                || facts.scopes_from(decl.scope).any(|(_, scope)| scope.kind == ScopeKind::Function);
            // No import finds a member, so what a TypeScript module exports without a declaration is none.
            if decl.container == EXPORTS_PATH && !facts.is_untyped {
                flags.remove(Flags::MEMBER);
            }
            if is_inside {
                flags |= Flags::IN_FUNCTION;
            }
            // A written program name can have an exact handle without its own graph node.
            if flags.has(Flags::OUTLINE_HIDDEN) && is_program(facts) {
                flags.remove(Flags::UNLISTED);
            }
            let kind = shown_as.map_or(decl.kind as u32, |show| show.kind as u32 | u32::from(show.own) << 16);
            decls.extend([id.index() as u32, shown(facts, decl, &mut strings), kind, flags.shared.bits()]);
            decls.extend(range(facts, decl.span));
            // The implementation answers for its overloads, which stand before it, also with the words above the first.
            let mut doc = decl.doc.as_deref();
            if decl.kind == DeclKind::Function && overloads.is_some() {
                let place = (decl.scope, decl.container, decl.name);
                if decl.flags.has(Flags::SIGNATURE) {
                    if let Some(doc) = doc {
                        above_overloads.entry(place).or_insert(doc);
                    }
                } else {
                    doc = doc.or_else(|| above_overloads.get(&place).copied());
                }
            }
            let doc = doc.map_or(0, |doc| strings.add_owned(doc.to_string()) + 1);
            decls.extend([least, most, owner, doc]);
        }
        let before = exports.len();
        exported(file, facts, targets, &mut strings, exports);
        let count = ((exports.len() - before) / 8) as u32;
        let marks = u32::from(facts.rules().exported.is_some()) | u32::from(imports_publish(facts)) << 1;
        let marks = marks | u32::from(is_program(facts)) << 2;
        heads.extend([file.0, listed, count, marks]);
    }
    let [files, decls, exports] = rows.map(Uint32Array::from);
    DeclarationColumns { strings: strings.list, files, decls, exports }
}

/// The name of a declaration as code has to write it.
fn shown<'g>(facts: &'g FileFacts, decl: &Decl, strings: &mut Strings<'g>) -> u32 {
    let name = facts.text(decl.name);
    let ending = facts.rules().presentation.map_or("", |show| show(decl).ending);
    if decl.flags.has(Flags::MARKED) {
        strings.add_owned(format!("@{name}"))
    } else if ending.is_empty() {
        strings.add(name)
    } else {
        strings.add_owned(format!("{name}{ending}"))
    }
}

/// The place whose functions of one name are overloads of each other, as the TypeScript side spells it.
fn container(facts: &FileFacts, decl: &Decl) -> String {
    let scope = &facts.scopes[decl.scope];
    match scope.kind {
        ScopeKind::Module => "module".into(),
        ScopeKind::Namespace => format!("namespace:{}", scope.span.start),
        ScopeKind::Type => format!("type:{}", scope.span.start),
        ScopeKind::Block | ScopeKind::Head | ScopeKind::Function => format!("block:{}", scope.span.start),
    }
}

/// The written receiver type of each Go method.
fn receivers(facts: &FileFacts) -> impl Iterator<Item = (u32, &str)> {
    facts.decls.iter().filter_map(|(id, decl)| {
        let receiver = facts.signatures[decl.signature?].receiver?;
        let crate::engine::facts::Term::Name(name) = facts.terms[receiver] else { return None };
        Some((id.index() as u32, facts.text(facts.uses[name].name)))
    })
}

/// Whether all files of the language share their names.
fn is_program(facts: &FileFacts) -> bool {
    facts.rules().sharing == Sharing::Program
}

/// A program can bind imported aliases without publishing them again.
fn imports_publish(facts: &FileFacts) -> bool {
    facts.rules().renames_imports && !is_program(facts)
}

fn is_type_only(decl: &Decl) -> bool {
    matches!(decl.kind, DeclKind::Interface | DeclKind::Type)
}

fn arity(facts: &FileFacts, id: SignatureId) -> [u32; 2] {
    let signature = &facts.signatures[id];
    [u32::from(signature.min_args) + 1, signature.max_args.map_or(0, |most| u32::from(most) + 1)]
}

/// What a clause says that it takes, and 0 where it does not say that, because it takes all that has the name.
fn taken_as(facts: &FileFacts, import: &Import) -> u32 {
    if facts.rules().type_names.is_some() {
        return 0;
    }
    let clause = import.imported_span.and_then(|span| facts.uses_at(span.start).next());
    match clause.map(|id| facts.uses[id].usage) {
        Some(Usage::Type) => 1,
        Some(Usage::Named) => 2,
        Some(Usage::Read) => 3,
        _ => 0,
    }
}

fn exported<'g>(
    file: FileId, facts: &'g FileFacts, leads: &ImportResults, strings: &mut Strings<'g>, rows: &mut Vec<u32>,
) {
    if facts.rules().exported.is_none() && imports_publish(facts) {
        return given_away(file, facts, leads, strings, rows);
    }
    if facts.rules().exported.is_none() {
        // Every package-level name and method can be reached from other files of the package, and in a program whatever does
        // not keep to its type.
        let shared = |decl: &Decl| {
            let hidden = [Flags::LOCAL, Flags::TYPE_PARAMETER, Flags::IMPLICIT_PRIVATE].iter().any(|flag| decl.flags.has(*flag));
            let is_internal = decl.flags.has(Flags::INTERNAL) && !decl.flags.has(Flags::MEMBER);
            let kept = if is_internal {
                true
            } else if is_program(facts) {
                let hidden = [Flags::PRIVATE, Flags::IMPLICIT_PRIVATE, Flags::UNLISTED, Flags::PARAMETER];
                hidden.iter().any(|flag| decl.flags.has(*flag))
            } else {
                decl.flags.has(Flags::MEMBER) && !decl.flags.has(Flags::METHOD) || decl.flags.has(Flags::SIGNATURE)
            };
            !hidden && !kept && decl.narrows.is_none()
        };
        for (id, decl) in facts.decls.iter().filter(|(_, decl)| shared(decl)) {
            let name = match facts.rules().exported_as.and_then(|whole| whole(facts, id)) {
                Some(whole) => strings.add_owned(whole),
                None => shown(facts, decl, strings),
            };
            rows.extend([0, name + 1, id.index() as u32 + 1, 0, 0, 0, 0, 0]);
        }
        return;
    }
    let mut declared: HashedMap<_, u32> = HashedMap::default();
    let is_own = |decl: &Decl| decl.scope.index() == 0 && !decl.flags.has(Flags::MEMBER);
    for (id, decl) in facts.decls.iter().filter(|(_, decl)| is_own(decl)) {
        let known = declared.entry(facts.name(decl.name)).or_insert(id.index() as u32);
        let other = &facts.decls[Id::new(*known as usize)];
        // The implementation stands after its overloads, and a value comes before a type of the same name.
        let is_implementation = !decl.flags.has(Flags::SIGNATURE) && other.flags.has(Flags::SIGNATURE);
        if is_implementation || is_type_only(other) && !is_type_only(decl) {
            *known = id.index() as u32;
        }
    }
    let in_clauses = facts.uses.iter().filter(|(_, each)| each.usage == Usage::Either);
    let in_clauses: HashedSet<_> = in_clauses.map(|(_, each)| facts.name(each.name)).collect();
    for (id, export) in facts.exports.iter() {
        // To other files the one value of a module is its default, however the module hands it out.
        let shown = |name| if facts.text(name) == WHOLE { "default" } else { facts.text(name) };
        let name = export.name.map_or(0, |name| strings.add(shown(name)) + 1);
        let (mut lead, mut type_only) = (leads.exports[id.index()], export.type_only);
        let (kind, decl, from, imported) = match &export.target {
            ExportTarget::Open => continue,
            // What stands for the file as a whole is no entry of its list.
            ExportTarget::Namespace { from } if from.is_empty() => continue,
            ExportTarget::Own(decl) => (0, decl.index() as u32 + 1, 0, 0),
            ExportTarget::Local(own) => match declared.get(&facts.name(*own)) {
                // The index finds a type by its name where that is what others see and no clause exports it.
                Some(decl)
                    if is_type_only(&facts.decls[Id::new(*decl as usize)])
                        && export.name.is_some_and(|name| facts.name(name) == facts.name(*own))
                        && !in_clauses.contains(&facts.name(*own)) =>
                {
                    continue;
                }
                Some(decl) => (0, decl + 1, 0, 0),
                None => {
                    // An import that the module passes on. A name that is neither has no entry.
                    let Some((id, import)) = facts.imports.iter().find(|(_, import)| import.local == Some(*own)) else {
                        continue;
                    };
                    lead = Some(leads.targets[id.index()]);
                    type_only |= import.type_only;
                    let imported = match import.kind {
                        ImportKind::Named(name) => facts.text(name),
                        _ => "default",
                    };
                    let kind = if import.kind == ImportKind::Namespace { 3 } else { 2 };
                    (kind, 1, strings.add(&import.from) + 1, strings.add(imported) + 1)
                }
            },
            ExportTarget::From { from, imported } => {
                (2, 0, strings.add(from) + 1, strings.add(facts.text(*imported)) + 1)
            }
            ExportTarget::Namespace { from } => (3, 0, strings.add(from) + 1, 0),
            ExportTarget::Star { from } => (4, 0, strings.add(from) + 1, 0),
        };
        rows.extend([kind, name, decl, from, imported]);
        rows.extend(strings.target(lead.unwrap_or(ImportTarget::Missing)));
        let is_whole = export.name.is_some_and(|name| facts.text(name) == WHOLE);
        rows.push(u32::from(type_only) | u32::from(is_whole) << 1);
    }
    for base in facts.bases.iter().filter(|base| base.of == EXPORTS_PATH) {
        spread(facts, leads, base.term, strings, rows);
    }
}

/// The public surface of a module whose own bindings are not export clauses.
fn given_away<'g>(
    file: FileId, facts: &'g FileFacts, leads: &ImportResults, strings: &mut Strings<'g>, rows: &mut Vec<u32>,
) {
    let mut listed = HashedSet::default();
    let explicit = if let PublicApi::Listed(names) = &facts.public_api {
        listed.extend(names.iter().map(|name| facts.name(*name)));
        true
    } else {
        false
    };
    let public = |name: Name| if explicit { listed.contains(&name) } else { !name.is_underscored() };
    let is_top = |scope: Id<_>| scope == Builder::module_scope();
    let path = strings.reader.path_of(file);
    let directory = crate::engine::tables::directory_of(path);
    let package = directory.filter(|parent| {
        matches!((facts.rules().module_name)(path, Some(facts)), Some(ModuleName::Directory { directory, .. }) if directory != *parent)
    });
    let mut bound = HashedSet::default();
    let imports = || facts.imports.iter().filter(|(_, import)| {
        is_top(import.scope) && !import.type_only && import.standing != Standing::Replaced
            && import.local_span.is_none_or(|span| facts.uses_at(span.start).any(|use_| is_top(facts.uses[use_].scope)))
    });
    let mut omitted = HashedSet::default();
    for (id, import) in imports() {
        let lead = leads.targets[id.index()];
        let internal = matches!(lead, ImportTarget::File(_) | ImportTarget::Directory(_));
        let Some(local) = import.local else { continue };
        let name = facts.name(local);
        if !public(name) {
            bound.insert(name);
            continue;
        }
        // A redundant alias has a source token just before the binding token, both belonging to this import.
        let reexport = || {
            let at = import.local_span.and_then(|span| facts.uses_at(span.start).next());
            let prior = at.and_then(|at| before(facts, at));
            prior == Some(Place::Import(id)) && import.local_span == import.imported_span
                || prior == Some(Place::Address(Some(id))) && facts.text(local) == &*import.from
        };
        if !explicit && !internal && !reexport() {
            if import.standing == Standing::Shared { omitted.insert(name); }
            continue;
        }
        if !bound.insert(name) { continue; }
        let is_module = || leads.holds.iter().any(|(own, module)| *own == id && ImportTarget::File(*module) == lead);
        let (kind, imported) = match import.kind {
            ImportKind::Named(name) if !is_module() => (2, strings.add(facts.text(name)) + 1),
            ImportKind::Named(_) | ImportKind::Namespace => (3, 0),
            _ => continue,
        };
        let name = strings.add(facts.text(local)) + 1;
        rows.extend([kind, name, 0, strings.add(&import.from) + 1, imported]);
        rows.extend(strings.target(lead));
        rows.push(0);
    }
    for (id, decl) in facts.decls.iter().filter(|(_, decl)| is_top(decl.scope) && decl.narrows.is_none()) {
        if decl.flags.has(Flags::MEMBER | Flags::REPLACED | Flags::SIGNATURE | Flags::IMPLICIT_PRIVATE) { continue; }
        let name = facts.name(decl.name);
        let fallback = decl.flags.has(Flags::VARIANT | Flags::OPTIONAL)
            && matches!(decl.typing, Typing::Value(value) if matches!(facts.terms[value], Term::Literal(Literal::Nothing)));
        if public(name) && !(fallback && omitted.contains(&name)) && bound.insert(name) {
            rows.extend([0, strings.add(facts.text(decl.name)) + 1, id.index() as u32 + 1, 0, 0, 0, 0, 0]);
        }
    }
    if let Some(package) = package {
        for (id, import) in imports() {
            let ImportTarget::File(target) = leads.targets[id.index()] else { continue };
            let Some(ModuleName::Directory { directory, name: child, .. }) =
                (facts.rules().module_name)(strings.reader.path_of(target), None)
            else { continue };
            if directory != package { continue; }
            let name = Name::new(child);
            if public(name) && bound.insert(name) {
                rows.extend([3, strings.add(child) + 1, 0, strings.add(&import.from) + 1, 0, 1, target.0, 0]);
            }
        }
    }
    // A literal list only needs a star to explain the names with no direct binding.
    if !explicit || !listed.is_subset(&bound) {
        for (id, import) in imports().filter(|(_, import)| import.kind == ImportKind::Star) {
            rows.extend([4, 0, 0, strings.add(&import.from) + 1, 0]);
            rows.extend(strings.target(leads.targets[id.index()]));
            rows.push(0);
        }
    }
}

/// What `module.exports = { ...value }` exports: all names of a module, the members of an object of the file, or names
/// that nobody knows.
fn spread<'g>(
    facts: &'g FileFacts,
    leads: &ImportResults,
    value: TermId,
    strings: &mut Strings<'g>,
    rows: &mut Vec<u32>,
) {
    let named = |id: UseId| (facts.uses[id].place == Place::Bare).then_some(facts.uses[id].lexical);
    let (name, import, object) = match facts.terms[value] {
        Term::Loaded(import) => (None, Some(import), None),
        Term::Name(id) => {
            let name = Some(facts.text(facts.uses[id].name));
            match named(id) {
                Some(Lexical::Import(import)) => (name, Some(import), None),
                Some(Lexical::Local(decl)) => (name, None, Some(facts.decls[decl].typing)),
                _ => (name, None, None),
            }
        }
        _ => (None, None, None),
    };
    if let Some(import) = import {
        rows.extend([4, 0, 0, strings.add(&facts.imports[import].from) + 1, 0]);
        rows.extend(strings.target(leads.targets[import.index()]));
        rows.push(0);
        return;
    }
    let path = object.and_then(|typing| match typing {
        Typing::Value(term) => Some(facts.terms[term]),
        _ => None,
    });
    if let Some(Term::Inline(path)) = path {
        let members = facts.decls.iter().filter(|(_, decl)| decl.container == path && decl.flags.has(Flags::MEMBER));
        for (id, decl) in members {
            // The token of `{ name }` is a use of what the name stands for as well.
            let mut roles = facts.uses_at(decl.span.start).filter(|id| facts.uses[*id].span == decl.span);
            let own = if let Some(Lexical::Local(other)) = roles.find_map(named) { other } else { id };
            rows.extend([0, strings.add(facts.text(decl.name)) + 1, own.index() as u32 + 1, 0, 0]);
            rows.extend(strings.target(ImportTarget::Missing));
            rows.push(0);
        }
    } else if let Some(name) = name {
        rows.extend([5, strings.add(name) + 1, 0, 0, 0]);
        rows.extend(strings.target(ImportTarget::Missing));
        rows.push(0);
    }
}

pub(super) fn graph(generation: &Generation, graph: &Graph) -> GraphColumns {
    let mut edges = Vec::with_capacity(graph.edges.len() * 12);
    for edge in &graph.edges {
        edges.extend([edge.from.file.0, edge.from.decl.index() as u32, edge.to.file.0, edge.to.decl.index() as u32]);
        // A trait can ask for a method like an interface does.
        let has_contracts = |facts: &FileFacts| facts.rules().embeds == EdgeLabel::Trait;
        let has_contracts = generation.head(edge.from.file).is_some_and(|facts| has_contracts(facts));
        let flags = u32::from(edge.is_overridable) | u32::from(edge.field_is_callable) << 1 | u32::from(has_contracts) << 2;
        edges.extend([edge.label as u32, flags]);
        let site = edge.site.zip(generation.head(edge.from.file)).map(|(span, facts)| range(facts, span));
        edges.extend(site.unwrap_or_default());
    }
    let mut calls = Vec::with_capacity(graph.outer_calls.len() * 16);
    for call in &graph.outer_calls {
        let Some(facts) = generation.head(call.file) else { continue };
        let (span, origin) = match call.origin {
            Origin::Module => (Span { start: 0, end: facts.lines.len() }, 0),
            Origin::Anonymous(span, unnamed) => (span, 1 + unnamed as u32),
        };
        calls.push(call.file.0);
        calls.extend(range(facts, span));
        calls.extend([origin, call.to.file.0, call.to.decl.index() as u32]);
        calls.extend(range(facts, call.at));
    }
    let joined = graph.joined.iter().flat_map(|(own, one)| [own.file.0, own.decl.index() as u32, one.file.0, one.decl.index() as u32]);
    let joined: Vec<_> = joined.collect();
    GraphColumns { edges: edges.into(), calls: calls.into(), joined: joined.into() }
}

pub(super) fn references(generation: &Generation, found: &References) -> EngineReferences {
    let mut names = Strings::new(generation);
    let mut sites = Vec::with_capacity(found.sites.len() * 11);
    for site in &found.sites {
        let Some(facts) = generation.facts(site.file) else { continue };
        let each = &facts.uses[site.at];
        sites.push(site.file.0);
        sites.extend(range(facts, each.span));
        let import = site.through.map_or(0, |through| through.import.index() as u32 + 1);
        let member = site.through.filter(|through| through.is_member);
        let member = member.map_or(0, |_| names.add(facts.text(each.name)) + 1);
        let imported = site.through.is_some_and(|via| facts.imports[via.import].imported_span == Some(each.span));
        let role = match each.place {
            Place::Key(_) if imported => 1,
            // `from kit import load as load`
            Place::Import(_) if before(facts, site.at) == Some(each.place) => 2,
            other => place(other),
        };
        sites.extend([site.how as u32, role, import, member]);
    }
    let twins: Vec<_> = found.twins.iter().flat_map(|Declared { file, decl }| [file.0, decl.index() as u32]).collect();
    let shorthands = found.shorthands.iter().flat_map(|(file, start, is_key)| [file.0, *start, u32::from(*is_key)]);
    let shorthands: Vec<_> = shorthands.collect();
    EngineReferences {
        names: names.list,
        sites: sites.into(),
        doubts: doubt_rows(generation, &found.doubts).into(),
        complete: found.is_complete(),
        obstacles: doubt_rows(generation, &found.obstacles).into(),
        twins: twins.into(),
        shorthands: shorthands.into(),
        is_variable: found.is_variable,
    }
}

/// [kind, file, range] of each doubt, with a range of zeros for one that has no place.
fn doubt_rows(generation: &Generation, doubts: &[Doubt]) -> Vec<u32> {
    let mut rows = Vec::with_capacity(doubts.len() * 8);
    for doubt in doubts {
        let at = doubt.at.zip(generation.facts(doubt.file)).map(|(at, facts)| facts.uses[at].span);
        let quoted = if let DoubtKind::Quoted(at) = doubt.kind { Some(at) } else { None };
        let at = at.or(quoted).zip(generation.facts(doubt.file)).map(|(at, facts)| range(facts, at));
        rows.extend([doubt.kind.code(), doubt.file.0]);
        rows.extend(at.unwrap_or_default());
    }
    rows
}

/// The place of the use before another one.
fn before(facts: &FileFacts, id: UseId) -> Option<Place> {
    id.index().checked_sub(1).map(|at| facts.uses[UseId::new(at)].place)
}

/// 1 and 2 for the two names an import can have, 3 for a name in an export clause, 0 for everything else.
fn place(place: Place) -> u32 {
    match place {
        Place::Import(_) => 1,
        Place::ImportAlias(_) => 2,
        Place::ReExport(_) | Place::ExportAlias(_) => 3,
        _ => 0,
    }
}

/// The version of every layout on this page. TypeScript refuses an addon with another one instead of misreading it.
#[napi]
pub fn engine_layout() -> u32 {
    34
}

/// The names of the labels, in the order of [`EdgeLabel`].
#[napi]
pub fn engine_edge_labels() -> Vec<String> {
    use EdgeLabel::*;
    let label = |label| match label {
        Calls => "calls",
        Uses => "uses",
        Instantiates => "instantiates",
        MemberOf => "member_of",
        Extends => "extends",
        Implements => "implements",
        Decorates => "decorates",
        Mixin => "mixin",
        Trait => "trait",
    };
    let all = [Calls, Uses, Instantiates, MemberOf, Extends, Implements, Decorates, Mixin, Trait];
    all.map(|each| label(each).to_string()).to_vec()
}
