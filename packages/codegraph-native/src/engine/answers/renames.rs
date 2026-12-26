//! What stands against a new name for a declaration, also when the list of its uses is complete.
//!
//! A list says who spells the name. A rename is safe only if nothing else depends on it, and for that each kind of
//! declaration needs evidence of its own:
//!
//! | Declaration | Why every dependence is a use |
//! |---|---|
//! | inside a function or a block | nothing outside can name it |
//! | at the top of a file | others name it in imports, in exports and behind the object that holds it, which is the module or for a script `globalThis`, as long as that object itself is not used as a value |
//! | anything that the language or the platform can need by its name | `unproven` in the file of the family |

use std::collections::HashSet;

use super::members::importers;
use super::new_names::{conflicts, ways_by_name};
use super::references::{hands_on_loaded, ways_out, Doubt, DoubtKind, Site};
use super::Declared;
use crate::engine::facts::{Decl, Family, FileFacts, Flags, Meaning};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::Module;
use crate::engine::tables::FileId;

pub(super) fn obstacles(generation: &Generation, targets: &[Declared], threads: usize) -> Option<Doubt> {
    let known = |target: &Declared| Some((*target, generation.facts(target.file)?, target.get(generation)?));
    let mut named = targets.iter().filter_map(known);
    let own = named.clone().find_map(|(target, facts, _)| {
        let kind = (facts.rules().unproven)(generation, target)?;
        Some(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) })
    });
    let holder = |(target, facts, decl): (Declared, &FileFacts, &Decl)| {
        let is_value = facts.rules().has_module_values && decl.meaning.overlaps(Meaning::VALUE);
        if !is_value || decl.flags.has(Flags::MEMBER) {
            return None;
        }
        let holder = if is_global(facts, decl) { Module::Globals } else { Module::File(target.file) };
        let is_held = holder == Module::Globals || decl.flags.has(Flags::EXPORTED);
        is_held.then_some((holder, facts.language.family()))
    };
    own.or_else(|| {
        let (holder, family) = named.find_map(holder)?;
        handed_on(generation, holder, family, threads)
    })
}

/// Why a new name is invalid at one of the uses, means something there already, or hides the declaration from it.
/// `is_taken` says that a type around the members has the name.
pub(super) fn new_name_obstacles(
    generation: &Generation,
    target: Declared,
    targets: &HashSet<Declared>,
    sites: &[Site],
    new_name: &str,
    is_taken: bool,
) -> Vec<Doubt> {
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return Vec::new() };
    let names = (facts.name(decl.name), Name::new(new_name));
    let mut found = conflicts(generation, targets, sites, names, is_taken);
    found.extend(facts.rules().new_name_obstacle.and_then(|rule| rule(generation, targets, sites, new_name)));
    if facts.rules().is_shown.is_some_and(|is_shown| decl.flags.has(Flags::EXPORTED) && !is_shown(new_name)) {
        let unit = generation.unit(target.file);
        let outside = sites.iter().find(|site| generation.unit(site.file) != unit);
        found.extend(outside.map(|site| Doubt { kind: DoubtKind::Hidden, file: site.file, at: Some(site.at) }));
    }
    found
}

/// Whether a script declares it for every file.
pub(super) fn is_global(facts: &FileFacts, decl: &Decl) -> bool {
    !facts.is_module && !decl.flags.has(Flags::LOCAL)
}

/// A place that uses as a value what holds the names of `holder`: the object itself, or a module that passes them on.
fn handed_on(generation: &Generation, holder: Module, family: Family, threads: usize) -> Option<Doubt> {
    if let Module::File(module) = holder {
        let ways = ways_out(generation, &[module], About::PassesOn);
        return modules_as_values(generation, &ways, &named_by(generation, &ways), threads);
    }
    let mut files = generation.mentions().of(family.rules().global_objects.iter().map(|name| About::Name(*name)));
    files.retain(|file| generation.facts(*file).is_some_and(|facts| facts.language.family() == family));
    generation.resolve(&files, threads);
    first_value(generation, files, |module| *module == holder)
}

/// Modules in which one of these modules has a name: `export * as module from`, and whatever passes that name on.
fn named_by(generation: &Generation, ways: &HashSet<FileId>) -> HashSet<FileId> {
    let handing_out = generation.mentions().of(ways.iter().map(|way| About::HandsOut(*way)));
    ways_out(generation, &handing_out, About::PassesOn)
}

/// The first place that uses one of these modules as a value, by a name of its own or by one from the given modules.
fn modules_as_values(
    generation: &Generation,
    ways: &HashSet<FileId>,
    named_by: &HashSet<FileId>,
    threads: usize,
) -> Option<Doubt> {
    let held = ways.iter().flat_map(|way| [About::Holds(*way), About::HandsOut(*way)]);
    let files = generation.mentions().of(held.chain(named_by.iter().map(|module| About::Takes(*module))));
    generation.resolve(&files, threads);
    first_value(generation, files, |module| matches!(module, Module::File(file) if ways.contains(file)))
}

fn first_value(generation: &Generation, files: Vec<FileId>, is_held: impl Fn(&Module) -> bool) -> Option<Doubt> {
    files.into_iter().find_map(|file| {
        let mut handed_on = generation.results(file)?.handed_on.iter();
        let (at, _) = handed_on.find(|(_, module)| is_held(module))?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(*at) })
    })
}

/// The files that can get a module which code loads without saying which one, as `import(path)` does: they load it, take
/// something from a file that does, or declare what such a file uses.
pub(super) fn near_open_loads(generation: &Generation, family: Family) -> HashSet<FileId> {
    let loading = generation.mentions().of([About::LoadsAny(family)]);
    let mut near: HashSet<_> = loading.iter().copied().collect();
    for file in loading {
        near.extend(importers(generation, file));
        let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { continue };
        near.extend(
            facts.uses.iter().flat_map(|(id, _)| Declared::all(generation, file, results, id)).map(|used| used.file),
        );
    }
    near
}

/// Whether a value that nobody follows can be a module from which others take a declaration by this name. Some code has to
/// use such a module as a value.
pub(super) fn can_be_in_a_value(
    generation: &Generation,
    targets: &HashSet<Declared>,
    name: Name,
    threads: usize,
) -> bool {
    let ways = ways_by_name(generation, targets, name);
    let named_by = named_by(generation, &ways);
    let is_loaded = |module: &FileId| {
        let mut loading = generation.mentions().of([About::Loads(*module)]).into_iter();
        loading.any(|file| hands_on_loaded(generation, file, *module))
    };
    ways.iter().chain(&named_by).any(is_loaded) || modules_as_values(generation, &ways, &named_by, threads).is_some()
}
