//! Answers, read from the results of a generation. Nothing here looks up a name: whatever a rule decides, it decided
//! in `resolve`, so go-to-definition, references and the graph cannot disagree.

pub(crate) mod cpp;
pub(crate) mod cpp_names;
pub(crate) mod csharp;
mod definition;
mod dependencies;
pub(crate) mod ecma;
pub(crate) mod go;
pub(crate) mod go_structs;
mod graph;
pub(crate) mod jvm;
pub(crate) mod jvm_kotlin;
mod labels;
pub(crate) mod members;
mod modules;
mod new_names;
pub(crate) mod php;
pub(crate) mod python;
mod references;
mod renames;
pub(crate) mod ruby;
pub(crate) mod scss;
pub(crate) mod terraform;
pub(crate) mod sql;
pub(crate) mod swift;
mod things;
pub(crate) mod zig;

use super::facts::{
    is_overload, name_in, Decl, DeclId, DeclKind, FileFacts, Flags, ImportId, Lexical, Manner, Place, ScopeKind, Term, Usage, UseId,
};
use super::generation::Generation;
use super::resolve::{FileResults, Resolution, Target};
use super::rules::Sharing;
use super::tables::{FileId, Symbol};
pub(crate) use definition::{is_undecided, declared_at, definition, Answer};
pub(crate) use dependencies::{dependencies, Dependency};
pub(crate) use graph::{graph, EdgeLabel, Extent, Graph, Origin};
pub(crate) use members::Related;
pub(crate) use modules::{module_references, ModuleName};
pub(crate) use references::{references, rename_references, Doubt, DoubtKind, Purpose, References, Site};

/// How many names that stand for each other are followed.
const MAX_NAMES: usize = 16;

/// A declaration of one generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Declared {
    pub file: FileId,
    pub decl: DeclId,
}

impl Declared {
    /// What it stands for in the end, if it only gives something another name.
    fn unaliased(self, generation: &Generation) -> Self {
        let next = |at: &Self| named_by(generation, *at);
        std::iter::successors(Some(self), next).take(MAX_NAMES).last().unwrap_or(self)
    }

    /// The first write of a variable, of which this can be a later one.
    fn first(self, generation: &Generation) -> Self {
        let Some(facts) = generation.facts(self.file) else { return self };
        // A handle names the write in the outline. Follow a proved assignment to its original slot.
        if facts.can_rebind(self.decl) {
            let binding = |file, facts: &FileFacts, decl| {
                let at = facts.declaring_use(decl)?;
                Self::one(generation, file, generation.results(file)?.of(at))
            };
            if let Some(to) = binding(self.file, facts, self.decl).filter(|to| to.file != self.file) {
                if generation.facts(to.file).and_then(|f| binding(to.file, f, to.decl)) == Some(to) { return to; }
            }
        }
        Self { decl: facts.decls[self.decl].narrows.unwrap_or(self.decl), ..self }
    }

    /// Of several writes of a variable, the nearest one that has run before a use in the same function.
    fn nearest(self, file: FileId, facts: &FileFacts, id: UseId) -> Self {
        let each = &facts.uses[id];
        if self.file != file || facts.decls[self.decl].kind != DeclKind::Variable {
            return self;
        }
        let mut around = facts.scopes_from(each.scope).filter(|(_, scope)| scope.kind == ScopeKind::Function);
        let function = around.next().map(|(_, scope)| scope.span);
        // `size = size + 1` reads the value from before.
        let is_near = |decl: &Decl| {
            let has_run = decl.span == each.span || decl.visible_from <= each.span.start;
            has_run && function.is_none_or(|function| function.contains(decl.span))
        };
        let writes = facts.decls.iter().filter(|(_, decl)| decl.narrows == Some(self.decl) && !facts.is_copy(decl));
        let last = writes.filter(|(_, decl)| is_near(decl)).max_by_key(|(_, decl)| decl.span.start);
        last.map_or(self, |(decl, _)| Self { decl, ..self })
    }

    /// The declarations that the result of a use in `file` stands for.
    fn all<'g>(
        generation: &'g Generation,
        file: FileId,
        results: &'g FileResults,
        id: UseId,
    ) -> impl Iterator<Item = Self> + use<'g> {
        let found = results.of(id);
        let several = if let Resolution::Several(set) = found { &results.sets[set as usize].targets[..] } else { &[] };
        let one = Self::one(generation, file, found).into_iter();
        one.chain(several.iter().filter_map(|target| Self::of_target(generation, *target)))
    }

    /// The only declaration that a result in `file` stands for.
    fn one(generation: &Generation, file: FileId, found: Resolution) -> Option<Self> {
        match found {
            Resolution::Local(decl) => Some(Self { file, decl }),
            Resolution::Target(symbol) => Self::of_symbol(generation, symbol),
            _ => None,
        }
    }

    fn of_target(generation: &Generation, target: Target) -> Option<Self> {
        match target {
            Target::Declaration(symbol) => Self::of_symbol(generation, symbol),
            Target::File(_) => None,
        }
    }

    pub(crate) fn of_symbol(generation: &Generation, symbol: Symbol) -> Option<Self> {
        let decl = generation.facts(symbol.file)?.decl_with_stable(symbol.stable)?;
        Some(Self { file: symbol.file, decl })
    }

    pub(crate) fn get(self, generation: &Generation) -> Option<&Decl> {
        generation.facts(self.file).map(|facts| &facts.decls[self.decl])
    }
}

