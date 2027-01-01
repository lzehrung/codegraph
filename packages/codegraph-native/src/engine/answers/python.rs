//! What stands against a new name in Python.

use std::collections::HashSet;

use super::members::{self, Related};
use super::new_names::uses_of;
use super::{Declared, Doubt, DoubtKind, How, Site};
use crate::engine::facts::{
    python, Builder, Decl, DeclId, DeclKind, FileFacts, Flags, Import, ImportKind, Lexical, NameId, Place, ScopeKind,
    Tag, Usage, Use, UseId, ROOT_PATH,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::python::has_name;
use crate::engine::resolve::python_members::can_be_set;
use crate::engine::resolve::python_names::BUILTINS;
use crate::engine::resolve::{ImportTarget, Module};
use crate::engine::tables::{FileId, Symbol};
use crate::engine::work::{count, Work};

/// Python looks for some names itself, and nothing says yet who else has a member.
pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    if name.starts_with("__") && name.ends_with("__") {
        return Some(DoubtKind::Fixed);
    }
    // A call can pass the new name already, or run a method that overrides this one. Nobody looks for that yet. A field can be
    // named like that as well: `Row(size=1)`.
    let is_label = |tag: &Tag<NameId, DeclId>| {
        tag.label == Some(decl.name) && tag.parameter.is_some_and(|own| facts.decls[own].span == decl.span)
    };
    if facts.tags.iter().any(|(_, tag)| is_label(tag)) {
        return Some(DoubtKind::Linked);
    }
    // A type checker wants the same parameters from each `@overload` and the code behind them.
    let function = facts.scopes[decl.scope].decl.filter(|_| decl.flags.has(Flags::PARAMETER));
    if let Some(function) = function.map(|function| &facts.decls[function]).filter(|each| each.flags.has(Flags::PART)) {
        let mut parts = facts.decls.iter().filter(|(_, each)| each.path == function.path);
        if parts.any(|(_, each)| each.flags.has(Flags::SIGNATURE)) {
            return Some(DoubtKind::Linked);
        }
    }
    None
}

/// The members that have to take a new name together with these. Only the code of its own class sees a private one.
pub(crate) fn related(
    generation: &Generation,
    targets: &[Declared],
    new_name: Option<Name>,
    threads: usize,
) -> Related {
    let is_private = |target: &Declared| {
        let facts = generation.facts(target.file)?;
        let name = facts.text(target.get(generation)?.name);
        Some(python::is_private(name))
    };
    if targets.iter().any(|target| is_private(target) == Some(true)) {
        return Related::default();
    }
    let mut found = members::related(generation, targets, new_name, threads);
    found.obstacles.extend(targets.iter().filter_map(|target| {
        let (file, facts, decl) = (target.file, generation.facts(target.file)?, target.get(generation)?);
        let is_attribute = decl.kind == DeclKind::Variable && decl.flags.has(Flags::MEMBER);
        let can_be_set = || can_be_set(file, facts, generation.reader(), decl.container, facts.name(decl.name));
        (is_attribute && can_be_set()).then(|| Doubt { kind: DoubtKind::Quoted(decl.span), file, at: None })
    }));
    found.obstacles.extend(targets.iter().find_map(|target| in_text(generation, *target)));
    found
}

