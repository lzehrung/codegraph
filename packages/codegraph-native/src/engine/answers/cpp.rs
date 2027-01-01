//! Which C and C++ declarations are one thing. A class is announced in one file, a function declared in a header and given
//! its body somewhere else. Nothing but the name and the place of both says so, and many programs of a project can each have
//! one. What one file sees together is one thing.

use std::collections::HashMap;

use super::members::{of_token, Related};
use super::references::{Doubt, DoubtKind};
use super::{is_type, Declared};
use crate::engine::facts::cpp::MACROS;
use crate::engine::facts::flags::cpp as marks;
use crate::engine::facts::{Decl, DeclId, DeclKind, FileFacts, Flags, Place};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::resolve::cpp::{included, is_source};
use crate::engine::resolve::{Reason, Resolution};
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// The other declarations of the thing, in any file, and what can be one or can mean it although nothing says so.
pub(crate) fn parts(generation: &Generation, target: Declared) -> Related {
    let mut found = Related::default();
    let Some((facts, own)) = generation.facts(target.file).zip(target.get(generation)) else { return found };
    let (name, family) = (facts.name(own.name), facts.language.family());
    let doubt = |kind, at: Declared| {
        let declared = generation.facts(at.file).and_then(|facts| facts.declaring_use(at.decl));
        Doubt { kind, file: at.file, at: declared }
    };
    let mut files = generation.mentions().of([About::Name(name)]);
    let is_ours = |file: &FileId| generation.head(*file).is_some_and(|facts| facts.language.family() == family);
    files.retain(is_ours);
    let is_macro = own.container == MACROS;
    // `int Box::fill() {}` behind `using namespace kit;` is declared in each place that it can mean.
    let is_alias = |each: &Decl| each.flags.has(Flags::ALIAS);
    let at_token: Vec<_> = of_token(facts, target.decl).collect();
    let is_it = |(_, each): &(DeclId, &Decl)| at_token.iter().map(|own| &facts.decls[*own]).any(|own| {
        let is_one = each.path == own.path
            || [own, each].iter().all(|each| each.kind == DeclKind::Function) && (marks::plain(own.flags) || marks::plain(each.flags));
        each.container == own.container && is_type(each.kind) == is_type(own.kind) && is_alias(each) == is_alias(own) && is_one && !each.flags.has(Flags::LOCAL)
    });
    let mut all: Vec<(Declared, &Decl)> = Vec::new();
    for file in files.iter().copied().filter(|file| !is_macro || *file == target.file) {
        let Some(facts) = generation.facts(file) else { continue };
        count(Work::PartsCompared, facts.decls.len());
        let named = facts.decls.iter().filter(|(_, each)| facts.name(each.name) == name);
        all.extend(named.filter(&is_it).map(|(decl, each)| (Declared { file, decl }, each)));
    }
    if is_macro {
        // Each `#define` is one of its own, which counts up to the next.
        all.retain(|(each, _)| *each == target);
    }
    let groups = together(generation, &all, &files, own.kind == DeclKind::Namespace);
    let is_own = |each: &Declared| each.file == target.file && at_token.contains(&each.decl);
    let of_target: Vec<_> = all.iter().zip(&groups).filter(|((each, _), _)| is_own(each)).map(|(_, group)| *group).collect();
    let has_body = |group: usize| all.iter().zip(&groups).any(|((_, each), own)| *own == group && !marks::bodiless(each.flags));
    let mut bodies: Vec<_> = groups.iter().copied().filter(|group| has_body(*group)).collect();
    bodies.dedup();
    // Whoever gives a member its body has to see the class.
    let is_apart = own.flags.has(Flags::MEMBER) || marks::internal(own.flags);
    let is_linked = !is_type(own.kind) && bodies.len() < 2;
    for ((each, decl), group) in all.iter().zip(&groups).filter(|((each, _), _)| *each != target) {
        let can_be = !is_apart && !marks::internal(decl.flags);
        if of_target.contains(group) || can_be && is_linked {
            found.members.push(*each);
        } else if can_be && !(has_body(*group) && of_target.iter().any(|own| has_body(*own))) {
            found.doubts.push(doubt(DoubtKind::Linked, *each));
        }
    }
    // Two templates that only take some types can look alike.
    let is_body = |(each, decl): &&(Declared, &Decl)| each.file == target.file && decl.path == own.path && !marks::bodiless(decl.flags) && !marks::chosen(decl.flags);
    if own.kind == DeclKind::Function && all.iter().filter(is_body).count() > 1 {
        found.doubts.push(doubt(DoubtKind::OpenUse(Reason::SeveralMembers), target));
    }
    found.doubts.extend(files.into_iter().filter_map(|file| relying(generation, file, target, is_macro)));
    // A text that no grammar reads, which an `#include` puts where it can see the declaration.
    let is_kept = marks::internal(own.flags) && is_source(&generation.file(target.file).path);
    let taken = generation.mentions().of(generation.unlisted().iter().map(|file| About::Runs(*file)));
    let taker = taken.into_iter().find(|taker| if is_kept { *taker == target.file } else { is_ours(taker) });
    found.doubts.extend(taker.map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file, at: None }));
    found
}

