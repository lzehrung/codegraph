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

use super::references::{ways_out, Doubt, DoubtKind, Site};
use super::Declared;
use crate::engine::facts::{Decl, Family, FileFacts, Flags, Meaning, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::resolve::Module;
use crate::engine::tables::FileId;

pub(super) fn obstacles(generation: &Generation, targets: &[Declared], threads: usize) -> Option<Doubt> {
    let known = |target: &Declared| Some((*target, generation.facts(target.file)?, target.get(generation)?));
    let mut named = targets.iter().filter_map(known);
    let own = named.clone().find_map(|(target, facts, decl)| {
        let kind = (facts.rules().unproven)(facts, decl)?;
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

/// Whether the proposed spelling is invalid here or makes the declaration unavailable to one of its uses.
pub(super) fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    sites: &[Site],
    new_name: &str,
    mentions: &[(FileId, UseId)],
) -> Option<Doubt> {
    let facts = generation.facts(target.file)?;
    let obstacle = facts.rules().new_name_obstacle.and_then(|rule| rule(generation, target, sites, new_name, mentions));
    if let Some(doubt) = obstacle {
        return Some(doubt);
    }
    let is_shown = facts.rules().is_shown?;
    if !target.get(generation)?.flags.has(Flags::EXPORTED) || is_shown(new_name) {
        return None;
    }
    let unit = generation.unit(target.file);
    let outside = sites.iter().find(|site| generation.unit(site.file) != unit)?;
    Some(Doubt { kind: DoubtKind::Hidden, file: outside.file, at: Some(outside.at) })
}

/// Whether a script declares it for every file.
pub(super) fn is_global(facts: &FileFacts, decl: &Decl) -> bool {
    !facts.is_module && !decl.flags.has(Flags::LOCAL)
}

/// A place that uses as a value what holds the names of `holder`: the object itself, or a module that passes them on.
fn handed_on(generation: &Generation, holder: Module, family: Family, threads: usize) -> Option<Doubt> {
    let mentions = generation.mentions();
    let ways = match holder {
        Module::File(module) => ways_out(generation, &[module], About::PassesOn),
        _ => Default::default(),
    };
    let files = if holder == Module::Globals {
        let mut files = mentions.of(family.rules().global_objects.iter().map(|name| About::Name(*name)));
        files.retain(|file| generation.facts(*file).is_some_and(|facts| facts.language.family() == family));
        files
    } else {
        // Whoever takes names from a module that gives one of the ways a name can have that way by it.
        let handing_out = mentions.of(ways.iter().map(|way| About::HandsOut(*way)));
        let given = ways_out(generation, &handing_out, About::PassesOn);
        let held = ways.iter().flat_map(|way| [About::Holds(*way), About::HandsOut(*way)]);
        mentions.of(held.chain(given.into_iter().map(About::Takes)))
    };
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