/// A text by which code finds something: `patch("kit.Row.save")`, `run("main:app")`, or `ForeignKey("Row")` for a class. A
/// member stands behind its class there, and anything else behind a module, which can also be one that only hands it on.
/// `"{0.name}"` spells a member, and a variable only if the code in its scope hands on all of them: `locals()`.
fn in_text(generation: &Generation, target: Declared) -> Option<Doubt> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    let (name, is_member) = (facts.text(decl.name), decl.flags.has(Flags::MEMBER));
    let is_inner = !is_member && decl.scope != Builder::module_scope();
    let shows = ["globals", "locals", "vars"].map(Name::new);
    let is_all = |each: &Use| each.usage == Usage::Call(Some(0)) && shows.contains(&facts.name(each.name));
    let mut inside = facts.uses.iter().filter(|(_, each)| facts.scopes[decl.scope].span.contains(each.span));
    let is_shown = !is_member && inside.any(|(_, each)| is_all(each));
    let class = facts.scopes[decl.scope].decl.filter(|_| is_member);
    let class = class.map(|class| facts.text(facts.decls[class].name));
    let reader = generation.reader();
    let is_way = |outer: &str| Some(outer) == class || !is_member && reader.has_module(crate::engine::facts::Family::Python, Name::new(outer));
    let is_it = |file, text: &str| match text.split_once('.') {
        Some((outer, last)) => !is_inner && last == name && is_way(outer),
        None if is_shown && file == target.file => text.strip_prefix('{').unwrap_or(text) == name,
        None if is_member => text.strip_prefix('{') == Some(name),
        None => !is_inner && decl.kind == DeclKind::Class && text == name,
    };
    let keys = ["", ".", "{"].map(|mark| About::Name(Name::new(&format!("{mark}{name}"))));
    generation.mentions().of(keys).into_iter().find_map(|file| {
        let facts = generation.facts(file)?;
        let (_, at) = facts.quotes.iter().find(|(text, _)| is_it(file, facts.text(*text)))?;
        Some(Doubt { kind: DoubtKind::Quoted(*at), file, at: None })
    })
}

/// A member of another class with the name, if one of the two stands in a `Protocol`, for which every value with the same
/// members can stand.
pub(crate) fn alike(generation: &Generation, targets: &HashSet<Declared>, files: &[FileId], _: usize) -> Vec<Doubt> {
    let known = |target: &Declared| Some((generation.facts(target.file)?, target.get(generation)?));
    let own: Vec<_> = targets.iter().filter_map(known).filter(|(_, decl)| decl.flags.has(Flags::MEMBER)).collect();
    let Some((facts, decl)) = own.first() else { return Vec::new() };
    let name = facts.name(decl.name);
    let is_written = own.iter().any(|(_, decl)| decl.flags.has(Flags::SIGNATURE));
    let others = files.iter().filter_map(|file| Some((*file, generation.facts(*file)?))).flat_map(|(file, facts)| {
        let named = facts.uses.iter().filter(move |(_, each)| facts.name(each.name) == name);
        named.filter_map(move |(id, each)| match each.place {
            Place::Declaration(decl) => Some((Declared { file, decl }, id, facts.decls[decl].flags)),
            _ => None,
        })
    });
    let mut others = others.filter(|(other, _, flags)| flags.has(Flags::MEMBER) && !targets.contains(other));
    let tied = others.find(|(.., flags)| is_written || flags.has(Flags::SIGNATURE));
    tied.map(|(other, at, _)| Doubt { kind: DoubtKind::Alike, file: other.file, at: Some(at) }).into_iter().collect()
}

/// What the new name of something would mean elsewhere, or no longer mean.
pub(crate) fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    targets: &HashSet<Declared>,
    sites: &[Site],
    name: &str,
) -> Option<Doubt> {
    // Whoever writes `_Account__limit` means `__limit` of the class `Account`.
    let spells = || {
        let at = generation.facts(target.file)?.declaring_use(target.decl);
        python::behind_class(name).map(|_| Doubt { kind: DoubtKind::Captured, file: target.file, at })
    };
    let found = brought_along(generation, target, sites, name).or_else(|| mangled(generation, target)).or_else(spells);
    let found = found.or_else(|| apart(generation, targets, sites, name)).or_else(|| shown(generation, target, sites));
    let found = found.or_else(|| in_class_bodies(generation, targets, sites, Name::new(name)));
    let found = found.or_else(|| beside(generation, targets, sites));
    let is_unbound = |site: &&Site| {
        let Some(facts) = generation.facts(site.file) else { return false };
        let each = &facts.uses[site.at];
        let is_open = match each.lexical {
            Lexical::Free => true,
            Lexical::Among(among) => facts.among[among].is_open,
            _ => false,
        };
        is_open && each.place == Place::Bare
    };
    // Where nothing has bound the name yet, one of the language would answer in its place.
    let taken = || sites.iter().find(is_unbound).filter(|_| BUILTINS.contains(&Name::new(name)));
    found.or_else(|| taken().map(|site| Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) }))
}