/// The number of the thing that each of these declarations belongs to. Those of a namespace are all one.
fn together(generation: &Generation, all: &[(Declared, &Decl)], viewers: &[FileId], is_one: bool) -> Vec<usize> {
    let mut groups: Vec<usize> = all.iter().enumerate().map(|(at, _)| if is_one { 0 } else { at }).collect();
    let mut in_file: HashMap<FileId, Vec<usize>> = HashMap::new();
    for (at, (each, _)) in all.iter().enumerate() {
        in_file.entry(each.file).or_default().push(at);
    }
    let (reader, is_plain) = (generation.reader(), all.iter().any(|(_, each)| marks::plain(each.flags)));
    let place = |at: usize| (all[at].1.container, all[at].1.path * u64::from(!is_plain));
    let join = |groups: &mut Vec<usize>, file| {
        let seen: Vec<usize> = included(&reader, file, |files| files.iter().filter_map(|file| in_file.get(file)).flatten().copied().collect());
        for at in &seen {
            let (own, first) = (groups[*at], seen.iter().filter(|other| place(**other) == place(*at)).map(|other| groups[*other]).min());
            groups.iter_mut().filter(|group| **group == own).for_each(|group| *group = first.unwrap_or(own));
        }
    };
    // Most often the file with the body includes the other one.
    in_file.keys().for_each(|file| join(&mut groups, *file));
    for file in viewers {
        if groups.iter().all(|group| *group == groups[0]) {
            break;
        }
        join(&mut groups, *file);
    }
    groups
}

/// A use in a header that says nothing about the name, so that it means what stands before the `#include`.
fn relying(generation: &Generation, file: FileId, target: Declared, is_macro: bool) -> Option<Doubt> {
    let (facts, results) = generation.facts(file).zip(generation.results(file))?;
    let own = target.get(generation)?;
    let name = generation.facts(target.file)?.name(own.name);
    if file == target.file || own.flags.has(Flags::MEMBER) || is_source(&generation.file(file).path) {
        return None;
    }
    let is_open = |facts: &FileFacts, at| {
        let is_bare = matches!(facts.uses[at].place, Place::Bare) || is_macro && !matches!(facts.uses[at].place, Place::Declaration(_));
        let means = Declared::all(generation, file, results, at).any(|each| each == target);
        is_bare && !means && (is_macro || results.of(at) == Resolution::External)
    };
    let (at, _) = facts.uses.iter().find(|(at, each)| facts.name(each.name) == name && is_open(facts, *at))?;
    Some(Doubt { kind: DoubtKind::OpenUse(Reason::UnknownName), file, at: Some(at) })
}
