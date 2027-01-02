//! What else can use a declaration of PHP than the places that spell its name.
//!
//! | Code | It can mean |
//! |---|---|
//! | a text that is nothing else than a name | every class, function or method of that name |
//! | `$row->$name()` | every method that the receiver can have and that the code may call |
//! | a file that nobody here has read | everything that it can see |
//! | `new Row`, `"$row"`, `$row->missing` | the method with the name that PHP gives this |
//! | `$row->go(size: 1)` | the parameter of whichever method runs: the written one or one that stands in for it |
//! | `go(...$options)` | each parameter whose name stands in a text, which can be the key of an option |

use super::members::{Holder, Kin, Related};
use super::new_names::uses_of;
use super::references::Site;
use super::{is_type, Declared, Doubt, DoubtKind};
use crate::engine::facts::flags::php as marks;
use crate::engine::facts::php::{self, room_of, Room};
use crate::engine::facts::{Decl, DeclKind, Family, FileFacts, Flags, Meaning, Place, ScopeId, ScopeKind, Usage, Use, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::Reason;
use crate::engine::rules::Spellings;
use crate::engine::tables::FileId;

pub(crate) fn unlisted(generation: &Generation, target: Declared, visible: &mut Spellings) -> Option<Doubt> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    if room_of(facts, decl) == Room::Variable && is_of_file(facts, decl.scope) {
        return beside(generation, target, facts, facts.name(decl.name));
    }
    let is_open = decl.flags.has(Flags::MEMBER | Flags::PARAMETER | Flags::EXPORTED);
    if !is_open || decl.flags.has(Flags::ALIAS) {
        return None;
    }
    let own = |kind| Some(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) });
    // Code of another file can only name what is private or a parameter by a label of a call.
    if let Some(&file) = generation.mentions().of([About::Reaches(Family::Php)]).first() {
        return Some(Doubt { kind: DoubtKind::UnresolvedImport, file, at: None });
    }
    let name = facts.name(decl.name);
    if decl.kind == DeclKind::Namespace {
        return own(DoubtKind::OpenUse(Reason::Unsupported));
    }
    if decl.flags.has(Flags::PARAMETER) {
        return labelled(generation, target, facts, decl);
    }
    if !decl.flags.has(Flags::MEMBER) {
        others(generation, name, visible);
        let broken = || is_type(decl.kind).then(|| in_broken(generation, name)).flatten();
        return quoted(generation, name).or_else(broken);
    }
    if decl.kind == DeclKind::Function && facts.text(decl.name).starts_with("__") {
        return own(DoubtKind::Fixed);
    }
    quoted(generation, name).or_else(|| computed(generation, target, facts, decl))
}

fn is_of_file(facts: &FileFacts, scope: ScopeId) -> bool {
    facts.scopes_from(scope).all(|(_, each)| each.kind == ScopeKind::Module)
}

/// A variable of the same name in another file. Both are one if either file includes the other, on whatever way.
fn beside(generation: &Generation, target: Declared, own: &FileFacts, name: Name) -> Option<Doubt> {
    let includes = |facts: &FileFacts| facts.imports.iter().any(|(_, import)| import.by_require());
    generation.mentions().of([About::Name(name)]).into_iter().filter(|file| *file != target.file).find_map(|file| {
        let facts = generation.facts(file).filter(|facts| includes(own) || includes(facts))?;
        let at = uses_of(facts, name).find(|id| is_of_file(facts, facts.uses[*id].scope))?;
        Some(Doubt { kind: DoubtKind::Linked, file, at: Some(at) })
    })
}

/// A call that names the parameter of a method which another one can stand in for. That one needs the same name then.
fn labelled(generation: &Generation, target: Declared, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    let own = function_of(facts, decl)?;
    if let Some(spread) = spread(generation, facts, own, facts.text(decl.name)) {
        return Some(spread);
    }
    if !own.flags.has(Flags::MEMBER) {
        return None;
    }
    let (name, method) = (facts.name(decl.name), facts.name(own.name));
    let kin = Kin::new(generation, Family::Php);
    let is_stand_in = |other: Declared| {
        let Some((there, label)) = generation.facts(other.file).zip(other.get(generation)) else { return false };
        other != target
            && function_of(there, label).is_some_and(|function| {
                let (one, two) = ((target.file, own.container), (other.file, function.container));
                there.name(function.name) == method && (kin.is_above(one, two) || kin.is_above(two, one))
            })
    };
    generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let (there, results) = generation.facts(file).zip(generation.results(file))?;
        let mut labels = uses_of(there, name).filter(|id| matches!(there.uses[*id].place, Place::Argument(_)));
        let at = labels.find(|id| Declared::all(generation, file, results, *id).any(is_stand_in))?;
        Some(Doubt { kind: DoubtKind::Linked, file, at: Some(at) })
    })
}

