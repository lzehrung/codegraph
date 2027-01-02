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
use super::{is_type, name_in, Declared, Doubt, DoubtKind};
use crate::engine::facts::flags::php as marks;
use crate::engine::facts::php::{self, room_of, Room};
use crate::engine::facts::{of_values, Decl, DeclKind, Family, FileFacts, Flags, Lexical, Meaning, Place, ScopeId, ScopeKind, Usage, Use, UseId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::Reason;
use crate::engine::rules::Spellings;
use crate::engine::tables::FileId;

pub(crate) fn unlisted(generation: &Generation, target: Declared, visible: &mut Spellings) -> Option<Doubt> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    if room_of(facts, decl) == Room::Variable && !decl.flags.has(Flags::MEMBER) {
        let beside = beside(generation, target, facts, decl);
        if beside.is_some() || is_of_file(facts, decl.scope) {
            return beside;
        }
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
    // `'user'` is an everyday word, and seldom the class `User`. PHP would take it for that.
    let is_exact = decl.flags.has(Flags::MEMBER) || is_type(decl.kind);
    let spelled = is_exact.then(|| facts.text(decl.name));
    if decl.kind == DeclKind::Namespace {
        return own(DoubtKind::OpenUse(Reason::Unsupported));
    }
    if decl.flags.has(Flags::PARAMETER) {
        return labelled(generation, target, facts, decl);
    }
    if !decl.flags.has(Flags::MEMBER) {
        others(generation, name, visible);
        let broken = || is_type(decl.kind).then(|| in_broken(generation, name)).flatten();
        return quoted(generation, name, spelled).or_else(broken);
    }
    if decl.kind == DeclKind::Function && facts.text(decl.name).starts_with("__") {
        return own(DoubtKind::Fixed);
    }
    quoted(generation, name, spelled).or_else(|| computed(generation, target, facts, decl))
}

fn is_of_file(facts: &FileFacts, scope: ScopeId) -> bool {
    facts.scopes_from(scope).all(|(_, each)| each.kind == ScopeKind::Module)
}

/// Whether another file can run with the variables of the code at a scope: that code includes a file.
fn has_include(facts: &FileFacts, scope: ScopeId) -> bool {
    let function = |scope| facts.scopes_from(scope).find(|(_, each)| each.kind == ScopeKind::Function).map(|(id, _)| id);
    let is_around = |function| facts.scopes_from(scope).any(|(id, _)| id == function);
    facts.imports.iter().any(|(_, import)| import.by_require() && function(import.scope).is_some_and(is_around))
}

/// A variable of the same name in another file, as of a template and the function that shows it. The top of a file runs with
/// the variables of whoever includes it, and nobody here follows who does.
fn beside(generation: &Generation, target: Declared, own: &FileFacts, decl: &Decl) -> Option<Doubt> {
    let is_top = is_of_file(own, decl.scope);
    if !is_top && !has_include(own, decl.scope) {
        return None;
    }
    let name = own.name(decl.name);
    generation.mentions().of([About::Name(name)]).into_iter().filter(|file| *file != target.file).find_map(|file| {
        let facts = generation.facts(file)?;
        let meets = |scope| is_of_file(facts, scope) || is_top && has_include(facts, scope);
        let at = uses_of(facts, name).find(|id| meets(facts.uses[*id].scope))?;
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
    let key = parameter.trim_start_matches('$');
    quoted(generation, Name::new(&Room::Function.member(key)), Some(key))?;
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

/// A text that is nothing else than the name. A short one may have to be `spelled` in one way.
fn quoted(generation: &Generation, name: Name, spelled: Option<&str>) -> Option<Doubt> {
    generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let facts = generation.facts(file)?;
        let is_it = |text: &str| text.contains(['\\', ':']) || spelled.is_none_or(|spelled| text == spelled);
        let mut quotes = facts.quotes.iter().filter(|(quoted, _)| facts.name(*quoted) == name);
        let (_, at) = quotes.find(|(quoted, _)| is_it(facts.text(*quoted)))?;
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

/// Whether the classes around the one of a member see it. What is private in a trait belongs to each class that takes it.
fn is_shared(facts: &FileFacts, decl: &Decl) -> bool {
    let class = facts.first_with_path(decl.container).map(|class| &facts.decls[class]);
    !decl.flags.has(Flags::PRIVATE) || class.is_some_and(|class| marks::is_trait(class.flags))
}

/// The methods that have to keep one name with these: those which stand in for each other.
pub(crate) fn related(generation: &Generation, targets: &[Declared], new: Option<Name>, threads: usize) -> Related {
    let known = |target: &Declared| generation.facts(target.file).zip(target.get(generation));
    if targets.iter().filter_map(known).any(|(facts, decl)| !is_shared(facts, decl)) {
        return Related::default();
    }
    let mut found = super::members::related_if(generation, targets, new, threads, is_shared);
    if new.is_none() && found.doubts.is_empty() {
        return found;
    }
    let unread = unread(generation, targets.iter().chain(&found.members));
    // A name that the project does not have is a type from outside. About that, more is known than that it is open.
    let is_outside = |(file, at): &(FileId, UseId)| {
        generation.results(*file).is_some_and(|results| results.candidates(*at).is_none())
    };
    if unread.iter().all(is_outside) {
        found.doubts.retain(|doubt| doubt.kind != DoubtKind::Linked || !is_base(generation, doubt));
    }
    found.obstacles.retain(|doubt| doubt.kind != DoubtKind::Outside);
    found.obstacles.extend(targets.first().and_then(|first| asked_for(generation, *first, &unread)));
    found
}

fn is_base(generation: &Generation, doubt: &Doubt) -> bool {
    let known = generation.facts(doubt.file).zip(doubt.at);
    known.is_some_and(|(facts, at)| facts.bases.iter().any(|base| name_in(facts, base.term) == Some(at)))
}

/// The types that nobody here has read above the classes of these members, and above those below them.
fn unread<'a>(generation: &Generation, members: impl Iterator<Item = &'a Declared>) -> Vec<(FileId, UseId)> {
    let mut kin = Kin::new(generation, Family::Php);
    for member in members {
        if let Some(decl) = member.get(generation) {
            kin.enter((member.file, of_values(decl.container)), true);
        }
    }
    let mut found = Vec::new();
    while let Some(holder) = kin.next_below(&mut Vec::new()) {
        found.extend(kin.unread(holder));
    }
    found.sort_unstable_by_key(|(file, at): &(FileId, UseId)| (*file, at.index()));
    found.dedup();
    found
}

/// The methods that the best known types from outside of a project have or ask for.
const KNOWN: [(&str, &str); 11] = [
    ("stdclass", ""),
    ("countable", "count"),
    ("traversable", ""),
    ("iterator", "current key next rewind valid"),
    ("iteratoraggregate", "getiterator"),
    ("arrayaccess", "offsetexists offsetget offsetset offsetunset"),
    ("jsonserializable", "jsonserialize"),
    ("stringable", "__tostring"),
    ("throwable", "getmessage getcode getfile getline gettrace getprevious gettraceasstring"),
    ("exception", "getmessage getcode getfile getline gettrace getprevious gettraceasstring"),
    (
        "phpunit\\framework\\testcase",
        "setup teardown setupbeforeclass teardownafterclass assertpreconditions assertpostconditions \
         onnotsuccessfultest run runtest runbare count tostring getname",
    ),
];

/// One of the types that nobody here has read which can need a member: it calls the method, or asks for it.
fn asked_for(generation: &Generation, member: Declared, unread: &[(FileId, UseId)]) -> Option<Doubt> {
    let (facts, decl) = generation.facts(member.file).zip(member.get(generation))?;
    let (word, is_method) = (facts.text(decl.name).to_ascii_lowercase(), decl.kind == DeclKind::Function);
    // A test library finds a test by its name, and no base asks for it.
    let is_test = is_method && word.starts_with("test") && generation.reader().path_of(member.file).ends_with("Test.php");
    let can_need = |(file, at): &&(FileId, UseId)| {
        let Some(facts) = generation.facts(*file) else { return true };
        let meant = match facts.uses[*at].lexical {
            Lexical::Local(alias) => facts.stands_for(&facts.decls[alias]),
            _ => None,
        };
        let base = facts.name(facts.uses[meant.unwrap_or(*at)].name);
        match KNOWN.iter().find(|(class, _)| Name::new(&Room::Type.full(class)) == base) {
            Some((_, members)) => is_method && members.split(' ').any(|member| member == word),
            None => !is_test,
        }
    };
    let (file, at) = *unread.iter().find(can_need)?;
    Some(Doubt { kind: DoubtKind::Outside, file, at: Some(at) })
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
        if facts.decls.iter().any(|(_, other)| other.scope == decl.scope && facts.text(other.name) == next) {
            return None;
        }
        let mut same = facts.uses.iter().filter(|(_, each)| facts.text(each.name) == next);
        let at = same.find(|(_, each)| each.place == Place::Bare && is_inside(each)).map(|(id, _)| id)?;
        return Some(Doubt { kind: DoubtKind::Captured, file: target.file, at: Some(at) });
    }
    if decl.flags.has(Flags::MEMBER) {
        return decl.flags.has(Flags::PRIVATE).then(|| hides(generation, target, facts, decl, next)).flatten();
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

/// In the code of its class, a private member comes before one that a class below has: `$below->read()`. So two of one name
/// mean something else than two with their own names.
fn hides(generation: &Generation, target: Declared, facts: &FileFacts, decl: &Decl, next: &str) -> Option<Doubt> {
    let name = Name::new(&room_of(facts, decl).member(next));
    let mut kin = Kin::new(generation, Family::Php);
    kin.enter((target.file, decl.container), true);
    let mut next = kin.next_below(&mut Vec::new());
    while next.is_some_and(|class| !kin.has(class, name)) {
        next = kin.next_below(&mut Vec::new());
    }
    let (file, _) = next?;
    let there = generation.facts(file)?;
    Some(Doubt { kind: DoubtKind::Taken, file, at: uses_of(there, name).next() })
}
