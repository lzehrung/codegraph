//! What stands against a new name in C and C++, and which declarations take one together.
//!
//! | Tie | What says so | A new name |
//! |---|---|---|
//! | a class, its constructors and its destructor | their names | reaches all of them |
//! | a member of one class and of those above or below it | the bases | reaches all of them, because one can take the place of the other |
//! | a class of a library stands above | the bases | is refused |
//! | the language, the library or a coroutine looks for the name | [`FIXED`], [`OF_MEMBERS`] | is refused |
//! | a macro declares the thing or makes longer names of it | the macro | is refused |
//! | a macro has the new name, or its body reads it | `#define` | is refused |
//! | something from outside has the new name where the declaration is seen | the use | is refused |

use std::collections::HashSet;

use super::members::{self, Related};
use super::new_names::uses_of;
use super::references::{Doubt, DoubtKind, Site};
use super::things::same;
use super::{is_type, Declared};
use crate::engine::facts::cpp::MACROS;
use crate::engine::facts::flags::cpp as marks;
use crate::engine::facts::{of_values, Decl, DeclId, DeclKind, FileFacts, Flags, Lexical, Place, Usage, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::Resolution;

/// Functions that the program starts with, or that the library and a `for` over a value look for beside its type.
const FIXED: &str = "main wmain WinMain wWinMain DllMain begin end swap get hash_value tag_invoke \
    LLVMFuzzerTestOneInput LLVMFuzzerInitialize";

/// Members that the library, a `for` over a value, a coroutine or `auto [first, second]` look for in any type.
const OF_MEMBERS: &str = "allocate await_ready await_resume await_suspend back begin c_str capacity cbegin cend char_type clear \
    compare_exchange_strong const_iterator const_pointer const_reference construct count data deallocate destroy \
    difference_type element_type empty end erase final_suspend find first front get get_deleter get_return_object hash \
    initial_suspend insert is_always_equal is_transparent iterator iterator_category iterator_concept key_type lock \
    lock_shared mapped_type max max_size min notify_all notify_one operator pointer pop_back pop_front promise_type \
    propagate_on_container_copy_assignment propagate_on_container_move_assignment propagate_on_container_swap push_back \
    push_front rbegin rebind reference release rend reserve reset resize result_type return_value return_void second \
    select_on_container_copy_construction size size_type swap test_and_set traits_type try_lock try_lock_for \
    try_lock_until type unhandled_exception unlock unlock_shared value value_compare value_type wait what yield_value";

/// What the language or somebody outside needs by its name.
pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let text = facts.text(decl.name);
    let is_one_of = |names: &str| names.split_whitespace().any(|name| name == text);
    let is_local = decl.flags.has(Flags::LOCAL);
    match () {
        // Every file can hold a part of it, and a macro or a library one that nobody here sees.
        _ if decl.kind == DeclKind::Namespace && !decl.flags.has(Flags::ALIAS) => Some(DoubtKind::Linked),
        _ if marks::picky(decl.flags) && decl.kind == DeclKind::Variable => Some(DoubtKind::Generated),
        _ if text.starts_with("operator") => Some(DoubtKind::Fixed),
        _ if is_local => None,
        _ if decl.flags.has(Flags::MEMBER) && is_one_of(OF_MEMBERS) => Some(DoubtKind::Framework),
        _ if !is_type(decl.kind) && !decl.flags.has(Flags::MEMBER) && is_one_of(FIXED) => Some(DoubtKind::Framework),
        // The arms of an `#if` can each have one, and a build that nobody reads another one still.
        _ if marks::chosen(decl.flags) => Some(DoubtKind::OpenUse(crate::engine::resolve::Reason::BuildVariants)),
        _ => None,
    }
}

