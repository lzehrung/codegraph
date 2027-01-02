//! Which C and C++ declarations are one thing. A class is announced in one file, a function declared in a header and given
//! its body somewhere else. Nothing but the name and the place of both says so, and many programs of a project can each have
//! one. What one file sees together is one thing.

use std::collections::{HashMap, HashSet};

use super::members::{of_token, Related};
use super::references::{Doubt, DoubtKind};
use super::{is_type, Declared};
use crate::engine::facts::cpp::{MACROS, MADE, MODULES};
use crate::engine::facts::flags::cpp as marks;
use crate::engine::facts::{Decl, DeclId, DeclKind, FileFacts, Flags, ImportKind, Meaning, Place, ROOT_PATH, ScopeKind, Usage, Use, UseId, of_values};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::cpp::{included, is_one_macro, is_source, usual_arm};
use crate::engine::resolve::{Reason, Resolution};
use crate::engine::tables::{FileId, Found, Reader, Symbol, ThingKey};
use crate::engine::work::{count, Work};

/// The other declarations of the thing, in any file, and what can be one or can mean it although nothing says so.
pub(crate) fn parts(generation: &Generation, target: Declared) -> Related {
    let mut found = Related::default();
    let Some((facts, own)) = generation.facts(target.file).zip(target.get(generation)) else { return found };
    let (name, family) = (facts.name(own.name), facts.language.family());
    if own.container == MODULES {
        return found;
    }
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
    // Behind something that the parser could not read, nothing is sure to stand where it seems to.
    let is_lost = |facts: &FileFacts, decl: &Decl| facts.errors.iter().any(|error| error.start < decl.span.start);
    let (is_own_lost, mut homes, mut strays) = (is_lost(facts, own), HashSet::new(), Vec::new());
    // The grammar can take the head of a function for a variable: `Row Box::fill(Shelf<Shelf<Row>> *by) {}`.
    let is_misread = |each: &Decl| {
        let is_apart = marks::outside(each.flags) || marks::outside(own.flags);
        is_apart && each.container == own.container && [each, own].iter().all(|each| matches!(each.kind, DeclKind::Function | DeclKind::Variable))
    };
    let mut all: Vec<(Declared, &Decl)> = Vec::new();
    for file in files.iter().copied().filter(|file| !is_macro || *file == target.file) {
        let Some(facts) = generation.facts(file) else { continue };
        count(Work::PartsCompared, facts.decls.len());
        let named: Vec<_> = facts.decls.iter().filter(|(_, each)| facts.name(each.name) == name).collect();
        // `int size(int);` or `extern int size;` in a function declares the one that other files have.
        let is_inner = |each: &Decl| each.kind == own.kind && each.flags.has(Flags::LOCAL) && !each.flags.has(Flags::MEMBER) && marks::bodiless(each.flags);
        let is_it_self = |decl: DeclId| (Declared { file, decl }) == target;
        let inner = named.iter().filter(|(decl, each)| !is_type(own.kind) && is_inner(each) && !is_it_self(*decl));
        found.doubts.extend(inner.map(|(decl, _)| doubt(DoubtKind::Linked, Declared { file, decl: *decl })));
        for (decl, each) in named {
            let at = Declared { file, decl };
            // `static int size(void) {}` is one of its file, also if a header of another `size` is included there.
            let is_kept = |file: FileId, each: &Decl| file != target.file && marks::internal(each.flags) && is_source(&generation.file(file).path);
            if is_kept(file, each) || file != target.file && marks::internal(own.flags) && is_source(&generation.file(target.file).path) {
                continue;
            }
            // `struct KIT_API Row;`, which is a variable if `KIT_API` is a class.
            if is_type(own.kind) && each.kind == DeclKind::Variable && marks::picky(each.flags) {
                found.doubts.push(doubt(DoubtKind::Linked, at));
            }
            // `void KIT_PRINT(int);` in a build without the macro.
            if marks::unusual(own.flags) && !is_macro && each.container == MACROS {
                found.doubts.push(doubt(DoubtKind::Linked, at));
            }
            if is_it(&(decl, each)) {
                all.push((at, each));
            } else if (each.kind == own.kind || is_misread(each)) && !each.flags.has(Flags::LOCAL) && !is_macro {
                strays.push((at, each, is_own_lost || is_lost(facts, each)));
            }
            if !marks::outside(each.flags) {
                homes.insert(each.path);
            }
        }
    }
    // `int Box::size;` whose class nobody finds belongs to some class with such a member, and so does a function whose
    // parameters are written in another way than in the class.
    let is_homeless = |each: &Decl| marks::outside(each.flags) && !homes.contains(&each.path);
    let is_member = own.flags.has(Flags::MEMBER);
    let stray = strays.iter().find(|(_, each, is_lost)| *is_lost || is_member && (is_homeless(own) || is_homeless(each)));
    found.doubts.extend(stray.map(|(at, ..)| doubt(DoubtKind::Linked, *at)));
    if is_macro {
        // Each `#define` is one of its own, which counts up to the next, unless each build reads one of them.
        let run = |each: &Decl| (each.flags, Some(each.visible_from));
        all.retain(|(at, each)| *at == target || is_one_macro(run(each), run(own)));
    }
    let groups = if is_macro || own.kind == DeclKind::Namespace { vec![0; all.len()] } else { together(generation, &all, &files) };
    let is_own = |each: &Declared| each.file == target.file && at_token.contains(&each.decl);
    let of_target: Vec<_> = all.iter().zip(&groups).filter(|((each, _), _)| is_own(each)).map(|(_, group)| *group).collect();
    // No file can see two classes of one name, so one of them is in a namespace that a macro opens: nothing says which.
    let is_home = |each: &Decl| !marks::outside(each.flags) && (each.flags.has(Flags::MEMBER) || is_type(each.kind) && !marks::bodiless(each.flags));
    let in_class: Vec<_> = all.iter().zip(&groups).filter(|((_, each), group)| of_target.contains(group) && is_home(each)).map(|((at, _), _)| *at).collect();
    let other = in_class.iter().find(|at| at.file != in_class[0].file);
    found.doubts.extend(other.map(|at| doubt(DoubtKind::Linked, *at)));
    let has_body = |group: usize| all.iter().zip(&groups).any(|((_, each), own)| *own == group && !marks::bodiless(each.flags));
    // `extern "C"` and a function of C++ with the same parameters are two.
    let is_plain = |group: usize| all.iter().zip(&groups).any(|((_, each), own)| *own == group && marks::plain(each.flags));
    // Each file with a body is a program of its own, whatever header they share.
    let bodies: HashSet<_> = all.iter().filter(|(_, each)| !marks::bodiless(each.flags)).map(|(each, _)| each.file).collect();
    // Whoever gives a member its body has to see the class.
    let is_apart = own.flags.has(Flags::MEMBER) || marks::internal(own.flags);
    let is_linked = !is_type(own.kind) && bodies.len() < 2;
    for ((each, decl), group) in all.iter().zip(&groups).filter(|((each, _), _)| *each != target) {
        let can_be = !is_apart && !marks::internal(decl.flags);
        if of_target.contains(group) || can_be && is_linked && is_plain(*group) == of_target.iter().any(|own| is_plain(*own)) {
            found.members.push(*each);
        } else if [target.file, each.file].into_iter().filter_map(|file| generation.facts(file)).any(has_lost_path) {
            found.doubts.push(doubt(DoubtKind::Linked, *each));
        } else if can_be && !(has_body(*group) && of_target.iter().any(|own| has_body(*own))) {
            found.doubts.push(doubt(DoubtKind::Linked, *each));
        }
    }
    // `int area(Width by);` and `int area(int by) {}` can be one function if a `typedef` stands between them.
    let count_of = |at: &Declared, each: &Decl| generation.facts(at.file).zip(each.signature).map(|(facts, own)| facts.signatures[own].params.range().len());
    let all_of_name = || all.iter().map(|(_, each)| *each).chain(strays.iter().map(|(_, each, _)| *each));
    let is_made = |path| all_of_name().any(|each| each.path == path && !marks::bodiless(each.flags));
    if own.kind == DeclKind::Function && !is_member && !strays.is_empty() {
        let (is_own_made, count) = (is_made(own.path), count_of(&target, own));
        let other = strays.iter().find(|(at, each, _)| each.container == own.container && count_of(at, each) == count && is_made(each.path) != is_own_made);
        found.doubts.extend(other.map(|(at, ..)| doubt(DoubtKind::Linked, *at)));
    }
    // Two templates that only take some types can look alike.
    let is_body = |(each, decl): &&(Declared, &Decl)| each.file == target.file && decl.path == own.path && !marks::bodiless(decl.flags) && !marks::chosen(decl.flags);
    if own.kind == DeclKind::Function && all.iter().filter(is_body).count() > 1 {
        found.doubts.push(doubt(DoubtKind::OpenUse(Reason::SeveralMembers), target));
    }
    found.doubts.extend(files.into_iter().filter_map(|file| overlooked(generation, file, target, is_macro)));
    // `import kit;` can mean this one as long as several files declare the module.
    let module = facts.package.filter(|_| ![Flags::PRIVATE, Flags::LOCAL].iter().any(|flag| own.flags.has(*flag)));
    let is_one_of = |name: &Name| generation.unit(target.file).is_some_and(|unit| generation.reader().in_package(unit, *name).nth(1).is_some());
    if let Some(name) = module.filter(|name| is_one_of(&facts.name(*name))) {
        let family = facts.language.family();
        let is_importer = |file: &&FileId| generation.facts(**file).filter(|other| other.language.family() == family).is_some_and(|other| {
            count(Work::PartsCompared, other.imports.len());
            other.imports.iter().any(|(_, import)| *import.from == *facts.text(name) && import.kind != ImportKind::Around)
        });
        let importers = generation.listed().iter().filter(is_importer);
        found.doubts.extend(importers.map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file: *file, at: None }));
    }
    // A text that no grammar reads, which an `#include` puts where it can see the declaration.
    let is_kept = marks::internal(own.flags) && is_source(&generation.file(target.file).path);
    let taken = generation.mentions().of(generation.unlisted().iter().map(|file| About::Runs(*file)));
    let taker = taken.into_iter().find(|taker| if is_kept { *taker == target.file } else { is_ours(taker) });
    found.doubts.extend(taker.map(|file| Doubt { kind: DoubtKind::UnresolvedImport, file, at: None }));
    found
}

