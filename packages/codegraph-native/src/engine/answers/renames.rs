//! What stands against a new name for a declaration, also when the list of its uses is complete.
//!
//! A list says who spells the name. A rename is safe only if nothing else depends on it, and for that each kind of
//! declaration needs evidence of its own:
//!
//! | Declaration | Why every dependence is a use |
//! |---|---|
//! | inside a function or a block | nothing outside can name it |
//! | at the top of a file | others name it in imports, in exports and behind the object that holds it, which is the module or for a script `globalThis`, as long as that object itself is not used as a value |
//! | `#name` in a class | no key can stand for it |
//! | any other ECMAScript member | none: `keyof`, `Pick`, `object[key]`, mapped types and each assignment to another type can depend on the name without spelling it, and `object[key]` reaches a `private` one from everywhere |
//! | in Go | no form works out a name, but a method can be there for an interface of another module, which nobody here knows |

use super::references::{ways_out, Doubt, DoubtKind, Site};
use super::Declared;
use crate::engine::facts::{is_exported, Decl, DeclId, DeclKind, Family, FileFacts, Flags, Meaning, ScopeKind};
use crate::engine::generation::Generation;
use crate::engine::resolve::{is_global_object, ImportTarget, Module};
use crate::engine::tables::FileId;

pub(super) fn obstacles(generation: &Generation, targets: &[Declared], threads: usize) -> Option<Doubt> {
    let known = |target: &Declared| Some((*target, generation.facts(target.file)?, target.get(generation)?));
    let mut named = targets.iter().filter_map(known);
    let own = named.clone().find_map(|(target, facts, decl)| {
        Some(Doubt { kind: unproven(facts, decl)?, file: target.file, at: facts.declaring_use(target.decl) })
    });
    let holder = |(target, facts, decl): (Declared, &FileFacts, &Decl)| {
        let is_value = facts.language.family() == Family::Ecma && decl.meaning.overlaps(Meaning::VALUE);
        if !is_value || decl.flags.has(Flags::MEMBER) {
            return None;
        }
        if is_global(facts, decl) {
            return Some(Module::Globals);
        }
        decl.flags.has(Flags::EXPORTED).then_some(Module::File(target.file))
    };
    own.or_else(|| handed_on(generation, named.find_map(holder)?, threads))
}

/// The first use that would lose a Go declaration under a new name, because other packages only see names that start with
/// a capital letter.
pub(crate) fn hidden(generation: &Generation, target: Declared, sites: &[Site], new_name: &str) -> Option<Doubt> {
    let is_go = generation.facts(target.file)?.language.family() == Family::Go;
    if !is_go || !target.get(generation)?.flags.has(Flags::EXPORTED) || is_exported(new_name) {
        return None;
    }
    let unit = generation.unit(target.file);
    let outside = sites.iter().find(|site| generation.unit(site.file) != unit)?;
    Some(Doubt { kind: DoubtKind::Hidden, file: outside.file, at: Some(outside.at) })
}

/// Why nothing proves that the uses are all that depends on the name, or nothing if something does.
fn unproven(facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let name = facts.text(decl.name);
    let scope = &facts.scopes[decl.scope];
    let is_member = decl.flags.has(Flags::MEMBER);
    if facts.language.family() == Family::Go {
        let is_main = name == "main" && facts.package.is_some_and(|package| facts.text(package) == "main");
        let is_started = decl.kind == DeclKind::Function && !is_member && (is_main || name == "init");
        return is_started.then_some(DoubtKind::Fixed);
    }
    // The compiler takes the types of elements from the namespace `JSX`, and elements call `React` by default.
    let is_jsx = |decl: &Decl| decl.kind == DeclKind::Namespace && facts.text(decl.name) == "JSX";
    let is_in_jsx = |around: DeclId| is_jsx(&facts.decls[around]);
    let is_constructor = decl.flags.has(Flags::METHOD) && name == "constructor";
    let is_react = name == "React" && !is_member && !decl.flags.has(Flags::LOCAL);
    if is_constructor || is_react || is_jsx(decl) || scope.decl.is_some_and(is_in_jsx) {
        return Some(DoubtKind::Fixed);
    }
    let is_of_namespace = scope.kind == ScopeKind::Namespace && decl.meaning.overlaps(Meaning::VALUE);
    if is_of_namespace || is_member && !name.starts_with('#') {
        return Some(DoubtKind::Member);
    }
    // The platform can declare more of a global type, `interface Window {}` for example.
    let is_mergeable = matches!(decl.kind, DeclKind::Interface | DeclKind::Namespace);
    (is_mergeable && is_global(facts, decl)).then_some(DoubtKind::Linked)
}

fn is_global(facts: &FileFacts, decl: &Decl) -> bool {
    !facts.is_module && !decl.flags.has(Flags::LOCAL)
}

/// A place that uses as a value what holds the names of `holder`: the object itself, or a module that passes them on.
fn handed_on(generation: &Generation, holder: Module, threads: usize) -> Option<Doubt> {
    let ways = match holder {
        Module::File(module) => ways_out(generation, module, |_| true),
        _ => Default::default(),
    };
    let is_way = |target: &ImportTarget| matches!(target, ImportTarget::File(file) if ways.contains(file));
    let can_hold = |file: &FileId| match holder {
        Module::File(_) => generation.imports(*file).is_some_and(|leads| {
            leads.targets.iter().any(is_way) || leads.other_targets.iter().any(|(_, target)| is_way(target))
        }),
        _ => generation.facts(*file).is_some_and(|facts| {
            let mut names = facts.names.iter();
            facts.language.family() == Family::Ecma && names.any(|(_, text)| is_global_object(text.name))
        }),
    };
    let files: Vec<_> = generation.listed().iter().copied().filter(can_hold).collect();
    generation.resolve(&files, threads);
    let is_held = |module: &Module| match module {
        Module::File(file) => ways.contains(file),
        other => *other == holder,
    };
    files.into_iter().find_map(|file| {
        let mut handed_on = generation.results(file)?.handed_on.iter();
        let (at, _) = handed_on.find(|(_, module)| is_held(module))?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(*at) })
    })
}
