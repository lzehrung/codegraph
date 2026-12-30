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

use super::new_names::conflicts;
use super::references::{spellings, ways_out, Doubt, DoubtKind, Site};
use super::Declared;
use crate::engine::facts::{Builder, Decl, FileFacts, Flags, Meaning, ScopeKind, EXPORTS_PATH};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::HashedSet;
use crate::engine::resolve::Module;
use crate::engine::tables::{Given, Modules};

pub(super) fn obstacles(generation: &Generation, targets: &[Declared], threads: usize) -> Option<Doubt> {
    let known = |target: &Declared| Some((*target, generation.facts(target.file)?, target.get(generation)?));
    let mut named = targets.iter().filter_map(known);
    let own = named.clone().find_map(|(target, facts, decl)| {
        let kind = (facts.rules().unproven)(generation, facts, decl)?;
        Some(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) })
    });
    let holder = |(target, facts, decl): (Declared, &FileFacts, &Decl)| {
        let is_value = facts.rules().global_objects.is_some() && decl.meaning.overlaps(Meaning::VALUE);
        if !is_value || decl.flags.has(Flags::MEMBER) && decl.container != EXPORTS_PATH {
            return None;
        }
        let holder = if is_global(facts, decl) { Module::Globals } else { Module::File(target.file) };
        let is_held = holder == Module::Globals || is_public(generation, target);
        is_held.then_some((holder, target))
    };
    own.or_else(|| {
        let (holder, target) = named.find_map(holder)?;
        let held = generation.facts(target.file)?.rules().held;
        let Some((held, Module::File(file))) = held.map(|held| (held, holder)) else {
            return handed_on(generation, holder, target, threads);
        };
        let own = targets.iter().filter_map(known).map(|(_, facts, decl)| facts.name(decl.name));
        let (mut names, mut public) = (own.collect::<HashedSet<_>>(), HashedSet::default());
        for name in names.clone() {
            spellings(generation, name, vec![file], &mut names, &mut public);
        }
        held(generation, &[file], &names)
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
    let names = (facts.name(decl.name), facts.known_as(target.decl, new_name));
    let mut found = conflicts(generation, targets, sites, names, is_taken);
    found.extend((facts.rules().new_name_obstacle)(generation, target, targets, sites, new_name));
    found
}

/// Whether its module gives a declaration to others by the name that it has inside. `module.exports = name` gives it
/// away without one, and in `exports.name = name` that is a property, which stays.
pub(super) fn is_public(generation: &Generation, target: Declared) -> bool {
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return false };
    let (passes, name) = (generation.passes(target.file), facts.name(decl.name));
    // Whoever has a namespace goes on to its names without a clause.
    let has_clauses = facts.rules().exported.is_some();
    let is_in_namespace = facts.scopes[decl.scope].kind == ScopeKind::Namespace;
    let is_given = || is_in_namespace || !has_clauses || passes.clause(name).is_some() && !passes.keeps(name);
    decl.flags.has(Flags::EXPORTED) && is_given()
}

/// Whether a script declares it for every file.
pub(super) fn is_global(facts: &FileFacts, decl: &Decl) -> bool {
    !facts.is_module && !decl.flags.has(Flags::LOCAL)
}

/// A place that uses as a value what holds the names of `holder`: the object itself, or a module that passes them on.
fn handed_on(generation: &Generation, holder: Module, target: Declared, threads: usize) -> Option<Doubt> {
    let (facts, decl) = generation.facts(target.file).zip(target.get(generation))?;
    let (family, name) = (facts.language.family(), facts.name(decl.name));
    let mentions = generation.mentions();
    let ways = match holder {
        Module::File(module) => ways_out(generation, &[module], About::PassesOn),
        _ => Default::default(),
    };
    let files = if holder == Module::Globals {
        let names = family.rules().global_objects.into_iter().flat_map(|names| names.iter());
        let mut files = mentions.of(names.map(|name| About::Name(*name)));
        files.retain(|file| generation.facts(*file).is_some_and(|facts| facts.language.family() == family));
        files
    } else {
        // Whoever takes names from a module that gives one of the ways a name can have that way by it.
        let handing_out = mentions.of(ways.iter().map(|way| About::HandsOut(*way)));
        let given = ways_out(generation, &handing_out, About::PassesOn);
        let held = ways.iter().flat_map(|way| [About::Holds(*way), About::HandsOut(*way), About::Loads(*way)]);
        mentions.of(held.chain(given.into_iter().map(About::Takes)))
    };
    generation.resolve(&files, threads);
    // A clause on the way can give another name. What a namespace declares comes with it.
    let is_inside = decl.scope != Builder::module_scope() && decl.container != EXPORTS_PATH;
    let follows = |module| generation.passed().follows(generation, Given { module, name }, &[target.file]);
    let is_held = |module: &Module| match *module {
        Module::File(file) => ways.contains(&file) && (is_inside || follows(file) == Some(true)),
        other => other == holder,
    };
    files.into_iter().find_map(|file| {
        let mut handed_on = generation.results(file)?.handed_on.iter();
        let (at, _) = handed_on.find(|(_, module)| is_held(module))?;
        Some(Doubt { kind: DoubtKind::HandedOn, file, at: Some(*at) })
    })
}
