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
use crate::engine::facts::cpp::{is_loud, MACROS, MODULES};
use crate::engine::facts::flags::cpp as marks;
use crate::engine::facts::{name_in, of_values, path_of, ROOT_PATH, Decl, DeclId, DeclKind, FileFacts, Flags, Import, Language, Lexical, Place, ScopeKind, Term, Usage, Use, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedMap, Name};
use crate::engine::resolve::cpp::STANDARD;
use crate::engine::resolve::{ImportTarget, Resolution};

/// Functions that the program starts with.
const FIXED: &str = "main wmain WinMain wWinMain DllMain LLVMFuzzerTestOneInput LLVMFuzzerInitialize";

/// Functions that the library or a `for` over a value of C++ finds by the type of what they are given.
const OF_TYPES: &str = "begin end swap get hash_value tag_invoke";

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

/// Those of them that it calls without an argument.
const WITHOUT_ARGUMENTS: &str = "await_ready await_resume back begin c_str capacity cbegin cend clear data empty end final_suspend first front \
    get_return_object initial_suspend lock max min pop_back pop_front rbegin release rend second size top try_lock unlock what";

/// What the language or somebody outside needs by its name.
pub(crate) fn unproven(generation: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let text = facts.text(decl.name);
    let is_one_of = |names: &str| names.split_whitespace().any(|name| name == text);
    let (is_local, is_cpp) = (decl.flags.has(Flags::LOCAL), facts.language == Language::Cpp);
    match () {
        _ if decl.kind == DeclKind::Namespace => None,
        // What builds the program asks for a module by its name.
        _ if decl.container == MODULES => Some(DoubtKind::Fixed),
        _ if marks::picky(decl.flags) && decl.kind == DeclKind::Variable => Some(DoubtKind::Generated),
        _ if text.starts_with("operator") || text.starts_with('~') => Some(DoubtKind::Fixed),
        // `namespace std { template <> struct hash<Row> {}; }`
        _ if decl.container == of_values(path_of(ROOT_PATH, Name::new("std"))) => Some(DoubtKind::Outside),
        _ if is_local => None,
        // A build or a header from outside can have the macro, and the text asks for it: `#ifndef KIT_SIZE`.
        _ if decl.container == MACROS && is_asked_for(facts, decl) => Some(DoubtKind::Configured),
        _ if decl.container == MACROS && decl.flags.has(Flags::VARIANT) => None,
        // Nobody looks for a value of the object itself: `row.size` with `int size;` is only what the code writes.
        _ if decl.kind == DeclKind::Variable && !decl.flags.has(Flags::STATIC) && decl.flags.has(Flags::MEMBER) => None,
        // `first(3)` is not what `first()` asks for.
        _ if decl.flags.has(Flags::MEMBER) && is_one_of(OF_MEMBERS) && !(is_given(facts, decl) && is_one_of(WITHOUT_ARGUMENTS)) => {
            Some(DoubtKind::Framework)
        }
        _ if !is_type(decl.kind) && !decl.flags.has(Flags::MEMBER) && (is_one_of(FIXED) || is_cpp && is_one_of(OF_TYPES)) => Some(DoubtKind::Framework),
        // `typename Box<T>::held` is the member of whichever of these templates takes the type.
        _ if decl.flags.has(Flags::MEMBER) && has_special(generation, facts, decl) => Some(DoubtKind::Linked),
        // The arms of an `#if` can each have one, and a build that nobody reads another one still.
        _ if marks::chosen(decl.flags) && !marks::internal(decl.flags) => Some(DoubtKind::Linked),
        _ => None,
    }
}

/// Whether nobody can call a function without an argument.
fn is_given(facts: &FileFacts, decl: &Decl) -> bool {
    decl.signature.is_some_and(|own| !facts.signatures[own].takes(0))
}

/// Whether a directive names a macro before the file defines it.
fn is_asked_for(facts: &FileFacts, decl: &Decl) -> bool {
    let all = facts.decls.iter().filter(|(_, each)| each.container == MACROS && each.name == decl.name);
    let first = all.map(|(_, each)| each.span.start).min();
    let is_directive = |each: &Use| matches!(each.place, Place::Member(of) if facts.terms[of] == Term::Space(MACROS));
    facts.uses.iter().any(|(_, each)| each.name == decl.name && Some(each.span.start) < first && is_directive(each))
}

/// Whether a namespace can have a part that no file shows: one that a macro opens, or one of a library whose header a file
/// with the name includes. The headers of the language itself open no other one than `std`.
fn has_far_part(generation: &Generation, name: Name) -> bool {
    let of_language = |from: &str| from.starts_with('<') && (!from.contains(['.', '/']) || STANDARD.contains(&Name::new(from.trim_matches(['<', '>']))));
    name == Name::new("std") || generation.mentions().of([About::Name(name)]).into_iter().any(|file| {
        let Some((facts, leads)) = generation.facts(file).zip(generation.imports(file)) else { return true };
        let is_lost = |(id, import): (_, &Import)| !of_language(&import.from) && !leads.targets_of(id).any(|target| matches!(target, ImportTarget::File(_)));
        let is_of_macro = |decl: &Decl| decl.kind == DeclKind::Namespace && marks::unusual(decl.flags) && facts.name(decl.name) == name;
        facts.imports.iter().any(is_lost) || facts.decls.iter().any(|(_, decl)| is_of_macro(decl))
    })
}