/// A use for which a private name would be another one, because the class around the code decides which it is. And `_` is
/// no name in a pattern, so nothing can use it.
fn apart(generation: &Generation, targets: &HashSet<Declared>, sites: &[Site], name: &str) -> Option<Doubt> {
    let class_around = |file, scope| {
        let mut around = generation.facts(file)?.scopes_from(scope);
        Some((file, around.find(|(_, scope)| scope.kind == ScopeKind::Type)?.1.decl))
    };
    let of_use = |site: &Site| class_around(site.file, generation.facts(site.file)?.uses[site.at].scope);
    let mut own = targets.iter().map(|each| class_around(each.file, each.get(generation)?.scope));
    let first = own.next()?;
    let is_split = python::is_private(name) && own.any(|other| other != first);
    let is_use = |site: &Site| {
        let place = generation.facts(site.file).map(|facts| facts.uses[site.at].place);
        !matches!(place, Some(Place::Declaration(_)))
    };
    let is_apart =
        |site: &&Site| name == "_" && is_use(site) || python::is_private(name) && (is_split || of_use(site) != first);
    let site = sites.iter().find(is_apart)?;
    Some(Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) })
}

/// A use in `f"{name=}"`, which prints the name.
fn shown(generation: &Generation, target: Declared, sites: &[Site]) -> Option<Doubt> {
    let old = generation.facts(target.file)?.name(target.get(generation)?.name);
    sites.chunk_by(|one, other| one.file == other.file).find_map(|sites| {
        let (file, facts) = (sites[0].file, generation.facts(sites[0].file)?);
        let mut quotes = facts.quotes.iter().filter(|(name, _)| facts.name(*name) == old).map(|(_, span)| *span);
        let at = quotes.find(|span| sites.iter().any(|site| facts.uses[site.at].span == *span))?;
        Some(Doubt { kind: DoubtKind::Quoted(at), file, at: None })
    })
}

/// The same thing in the stub beside a source, or in the source beside a stub, declared there or taken from a third
/// module. A type checker reads only the stub, and the program only the source.
fn beside(generation: &Generation, targets: &HashSet<Declared>, sites: &[Site]) -> Option<Doubt> {
    let declared = targets.iter().filter_map(|each| {
        let (facts, decl) = (generation.facts(each.file)?, each.get(generation)?);
        Some((each.file, decl.container, facts.name(decl.name)))
    });
    // `from shared import name` hands the name on, and has the new one then.
    let handed_on: Vec<_> = sites
        .iter()
        .filter_map(|site| {
            let facts = generation.facts(site.file)?;
            let Place::Import(import) = facts.uses[site.at].place else { return None };
            let Import { scope, local_span, imported_span, .. } = facts.imports[import];
            let is_handed_on = scope == Builder::module_scope() && local_span == imported_span;
            is_handed_on.then(|| (site.file, ROOT_PATH, facts.name(facts.uses[site.at].name)))
        })
        .collect();
    let mut each: Vec<_> = declared.chain(handed_on.iter().copied()).collect();
    each.sort_by_key(|(file, ..)| *file);
    each.into_iter().find_map(|(file, container, name)| {
        let path = &generation.file(file).path;
        let other = path.strip_suffix(".pyi").map_or_else(|| format!("{path}i"), |stem| format!("{stem}.py"));
        let (file, _) = generation.reader().file_at(&other)?;
        let facts = generation.facts(file)?;
        let same = facts.declared_in(container, name).next();
        let brings = |import: &Import| {
            let is_it = import.local.is_some_and(|local| facts.name(local) == name);
            import.scope == Builder::module_scope() && (is_it || import.kind == ImportKind::Star)
        };
        let is_taken = || container == ROOT_PATH && facts.imports.iter().any(|(_, import)| brings(import));
        let is_along = || handed_on.iter().any(|(along, ..)| *along == file);
        let inherits = || container != ROOT_PATH && generation.has_member(file, container, name);
        let is_there = same.is_some() || is_taken() && !is_along() || inherits();
        let at = same.and_then(|same| facts.declaring_use(same));
        is_there.then_some(Doubt { kind: DoubtKind::Linked, file, at })
    })
}