/// The declarations that take a new name together with these.
pub(crate) fn related(generation: &Generation, targets: &[Declared], new_name: Option<Name>, threads: usize) -> Related {
    let known = |target: &Declared| Some((generation.facts(target.file)?, target.get(generation)?));
    let Some((facts, own)) = targets.first().and_then(known) else { return Related::default() };
    let name = facts.name(own.name);
    // The bases stand where the class has its body.
    let mut first: Vec<_> = targets.to_vec();
    first.sort_by_key(|target| target.get(generation).is_some_and(|decl| marks::outside(decl.flags)));
    let mut found = members::related(generation, &first, new_name, threads);
    let mut bodies = Related::default();
    for member in &found.members {
        let others = same(generation, *member);
        bodies.members.extend(others.members);
        bodies.doubts.extend(others.doubts);
    }
    found.members.extend(bodies.members);
    found.doubts.extend(bodies.doubts);
    // `template <> struct Box<int> {};` and the template that it belongs to have one name.
    let places: HashSet<_> = targets.iter().filter_map(known).map(|(_, decl)| (is_type(decl.kind), decl.container)).collect();
    let is_one = |(_, decl): &(DeclId, &Decl)| places.contains(&(is_type(decl.kind), decl.container)) && !decl.flags.has(Flags::LOCAL);
    let mut alike = Vec::new();
    for file in generation.mentions().of([About::Name(name)]) {
        let Some(facts) = generation.facts(file) else { continue };
        let named = facts.decls.iter().filter(|(_, decl)| facts.name(decl.name) == name).filter(&is_one);
        alike.extend(named.map(|(decl, own)| (Declared { file, decl }, marks::special(own.flags))));
    }
    if alike.iter().any(|(_, is_special)| *is_special) {
        found.members.extend(alike.into_iter().map(|(each, _)| each));
    }
    let classes: HashSet<_> = targets.iter().filter_map(known).filter(|(_, decl)| decl.kind == DeclKind::Class).map(|(_, decl)| of_values(decl.path)).collect();
    if !classes.is_empty() {
        for file in generation.mentions().of([About::Name(name)]) {
            let Some(facts) = generation.facts(file) else { continue };
            let is_it = |decl: &Decl| marks::constructor(decl.flags) && classes.contains(&of_values(decl.container)) && facts.name(decl.name) == name;
            found.members.extend(facts.decls.iter().filter(|(_, decl)| is_it(decl)).map(|(decl, _)| Declared { file, decl }));
        }
    }
    found.members.retain(|member| !targets.contains(member));
    found
}

/// A macro or something from outside that has the new name already.
pub(crate) fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    _: &HashSet<Declared>,
    sites: &[Site],
    name: &str,
) -> Option<Doubt> {
    let (name, own) = (Name::new(name), target.get(generation)?);
    let facts = generation.facts(target.file)?;
    let (family, old) = (facts.language.family(), facts.text(own.name));
    let exposed = |file, at| Some(Doubt { kind: DoubtKind::Generated, file, at: Some(at) });
    // A macro that gets the name outside of a call can make another one of it.
    let given = sites.iter().find(|site| generation.facts(site.file).is_some_and(|facts| facts.uses[site.at].usage == Usage::Perhaps));
    if let Some(given) = given {
        return exposed(given.file, given.at);
    }
    // `do_##name` makes `do_run`, and the body of a macro can read the variable of a function that uses it.
    let ends = old.char_indices().skip(1).flat_map(|(at, _)| [&old[..at], &old[at..]]);
    let parts: Vec<_> = ends.map(|part| Name::new(&format!("##{part}"))).chain(own.flags.has(Flags::LOCAL).then(|| Name::new(old))).collect();
    for file in generation.mentions().of(parts.iter().map(|part| About::Name(*part))) {
        let Some(facts) = generation.facts(file).filter(|facts| facts.language.family() == family) else { continue };
        let is_read = |id: &UseId| matches!(facts.uses[*id].place, Place::Hint(_)) && matches!(facts.uses[*id].lexical, Lexical::Free | Lexical::Unsure);
        if let Some(at) = parts.iter().find_map(|part| uses_of(facts, *part).find(is_read)) {
            return exposed(file, at);
        }
    }
    let is_met = |facts: &FileFacts, results: &crate::engine::resolve::FileResults, at: UseId| match facts.uses[at].place {
        // The body of a macro can read whatever stands where somebody uses it.
        Place::Hint(_) => true,
        Place::Declaration(decl) => facts.decls[decl].container == MACROS,
        _ => !own.flags.has(Flags::LOCAL) && results.of(at) == Resolution::External,
    };
    generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let (facts, results) = generation.facts(file).filter(|facts| facts.language.family() == family).zip(generation.results(file))?;
        let at = uses_of(facts, name).find(|at| is_met(facts, results, *at))?;
        Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
    })
}