/// A call that takes its arguments from an array, which can have the name of the parameter for a key.
fn spread(generation: &Generation, facts: &FileFacts, function: &Decl, parameter: &str) -> Option<Doubt> {
    quoted(generation, Name::new(&Room::Function.member(parameter.trim_start_matches('$'))))?;
    let class = facts.first_with_path(function.container).filter(|_| facts.text(function.name) == "__construct");
    let names = [Some(function.name), class.map(|class| facts.decls[class].name)];
    names.into_iter().flatten().map(|name| facts.name(name)).find_map(|name| {
        generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
            let there = generation.facts(file)?;
            let is_open = |id: &UseId| matches!(there.uses[*id].usage, Usage::Call(None) | Usage::Construct(None));
            let at = uses_of(there, name).find(is_open)?;
            Some(Doubt { kind: DoubtKind::OpenUse(Reason::Unsupported), file, at: Some(at) })
        })
    })
}

fn function_of<'f>(facts: &'f FileFacts, parameter: &Decl) -> Option<&'f Decl> {
    facts.scopes[parameter.scope].decl.map(|id| &facts.decls[id])
}

/// In a namespace the name can stand for one of that namespace first, and is known by it.
fn others(generation: &Generation, name: Name, visible: &mut Spellings) {
    for file in generation.mentions().of([About::Name(name)]) {
        let Some(facts) = generation.facts(file) else { continue };
        let known = facts.use_names.iter().filter(|(_, global)| facts.name(*global) == name);
        visible.names.extend(known.map(|(own, _)| facts.name(*own)));
    }
}

/// A text that is nothing else than the name.
fn quoted(generation: &Generation, name: Name) -> Option<Doubt> {
    generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let facts = generation.facts(file)?;
        let (_, at) = facts.quotes.iter().find(|(quoted, _)| facts.name(*quoted) == name)?;
        Some(Doubt { kind: DoubtKind::Quoted(*at), file, at: None })
    })
}

/// A file with the class in which the parser gave up, or a word that no rule took. `self` and `parent` can stand there,
/// which nobody finds by the name.
fn in_broken(generation: &Generation, name: Name) -> Option<Doubt> {
    let is_class = |name: &str| matches!(name, "self" | "static" | "parent");
    let is_lost = |facts: &FileFacts| {
        let mut words = facts.uses.iter().filter(|(_, each)| each.place == Place::Unplaced);
        !facts.errors.is_empty() || words.any(|(_, each)| is_class(&facts.text(each.name).to_ascii_lowercase()))
    };
    let mut files = generation.mentions().of([About::Name(name)]).into_iter();
    let file = files.find(|file| generation.facts(*file).is_some_and(is_lost))?;
    Some(Doubt { kind: DoubtKind::SyntaxError, file, at: None })
}

/// Code that works out the name of a member and can get this one.
fn computed(generation: &Generation, target: Declared, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    let name = Name::new(&room_of(facts, decl).computed());
    let (own, kin) = ((target.file, decl.container), Kin::new(generation, Family::Php));
    generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let there = generation.facts(file)?;
        let at = uses_of(there, name).find(|id| reaches(generation, &kin, (file, *id), own, decl.flags.shared))?;
        Some(Doubt { kind: DoubtKind::OpenUse(Reason::UnknownName), file, at: Some(at) })
    })
}

/// Whether a member of a class can be what stands at a place behind `->` or `::`.
fn reaches(generation: &Generation, kin: &Kin, (file, id): (FileId, UseId), own: Holder, flags: Flags) -> bool {
    let Some(facts) = generation.facts(file) else { return true };
    let Place::Member(of) = facts.uses[id].place else { return false };
    let mut around = facts.scopes_from(facts.uses[id].scope);
    let class = around.find(|(_, scope)| scope.kind == ScopeKind::Type).map(|(_, scope)| (file, scope.container));
    let is_related = |one: Holder| one == own || kin.is_above(own, one) || kin.is_above(one, own);
    // A trait gives the class that takes it all of its members, so that they are its own.
    if flags.has(Flags::PRIVATE | Flags::GUARDED) && !class.is_some_and(is_related) {
        return false;
    }
    // A class below the receiver can take a trait, which then has the name as well.
    let meets = |one: Holder| {
        let mut below = Kin::new(generation, Family::Php);
        below.enter(one, true);
        std::iter::from_fn(|| below.next_below(&mut Vec::new())).any(|class| kin.is_above(own, class))
    };
    let is_it = |one: Holder| is_related(one) || (is_trait(generation, one) || is_trait(generation, own)) && meets(one);
    kin.types_behind(file, of).is_none_or(|types| types.into_iter().any(is_it))
}