/// Whether the class around a member is one of several templates of a name: `template <class T> struct Box<T *> {}`.
fn has_special(generation: &Generation, facts: &FileFacts, member: &Decl) -> bool {
    let Some(class) = facts.scopes[member.scope].decl.map(|class| facts.name(facts.decls[class].name)) else { return false };
    let files = generation.mentions().of([About::Name(class)]);
    files.into_iter().filter_map(|file| generation.facts(file)).any(|facts| {
        facts.decls.iter().any(|(_, decl)| is_type(decl.kind) && marks::special(decl.flags) && facts.name(decl.name) == class)
    })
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
    if own.kind == DeclKind::Namespace && !own.flags.has(Flags::ALIAS) && has_far_part(generation, name) {
        found.obstacles.push(Doubt { kind: DoubtKind::Linked, file: targets[0].file, at: facts.declaring_use(targets[0].decl) });
    }
    // No static function takes the place of another one.
    let is_static = own.kind == DeclKind::Function && targets.iter().filter_map(known).any(|(_, decl)| decl.flags.has(Flags::STATIC));
    found.obstacles.retain(|each| !is_static || each.kind != DoubtKind::Outside);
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

/// Whether a macro of this name makes a string of something that it is given, or hands it on to one that does.
fn spells(generation: &Generation, name: Name, known: &mut HashedMap<Name, bool>) -> bool {
    if let Some(known) = known.get(&name) {
        return *known;
    }
    known.insert(name, false);
    let files = generation.mentions().of([About::Name(name)]);
    let is_it = files.into_iter().filter_map(|file| generation.facts(file)).any(|facts| {
        let own = facts.decls.iter().filter(|(_, decl)| decl.container == MACROS && facts.name(decl.name) == name);
        let params = own.filter_map(|(_, decl)| decl.signature).flat_map(|own| facts.list(facts.signatures[own].params));
        let does = params.filter_map(|param| if let Term::OneOf(all) = facts.terms[*param] { Some(facts.list(all)) } else { None });
        let mut does = does.flatten();
        does.any(|each| match facts.terms[*each] {
            Term::Literal(_) => true,
            Term::Element { of, .. } => name_in(facts, of).is_some_and(|id| spells(generation, facts.name(facts.uses[id].name), known)),
            _ => false,
        })
    });
    known.insert(name, is_it);
    is_it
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
    let mut spelling = HashedMap::default();
    let exposed = |file, at| Some(Doubt { kind: DoubtKind::Generated, file, at: Some(at) });
    // A macro that gets the name outside of a call can make another one of it.
    let given = sites.iter().find(|site| generation.facts(site.file).is_some_and(|facts| facts.uses[site.at].usage == Usage::Perhaps));
    if let Some(given) = given {
        return exposed(given.file, given.at);
    }
    // `#name` makes a string of it, which the program can look at.
    let mut has_spelled = |site: &&Site| generation.facts(site.file).is_some_and(|facts| {
        let uses = facts.uses.as_slice();
        // What a macro is given has a scope, directly behind the name. Names in small letters are seldom macros, so those
        // count for the whole file.
        let before = |at: u32| uses.partition_point(|each| each.span.start < at).checked_sub(1).map(|at| &uses[at]);
        let around = facts.scopes_from(uses[site.at.index()].scope).filter(|(_, scope)| scope.kind == ScopeKind::Block);
        let near = around.filter_map(|(_, scope)| before(scope.span.start));
        let is_small = |each: &&Use| each.place == Place::Bare && !is_loud(facts.text(each.name));
        let mut calls = near.chain(uses.iter().filter(is_small)).filter(|each| matches!(each.usage, Usage::Call(_)));
        calls.any(|each| spells(generation, facts.name(each.name), &mut spelling))
    });
    if let Some(site) = sites.iter().find(&mut has_spelled) {
        return exposed(site.file, site.at);
    }
    // `show(value)` in a template means another `show` for a value of another namespace.
    let is_free = own.kind == DeclKind::Function && !own.flags.has(Flags::MEMBER);
    let is_open = |site: &&Site| generation.facts(site.file).is_some_and(|facts| {
        let each = &facts.uses[site.at];
        each.place == Place::Bare && matches!(each.usage, Usage::Call(count) if count != Some(0))
            && facts.scopes_from(each.scope).any(|(_, scope)| scope.kind == ScopeKind::Head)
    });
    if let Some(site) = sites.iter().filter(|_| is_free).find(is_open) {
        let is_other = |decl: &Decl| decl.kind == DeclKind::Function && decl.container != own.container && !decl.flags.has(Flags::LOCAL);
        let named = generation.mentions().of([About::Name(facts.name(own.name))]);
        let has_other = |facts: &FileFacts| facts.decls.iter().any(|(_, decl)| facts.text(decl.name) == old && is_other(decl));
        if named.into_iter().filter_map(|file| generation.facts(file)).any(|facts| has_other(facts)) {
            return Some(Doubt { kind: DoubtKind::Alike, file: site.file, at: Some(site.at) });
        }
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