/// The declarations that only say that there is something which this file has, such as the prototypes of a function with its
/// body here. If several programs have a body of it, those that this file sees and no other.
pub(crate) fn announcements(generation: &Generation, file: FileId) -> Vec<(Declared, Declared)> {
    let Some((facts, unit)) = generation.facts(file).zip(generation.unit(file)) else { return Vec::new() };
    let reader = generation.reader();
    // All of one name, each kind and each list of parameters apart.
    let mut known: HashMap<(u64, Name, bool), HashMap<ThingKey, Vec<Found>>> = HashMap::new();
    let mut joined = Vec::new();
    let mut macros: HashMap<(Name, Option<u32>), Vec<DeclId>> = HashMap::new();
    for (decl, own) in facts.decls.iter().filter(|(_, own)| own.container == MACROS && own.flags.has(Flags::VARIANT)) {
        macros.entry((facts.name(own.name), marks::undone(own.flags).then_some(own.visible_from))).or_default().push(decl);
    }
    for all in macros.into_values() {
        let usual = usual_arm(all.iter().map(|decl| facts.decls[*decl].flags));
        let one = Declared { file, decl: all[usual] };
        joined.extend(all.iter().filter(|decl| **decl != one.decl).map(|decl| (Declared { file, decl: *decl }, one)));
    }
    for (decl, own) in facts.decls.iter() {
        let is_other = own.container == MACROS || matches!(own.kind, DeclKind::Label | DeclKind::Namespace);
        if is_other || own.flags.has(Flags::LOCAL) || own.flags.has(Flags::ALIAS) || marks::bodiless(own.flags) {
            continue;
        }
        let (name, is_class) = (facts.name(own.name), is_type(own.kind));
        let all = known.entry((own.container, name, is_class)).or_insert_with(|| {
            let meaning = if is_class { Meaning::TYPE } else { Meaning::VALUE };
            let found = if own.container == ROOT_PATH {
                reader.names(unit, meaning, name).found
            } else {
                reader.members(ThingKey::new(unit, file, of_values(own.container)), meaning, name).found
            };
            // In C the parameters do not tell functions apart.
            let is_plain = found.iter().any(|each| each.kind == DeclKind::Function && marks::plain(each.flags));
            let first = found.first().map(|first| first.ty);
            let mut all: HashMap<_, Vec<_>> = HashMap::new();
            if found.iter().any(|each| marks::bodiless(each.flags)) {
                found.into_iter().for_each(|each| all.entry(first.filter(|_| is_plain).unwrap_or(each.ty)).or_default().push(each));
            }
            all
        });
        let symbol = Symbol { file, stable: own.stable };
        let Some(same) = all.values().find(|same| same.iter().any(|each| each.symbol == symbol)) else { continue };
        let one = Declared { file, decl };
        joined.extend(announced(generation, &reader, (symbol, own), same).into_iter().map(|other| (other, one)));
    }
    joined
}