fn is_trait(generation: &Generation, (file, path): Holder) -> bool {
    generation.facts(file).is_some_and(|facts| {
        facts.first_with_path(path).is_some_and(|class| marks::is_trait(facts.decls[class].flags))
    })
}

/// The methods that have to keep one name with these: those which stand in for each other.
pub(crate) fn related(generation: &Generation, targets: &[Declared], new: Option<Name>, threads: usize) -> Related {
    let is_alone = targets.iter().any(|target| {
        let known = generation.facts(target.file).zip(target.get(generation));
        known.is_some_and(|(facts, decl)| {
            let class = facts.first_with_path(decl.container).map(|class| &facts.decls[class]);
            // What is private in a trait belongs to each class that takes it.
            decl.flags.has(Flags::PRIVATE) && !class.is_some_and(|class| marks::is_trait(class.flags))
        })
    });
    if is_alone { Related::default() } else { super::members::related(generation, targets, new, threads) }
}

pub(crate) fn unproven(_: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    // Another file, or the program that this one is a part of, can have the one that counts.
    if marks::chosen(decl.flags) {
        return Some(DoubtKind::Linked);
    }
    // Serializers, templates and `foreach` read the names of properties. A parameter can declare one.
    let is_property = |decl: &Decl| decl.flags.has(Flags::MEMBER) && room_of(facts, decl) == Room::Variable;
    let declares = || facts.decls.iter().any(|(_, other)| other.span == decl.span && is_property(other));
    (is_property(decl) || decl.flags.has(Flags::PARAMETER) && declares()).then_some(DoubtKind::Framework)
}

/// What the new name means already where a use stands, in the ways of which only PHP knows.
pub(crate) fn new_name(generation: &Generation, target: Declared, sites: &[Site], next: &str) -> Option<Doubt> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    let own = |kind| Some(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) });
    let (room, old) = (room_of(facts, decl), facts.text(decl.name));
    let is_method = room == Room::Function && decl.flags.has(Flags::MEMBER);
    // PHPUnit runs what starts like this.
    let is_test = |name: &str| name.get(..4).is_some_and(|start| start.eq_ignore_ascii_case("test"));
    if is_method && (next.starts_with("__") || is_test(next) != is_test(old)) {
        return own(DoubtKind::Reserved);
    }
    if room == Room::Variable {
        let (next, plain) = (format!("${}", next.trim_start_matches('$')), next.trim_start_matches('$'));
        if php::is_given(plain) || plain == "this" {
            return own(DoubtKind::Reserved);
        }
        // Without any value it is no declaration, and would get one.
        let is_inside = |each: &Use| facts.scopes_from(each.scope).any(|(scope, _)| scope == decl.scope);
        let mut same = facts.uses.iter().filter(|(_, each)| facts.text(each.name) == next);
        let at = same.find(|(_, each)| each.place == Place::Bare && is_inside(each)).map(|(id, _)| id)?;
        return Some(Doubt { kind: DoubtKind::Captured, file: target.file, at: Some(at) });
    }
    if decl.flags.has(Flags::MEMBER) {
        return None;
    }
    if php::space_of(facts, decl.scope).is_empty() && php::names::is_built_in(room, next) {
        return own(DoubtKind::Reserved);
    }
    let key = Name::new(&room.full(next));
    sites.chunk_by(|one, other| one.file == other.file).find_map(|part| {
        let (file, there) = (part[0].file, generation.facts(part[0].file)?);
        let is_it = |name: &str| if room == Room::Constant { name == next } else { name.eq_ignore_ascii_case(next) };
        // A clause or the file itself gives the name another meaning.
        let mut uses = there.uses.iter().filter(|(_, each)| is_it(there.text(each.name)));
        let taken = uses.find(|(_, each)| !matches!(each.place, Place::Member(_) | Place::Argument(_) | Place::Excluded(_)));
        // A namespace comes before the names that stand in none.
        let hidden = || {
            part.iter().map(|site| site.at).find(|at| {
                let space = php::space_of(there, there.uses[*at].scope);
                let near = Name::new(&room.full(&format!("{space}\\{next}")));
                let unit = generation.unit(file).filter(|_| !space.is_empty() && near != key);
                unit.is_some_and(|unit| !generation.reader().names(unit, Meaning::VALUE, near).found.is_empty())
            })
        };
        let at = taken.map(|(id, _)| id).or_else(hidden)?;
        Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
    })
}