/// What code directly in the body of a class means by a bare name, before it asks the file: the names of the class. No
/// function inside of it does that.
fn in_class_bodies(generation: &Generation, targets: &HashSet<Declared>, sites: &[Site], name: Name) -> Option<Doubt> {
    let body_around = |facts: &FileFacts, at: UseId| {
        let mut around = facts.scopes_from(facts.uses[at].scope).filter(|_| facts.uses[at].place == Place::Bare);
        // The head of a function is read where the function stands.
        let (body, _) = around.find(|(_, scope)| scope.kind != ScopeKind::Head)?;
        (facts.scopes[body].kind == ScopeKind::Type).then_some(body)
    };
    let captured = |file, at| Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) });
    let mut own: Vec<_> = targets.iter().collect();
    own.sort_unstable_by_key(|each| (each.file, each.decl.index()));
    for target in own {
        let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
        if decl.flags.has(Flags::MEMBER) && !decl.flags.has(Flags::OPTIONAL) {
            let at = uses_of(facts, name).find(|at| body_around(facts, *at) == Some(decl.scope));
            if let Some(at) = at {
                return captured(target.file, at);
            }
        }
    }
    sites.iter().find_map(|site| {
        let facts = generation.facts(site.file)?;
        let body = body_around(facts, site.at)?;
        let mut others = facts.declared_in(facts.scopes[body].container, name);
        let has_it = others.any(|other| !facts.decls[other].flags.has(Flags::OPTIONAL));
        if has_it {
            captured(site.file, site.at)
        } else {
            None
        }
    })
}

/// `account._Account__limit` has the name of the class in that of its member.
fn mangled(generation: &Generation, target: Declared) -> Option<Doubt> {
    let facts = generation.facts(target.file)?;
    let class = target.get(generation).filter(|decl| decl.kind == DeclKind::Class)?;
    let path = class.path;
    let class = facts.text(class.name).trim_start_matches('_').encode_utf16().count();
    let own = facts.decls.iter().filter(|(_, decl)| decl.container == path).map(|(_, decl)| decl.name);
    let mut own = own.filter(|name| python::is_private(facts.text(*name)));
    own.find_map(|name| {
        let (length, name) = (class + 1 + facts.text(name).encode_utf16().count(), facts.name(name));
        generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
            let there = generation.facts(file)?;
            let is_one = |each: &Use| (each.span.end - each.span.start) as usize == length;
            let at = there.uses.iter().find(|(_, each)| there.name(each.name) == name && is_one(each))?.0;
            Some(Doubt { kind: DoubtKind::SharedToken, file, at: Some(at) })
        })
    })
}

/// `import *` can bring the new name to a file that means something else by it, or leave it out because it is private.
fn brought_along(generation: &Generation, target: Declared, sites: &[Site], name: &str) -> Option<Doubt> {
    let decl = target.get(generation)?;
    if decl.scope != Builder::module_scope() || decl.flags.has(Flags::MEMBER) {
        return None;
    }
    let starred = sites.iter().find(|site| name.starts_with('_') && site.how == How::StarImport);
    if let Some(site) = starred {
        return Some(Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) });
    }
    let symbol = Symbol { file: target.file, stable: decl.stable };
    let (wanted, old) = (Name::new(name), generation.facts(target.file)?.name(decl.name));
    let mut modules = vec![target.file];
    let mut at = 0;
    while let Some(module) = modules.get(at).copied() {
        at += 1;
        for file in generation.mentions().of([About::Takes(module)]) {
            let (facts, leads) = (generation.facts(file)?, generation.imports(file)?);
            let leads_there = |id| leads.targets_of(id).any(|lead| lead == ImportTarget::File(module));
            let taken = || facts.imports.iter().filter(|(id, _)| leads_there(*id)).map(|(_, import)| import);
            let is_star = taken().any(|import| import.kind == ImportKind::Star);
            // `from module import name` gives the file the new name as well, which another star takes from there.
            let is_old = |name| facts.name(name) == old;
            let is_named = |import: &Import| matches!(import.kind, ImportKind::Named(name) if is_old(name));
            let is_kept = |import: &Import| is_named(import) && import.local.is_some_and(is_old);
            if !is_star && !taken().any(is_kept) || modules.contains(&file) {
                continue;
            }
            modules.push(file);
            let has = |name| has_name(file, facts, generation.reader(), name, symbol);
            if is_star && has(old).1 && has(wanted).0 {
                // The order of the imports decides which of the two others get.
                return Some(Doubt { kind: DoubtKind::Exported, file, at: None });
            }
            let own = facts.uses.iter().find(|(_, each)| is_star && facts.name(each.name) == wanted);
            if let Some((id, _)) = own {
                return Some(Doubt { kind: DoubtKind::Captured, file, at: Some(UseId::new(id.index())) });
            }
        }
    }
    None
}