fn announced(generation: &Generation, reader: &Reader, (symbol, own): (Symbol, &Decl), same: &[Found]) -> Vec<Declared> {
    // `static int size(void) {}` is one of its file, also if a header of another `size` is included there.
    let is_kept = |file: FileId, flags| marks::internal(flags) && is_source(&generation.file(file).path);
    let is_near = |each: &&Found| each.symbol.file == symbol.file || !is_kept(symbol.file, own.flags) && !is_kept(each.symbol.file, each.flags);
    let others = same.iter().filter(|each| each.kind == own.kind && each.symbol != symbol).filter(is_near);
    let (mut all, rivals): (Vec<_>, Vec<_>) = others.partition(|each| marks::bodiless(each.flags));
    if !all.is_empty() && !rivals.is_empty() {
        let sees = |file, other: &Found| included(reader, file, |files| files.contains(&other.symbol.file));
        let (homes, others): (Vec<_>, Vec<_>) = all.into_iter().partition(|each| sees(symbol.file, each));
        all = homes.into_iter().filter(|each| !rivals.iter().any(|rival| sees(rival.symbol.file, each))).collect();
        let beside: Vec<_> = others.into_iter().filter(|each| all.iter().any(|home| sees(each.symbol.file, home))).collect();
        all.extend(beside);
    }
    all.into_iter().filter_map(|each| Declared::of_symbol(generation, each.symbol)).collect()
}