/// How an identifier reaches its declaration, for the provenance of an answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum How {
    Exact,
    Import,
    StarImport,
    Member,
    Tentative,
    /// By rules that leave room for something else, so that a list with such a use is not complete.
    Likely,
}

impl How {
    fn of(generation: &Generation, file: FileId, id: UseId, target: Declared) -> Self {
        let Some(facts) = generation.facts(file) else { return Self::Exact };
        if facts.uses[id].manner == Manner::Tentative { return Self::Tentative; }
        let is_member = target.get(generation).is_some_and(|decl| decl.flags.has(Flags::MEMBER));
        match facts.uses[id].place {
            // The key of a Go map is an ordinary expression.
            Place::Key(_) | Place::KeyOrName(_) if !is_member => Self::of_bare(generation, file, facts, id, target),
            Place::Member(_) | Place::Key(_) | Place::KeyOrName(_) => Self::Member,
            Place::Import(_) | Place::ReExport(_) => Self::Import,
            Place::Bare => Self::of_bare(generation, file, facts, id, target),
            _ => Self::Exact,
        }
    }

    /// A bare name from another file came through an import, unless both files are one unit.
    fn of_bare(generation: &Generation, file: FileId, facts: &FileFacts, id: UseId, target: Declared) -> Self {
        if target.file == file {
            return Self::Exact;
        }
        let imported = matches!(facts.uses[id].lexical, Lexical::Import(_));
        let same_unit = generation.unit(file) == generation.unit(target.file);
        match (imported, same_unit) {
            (true, _) => Self::Import,
            (false, true) => Self::Exact,
            (false, false) => Self::StarImport,
        }
    }
}

impl Declared {
    /// The one of several overloads that takes as many arguments as a use passes. One with a body answers for all.
    fn fitting(self, generation: &Generation, usage: Usage) -> Self {
        let (Usage::Call(Some(count)), Some(facts)) = (usage, generation.facts(self.file)) else { return self };
        let is_signature = |decl: DeclId| is_overload(&facts.decls[decl]);
        if facts.rules().overloads.is_none() || !is_signature(self.decl) {
            return self;
        }
        let takes = |decl: &DeclId| facts.decls[*decl].signature.is_some_and(|id| facts.signatures[id].takes(count));
        let mut overloads = facts.namesakes(self.decl).into_iter().filter(|decl| is_signature(*decl));
        overloads.find(takes).map_or(self, |decl| Self { decl, ..self })
    }
}

/// The import that a use goes through.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Through {
    pub import: ImportId,
    /// The import binds a module, and the use is a name behind it: `package.Name`.
    pub is_member: bool,
}

impl Through {
    pub(crate) fn of(facts: &FileFacts, results: &FileResults, id: UseId) -> Option<Self> {
        if let Some(module) = qualifier(facts, results, id) {
            return Some(Self { is_member: true, ..Self::of(facts, results, module)? });
        }
        let import = match (facts.uses[id].place, facts.uses[id].lexical) {
            (Place::Import(import) | Place::ImportAlias(import), _) | (_, Lexical::Import(import)) => import,
            _ => {
                let at = results.imports.binary_search_by_key(&id.index(), |(id, _)| id.index()).ok()?;
                results.imports[at].1
            }
        };
        Some(Self { import, is_member: false })
    }
}

/// The name of the module in `module.name`.
fn qualifier(facts: &FileFacts, results: &FileResults, id: UseId) -> Option<UseId> {
    let Place::Member(of) = facts.uses[id].place else { return None };
    let of = if let Term::Dispatch(owner, _) = facts.terms[of] { owner } else { of };
    let Term::Name(module) = facts.terms[of] else { return None };
    // The graph asks for every use, and few names stand for several things.
    let is_module = match results.of(module) {
        Resolution::Module(_) => true,
        Resolution::Several(_) => results.modules(module).next().is_some(),
        _ => false,
    };
    is_module.then_some(module)
}

/// Whether a name at the top of one file is a name at the top of the other one as well.
fn share_names(generation: &Generation, one: FileId, other: FileId) -> bool {
    let Some((left, right)) = generation.facts(one).zip(generation.facts(other)) else { return false };
    match left.rules().sharing {
        _ if one == other => true,
        Sharing::Package => generation.unit(one) == generation.unit(other),
        Sharing::Program => left.language.family() == right.language.family(),
        Sharing::Scripts => !left.is_module && !right.is_module,
        Sharing::File => false,
    }
}

/// What a declaration stands for that only gives something another name.
fn named_by(generation: &Generation, other: Declared) -> Option<Declared> {
    let facts = generation.facts(other.file)?;
    let name = facts.stands_for(&facts.decls[other.decl])?;
    Declared::all(generation, other.file, generation.results(other.file)?, name).next()
}

pub(crate) fn is_type(kind: DeclKind) -> bool {
    matches!(kind, DeclKind::Class | DeclKind::Interface | DeclKind::Type | DeclKind::Enum)
}