/// A place that uses a module as a value from which others can take one of these names of some modules. Each module of
/// the family gives away all that it has.
pub(crate) fn held(generation: &Generation, own: &[FileId], names: &HashedSet<Name>) -> Option<Doubt> {
    let mentions = generation.mentions();
    let (mut ways, mut open) = (own.iter().copied().collect::<HashSet<_>>(), own.to_vec());
    while let Some(way) = open.pop() {
        for file in mentions.of([About::Takes(way)]) {
            let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { continue };
            count(Work::ClausesSeen, facts.imports.len());
            let is_taken = |kind| match kind {
                ImportKind::Star => true,
                ImportKind::Named(name) => names.contains(&facts.name(name)),
                _ => false,
            };
            let is_way = |target| target == ImportTarget::File(way);
            let taken = facts.imports.iter().filter(|(_, import)| is_taken(import.kind));
            for (_, import) in taken.filter(|(id, _)| leads.targets_of(*id).any(is_way)) {
                // In the body of a class, an import gives the class a member.
                if facts.scopes[import.scope].kind == ScopeKind::Type {
                    return Some(Doubt { kind: DoubtKind::HandedOn, file, at: None });
                }
                if ways.insert(file) {
                    open.push(file);
                }
            }
        }
    }
    let holding = mentions.of(ways.iter().map(|way| About::Holds(*way)));
    generation.resolve(&holding, 1);
    let found = holding.into_iter().find_map(|file| {
        let mut handed_on = generation.results(file)?.handed_on.iter();
        let is_way = |module: &Module| matches!(module, Module::File(file) if ways.contains(file));
        let (at, _) = handed_on.find(|(_, module)| is_way(module))?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(*at) })
    });
    found.or_else(|| loaded(generation, names))
}

/// A use of one of these names behind something unknown, or a string of the name, in a project that loads modules by what
/// they are called: `import_module(name).run()`. It can be any module.
fn loaded(generation: &Generation, names: &HashedSet<Name>) -> Option<Doubt> {
    let mentions = generation.mentions();
    if mentions.of(["__import__", "import_module"].map(|name| About::Name(Name::new(name)))).is_empty() {
        return None;
    }
    let files = mentions.of(names.iter().map(|name| About::Name(*name)));
    generation.resolve(&files, 1);
    files.into_iter().find_map(|file| {
        let (facts, results) = generation.facts(file).zip(generation.results(file))?;
        count(Work::UsesSeen, facts.uses.len());
        if let Some((_, at)) = facts.quotes.iter().find(|(name, _)| names.contains(&facts.name(*name))) {
            return Some(Doubt { kind: DoubtKind::Quoted(*at), file, at: None });
        }
        let named = facts.uses.iter().filter(|(_, each)| names.contains(&facts.name(each.name)));
        let mut behind_dot = named.filter(|(_, each)| matches!(each.place, Place::Member(_)));
        let (at, _) = behind_dot.find(|(id, _)| results.open(*id).is_some())?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(at) })
    })
}