/// The name of a declaration with the namespaces and classes around it, and with those that stand in front of it.
pub(crate) fn exported_as(facts: &FileFacts, id: DeclId) -> Option<String> {
    let (decl, uses) = (&facts.decls[id], facts.uses.as_slice());
    let mut names = vec![facts.text(decl.name)];
    let mut at = facts.declaring_use(id).filter(|_| marks::outside(decl.flags)).map_or(0, |own| own.index());
    while let Some(before) = at.checked_sub(1).filter(|before| uses[*before].span.end + 2 == uses[at].span.start && uses[*before].usage == Usage::Qualifier) {
        names.push(facts.text(uses[before].name));
        at = before;
    }
    let around = facts.scopes_from(decl.scope).filter(|(_, scope)| matches!(scope.kind, ScopeKind::Namespace | ScopeKind::Type));
    names.extend(around.filter_map(|(_, scope)| scope.decl).filter(|_| decl.container != MACROS).map(|around| facts.text(facts.decls[around].name)));
    names.reverse();
    (names.len() > 1).then(|| names.join("::"))
}

/// Whether no rule took the path of an `#include`. No other word of C has such a sign.
fn has_lost_path(facts: &FileFacts) -> bool {
    facts.uses.iter().any(|(_, each)| each.can_declare() && facts.text(each.name).contains(['.', '/']))
}

/// The number of the thing that each of these declarations belongs to.
fn together(generation: &Generation, all: &[(Declared, &Decl)], viewers: &[FileId]) -> Vec<usize> {
    let mut groups: Vec<usize> = (0..all.len()).collect();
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

/// A use that seems to mean something from outside the project, although it can mean the declaration.
fn overlooked(generation: &Generation, file: FileId, target: Declared, is_macro: bool) -> Option<Doubt> {
    let (facts, results) = generation.facts(file).zip(generation.results(file))?;
    let (there, own) = generation.facts(target.file).zip(target.get(generation))?;
    let (name, start) = (there.name(own.name), own.span.start);
    let (is_member, is_here) = (own.flags.has(Flags::MEMBER), file == target.file);
    // A header can rely on what stands before it where it is included, and an `#include` in a namespace puts what it
    // brings in there.
    let is_header = !is_here && !is_source(&generation.file(file).path);
    let is_moved = || facts.imports.iter().any(|(_, import)| facts.scopes[import.scope].kind != ScopeKind::Module);
    let makes_classes = || !generation.mentions().of([About::Name(Name::new(MADE))]).is_empty();
    // What a template is given decides where else a call looks: `show(value)` for a `kit::Row` finds `kit::show`.
    let is_beside = own.kind == DeclKind::Function && !is_member && own.signature.is_some_and(|own| !there.list(there.signatures[own].params).is_empty());
    let is_passed = |id: UseId, each: &Use| {
        is_beside && each.place == Place::Bare && matches!(each.usage, Usage::Call(count) if count != Some(0))
            && (results.of(id) == Resolution::External || facts.scopes_from(each.scope).any(|(_, scope)| scope.kind == ScopeKind::Head))
    };
    // A name of what holds the declaration stands where no rule took it, or a path. Either can bring the name here.
    let is_around = |name: &str| there.scopes_from(own.scope).filter_map(|(_, scope)| scope.decl).any(|around| there.text(there.decls[around].name) == name);
    let is_brought = || has_lost_path(facts) || facts.uses.iter().any(|(_, each)| each.can_declare() && is_around(facts.text(each.name)));
    let can_mean = |id: UseId, each: &Use| {
        if is_passed(id, each) {
            return true;
        }
        if is_macro {
            return results.of(id) == Resolution::External && each.place == Place::Bare || (is_header || is_here && each.span.start < start) && !matches!(each.place, Place::Declaration(_));
        }
        // Behind something that the parser could not read, nothing is sure to stand where it seems to.
        let is_lost = || each.usage == Usage::Perhaps || facts.errors.iter().any(|error| error.start < each.span.start);
        results.of(id) == Resolution::External
            && match each.place {
                Place::Bare | Place::Member(_) if is_brought() => true,
                // `KIT_OFFSET(struct row, size)` with a macro that gives it to an object.
                Place::Bare => !is_member && (is_header || is_moved()) || is_member && each.usage == Usage::Read || is_lost(),
                Place::Member(_) => is_lost() || is_member && makes_classes() || !is_member && is_moved(),
                _ => false,
            }
    };
    // A call of a macro that the grammar takes for the head of a function.
    let is_head = |id: UseId, each: &Use| {
        let Place::Declaration(decl) = each.place else { return false };
        is_macro && (Declared { file, decl }) != target && Declared::all(generation, file, results, id).any(|each| each == target)
    };
    if let Some((at, _)) = facts.uses.iter().find(|(id, each)| facts.name(each.name) == name && is_head(*id, each)) {
        return Some(Doubt { kind: DoubtKind::OpenUse(Reason::Unsupported), file, at: Some(at) });
    }
    let mut named = facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name);
    let (at, _) = named.find(|(id, each)| can_mean(*id, each) && Declared::all(generation, file, results, *id).all(|each| each != target))?;
    Some(Doubt { kind: DoubtKind::OpenUse(Reason::UnknownName), file, at: Some(at) })
}
