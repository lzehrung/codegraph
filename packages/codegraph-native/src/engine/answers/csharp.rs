//! What stands against a new name in C#, and which declarations take one together.
//!
//! | Tie | What says so | A new name |
//! |---|---|---|
//! | a member takes the place of another one, or is what an interface asks for | `override`, and the bases of each type | reaches all of them |
//! | a type and its constructors | their names | reaches both |
//! | a class or an interface from outside stands above the type of a member | the bases | is refused for what others can see |
//! | the language looks for the member itself, or the settings of a project have the name | [`FIXED`], the project file | is refused |
//!
//! What a name means after the edit is no question here: each use is looked up again as if somebody had made it.

use crate::engine::facts::flags::csharp as marks;
use std::collections::{HashMap, HashSet};

use super::members::{Kin, Related};
use super::new_names::{members_of, name_reader, uses_of};
use super::references::{references, Doubt, DoubtKind, Purpose, Site};
use super::things::same;
use super::{is_type, name_in, Declared};
use crate::engine::facts::csharp::{CONSTRUCTOR, DESTRUCTOR, INDEXER};
use crate::engine::facts::{
    of_values, Decl, DeclId, DeclKind, Family, FileFacts, Flags, Meaning, Place, ScopeKind, Term, TypePath, Typing,
    UseId,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::csharp_slots::{csharp_is_of_object, csharp_slots, csharp_stands_for};
use crate::engine::resolve::Resolution;
use crate::engine::tables::{FileId, Symbol, ThingKey};

/// Members that a form of the language looks for, each with another one that the type needs for that, if there is one.
const FIXED: [(&str, &str); 26] = [
    ("Add", "GetEnumerator"),
    ("AppendFormatted", ""),
    ("AppendLiteral", ""),
    ("Count", INDEXER),
    ("Current", "MoveNext"),
    ("Current", "MoveNextAsync"),
    ("Deconstruct", ""),
    ("Dispose", ""),
    ("DisposeAsync", ""),
    ("GetAsyncEnumerator", ""),
    ("GetAwaiter", ""),
    ("GetEnumerator", ""),
    ("GetPinnableReference", ""),
    ("GetResult", "IsCompleted"),
    ("IsCompleted", "GetResult"),
    ("Length", INDEXER),
    ("Main", ""),
    ("MoveNext", "Current"),
    ("MoveNextAsync", "Current"),
    ("OnCompleted", "IsCompleted"),
    ("Slice", "Count"),
    ("Slice", "Length"),
    ("ToString", ""),
    ("Equals", ""),
    ("GetHashCode", ""),
    ("PrintMembers", ""),
];

/// The functions that a query runs. Those of the project stand in for them.
const OF_QUERIES: [&str; 11] = [
    "Cast",
    "GroupBy",
    "GroupJoin",
    "Join",
    "OrderBy",
    "OrderByDescending",
    "Select",
    "SelectMany",
    "ThenBy",
    "ThenByDescending",
    "Where",
];

/// Names in the code of a project that finds members by their names: a serializer, ASP.NET, settings, a mapper to a database or
/// to other objects, Unity, and code that goes through the members of a type itself. Which types end up there takes a whole
/// program to tell, so one such name counts for all of them.
const LOOKING: &str = "ApiController AspNetCore AutoMapper BeEquivalentTo CsvHelper Dapper DbContext EntityFramework \
    EntityFrameworkCore GetFields GetFromJsonAsync GetMembers GetProperties GetProperty GetSection IConfiguration IOptions Json \
    LinqToDB Mapster MessagePack MongoDB Mvc NHibernate PostAsJsonAsync ReadFromJsonAsync Refit Serialization TypeDescriptor \
    UnityEngine WebApplication YamlDotNet";

/// The same for the names of enums, in a file that has `Enum` as well: `Enum.Parse<Color>(text)`.
const LOOKING_IN_ENUMS: [&str; 5] = ["GetField", "GetMember", "GetNames", "Parse", "TryParse"];

pub(crate) fn unproven(generation: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    let text = facts.text(decl.name);
    let is_fixed = || is_looked_for(facts, decl, text);
    match () {
        // Other programs and packages can hold a part of it.
        _ if decl.kind == DeclKind::Namespace => Some(DoubtKind::Linked),
        _ if is_type(decl.kind) && generation.reader().is_in_settings(Name::new(text)) => Some(DoubtKind::Configured),
        // The compiler looks for the types of the platform by their names, also if the project declares one.
        _ if is_type(decl.kind) && is_of_system(facts, decl) => Some(DoubtKind::Fixed),
        _ if !decl.flags.has(Flags::MEMBER) || is_type(decl.kind) => None,
        _ if decl.flags.has(Flags::EXTENSION) && text == "Add" => Some(DoubtKind::Fixed),
        _ if decl.kind == DeclKind::Function && OF_QUERIES.contains(&text) => Some(DoubtKind::Fixed),
        _ => is_fixed().then_some(DoubtKind::Fixed),
    }
}

/// Whether a form of the language looks for a member with a name in the type of a declaration.
fn is_looked_for(facts: &FileFacts, decl: &Decl, text: &str) -> bool {
    let has = |other: &str| other.is_empty() || facts.declared_in(decl.container, Name::new(other)).next().is_some();
    FIXED.iter().any(|(name, other)| *name == text && has(other))
}

/// Whether a type stands in the namespace of the platform.
fn is_of_system(facts: &FileFacts, decl: &Decl) -> bool {
    let spaces = facts.scopes_from(decl.scope).filter(|(_, scope)| scope.kind == ScopeKind::Namespace);
    let outermost = spaces.filter_map(|(_, scope)| scope.decl).last();
    outermost.is_some_and(|space| facts.text(facts.decls[space].name) == "System")
}

/// The declarations that take a new name together with these.
pub(crate) fn related(
    generation: &Generation,
    targets: &[Declared],
    new_name: Option<Name>,
    threads: usize,
) -> Related {
    let mut found = Related::default();
    let known = |target: &Declared| Some((*target, generation.facts(target.file)?, target.get(generation)?));
    for (target, facts, decl) in targets.iter().filter_map(known).filter(|(.., decl)| is_type(decl.kind)) {
        let own = [CONSTRUCTOR, DESTRUCTOR].map(|name| facts.declared_in(decl.path, Name::new(name)));
        found.members.extend(own.into_iter().flatten().map(|decl| Declared { decl, ..target }));
    }
    let halves =
        targets.iter().filter_map(known).filter_map(|(at, facts, decl)| other_half(generation, at, facts, decl));
    found.obstacles.extend(halves);
    // A member with the name of an interface in front says nothing about who sees it.
    let is_hidden = |decl: &Decl| decl.flags.has(Flags::PRIVATE) && !decl.flags.has(Flags::REPLACED);
    let is_open = |decl: &Decl| decl.flags.has(Flags::MEMBER) && !is_type(decl.kind) && !is_hidden(decl);
    let mut open: Vec<_> = targets.iter().filter_map(known).filter(|(.., decl)| is_open(decl)).collect();
    if let Some((_, facts, decl)) = open.first().copied() {
        let mut slots = Slotted::new(generation, facts.name(decl.name), new_name, threads);
        let mut seen: HashSet<_> = targets.iter().copied().collect();
        while let Some((target, _, decl)) = open.pop() {
            for other in slots.tied(target, decl, &mut found) {
                if !seen.insert(other) {
                    continue;
                }
                // A record makes a property and a parameter of one name.
                for part in std::iter::once(other).chain(same(generation, other).members) {
                    if seen.insert(part) || part == other {
                        found.members.push(part);
                        open.extend(known(&part).filter(|(.., decl)| is_open(decl)));
                    }
                }
            }
        }
    }
    let mut all = targets.iter().chain(&found.members).filter_map(known);
    found.obstacles.extend(all.find_map(|(at, facts, decl)| looked_up(generation, at, facts, decl)));
    found
}

/// Where something can look for a public property or field, or for a name of an enum, without spelling it.
fn looked_up(generation: &Generation, at: Declared, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    let own = || Some(Doubt { kind: DoubtKind::Exposed, file: at.file, at: facts.declaring_use(at.decl) });
    if marks::mapped(decl.flags) {
        return own();
    }
    let hidden = Flags::PRIVATE | Flags::GUARDED | Flags::INTERNAL | Flags::REPLACED;
    let is_open = decl.kind == DeclKind::Variable && decl.flags.has(Flags::MEMBER) && !decl.flags.has(hidden);
    let is_of_enum = facts.scopes[decl.scope].decl.is_some_and(|owner| facts.decls[owner].kind == DeclKind::Enum);
    // Only the compiler knows the names in a tuple.
    let is_in_tuple = || facts.also.iter().any(|(own, _)| facts.decls[*own].span == decl.span);
    if !is_open || decl.flags.has(Flags::STATIC) && !is_of_enum || is_in_tuple() {
        return None;
    }
    let files = |name| generation.mentions().of([About::Name(name)]);
    let place = |file, name| uses_of(generation.facts(file)?, name).next().map(|id| (file, id));
    let mut names = LOOKING.split(' ').map(Name::new);
    let anywhere = name_reader(generation, Family::CSharp, names.clone());
    let of_enums = || {
        let all = files(Name::new("Enum")).into_iter().filter(|_| is_of_enum);
        all.flat_map(|file| LOOKING_IN_ENUMS.map(|name| (file, Name::new(name))))
            .find_map(|(file, name)| place(file, name))
    };
    if let Some(doubt) = anywhere {
        return Some(doubt);
    }
    if let Some((file, id)) = of_enums() {
        return Some(Doubt { kind: DoubtKind::Exposed, file, at: Some(id) });
    }
    let is_in_settings = names.any(|name| generation.reader().is_in_settings(name));
    own().filter(|_| is_in_settings)
}

/// The other half of a partial method around a parameter. A label is looked for in the half without a body, and the code uses
/// the parameter of the other.
fn other_half(generation: &Generation, target: Declared, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    let is_half = |function: &DeclId| facts.decls[*function].flags.has(Flags::PART);
    let function = facts.scopes[decl.scope].decl.filter(|_| decl.flags.has(Flags::PARAMETER)).filter(is_half)?;
    let other = *same(generation, Declared { decl: function, ..target }).members.first()?;
    let at = generation.facts(other.file)?.declaring_use(other.decl);
    Some(Doubt { kind: DoubtKind::Linked, file: other.file, at })
}

/// How the members of one name hang together in the types around them.
struct Slotted<'g> {
    generation: &'g Generation,
    name: Name,
    new_name: Option<Name>,
    kin: Kin<'g>,
    looked_at: HashSet<ThingKey>,
    ties: HashMap<Symbol, Vec<Symbol>>,
    /// Those that can belong together with another one, or be known outside.
    doubts: HashMap<Symbol, Vec<Doubt>>,
    outside: HashSet<Symbol>,
    /// The members with the name of an interface in front, which no lookup finds.
    explicit: HashSet<(ThingKey, Symbol)>,
}

impl<'g> Slotted<'g> {
    fn new(generation: &'g Generation, name: Name, new_name: Option<Name>, threads: usize) -> Self {
        let kin = Kin::new(generation, Family::CSharp).with(threads);
        let (looked_at, outside, explicit) = Default::default();
        let (ties, doubts) = Default::default();
        let mut own = Self { generation, name, new_name, kin, looked_at, ties, doubts, outside, explicit };
        for (file, at, decl) in members_of(generation, name, Vec::new()) {
            let Some(facts) = generation.facts(file) else { continue };
            let Place::Declaration(id) = facts.uses[at].place else { continue };
            let symbol = Symbol { file, stable: decl.stable };
            match csharp_stands_for(file, facts, generation.reader(), id) {
                None => {}
                Some(Resolution::Target(asked)) => {
                    own.tie(symbol, asked);
                    own.explicit.extend(own.key(file, decl.container).map(|key| (key, asked)));
                }
                Some(Resolution::External) => drop(own.outside.insert(symbol)),
                Some(_) => own.doubt(symbol, file, Some(at)),
            }
        }
        own
    }

    fn key(&self, file: FileId, path: TypePath) -> Option<ThingKey> {
        Some(ThingKey::new(self.generation.unit(file)?, file, of_values(path)))
    }

    fn tie(&mut self, one: Symbol, other: Symbol) {
        self.ties.entry(one).or_default().push(other);
        self.ties.entry(other).or_default().push(one);
    }

    fn doubt(&mut self, of: Symbol, file: FileId, at: Option<UseId>) {
        self.doubts.entry(of).or_default().push(Doubt { kind: DoubtKind::Linked, file, at });
    }

    fn declaring(&self, symbol: Symbol) -> Option<UseId> {
        let declared = Declared::of_symbol(self.generation, symbol)?;
        self.generation.facts(declared.file)?.declaring_use(declared.decl)
    }

    /// The members that a member is tied to directly, after a look at its type and at all below that.
    fn tied(&mut self, target: Declared, decl: &Decl, found: &mut Related) -> Vec<Declared> {
        let symbol = Symbol { file: target.file, stable: decl.stable };
        self.kin.enter((target.file, of_values(decl.container)), true);
        let mut has_protocol_pair = false;
        while let Some((file, path)) = self.kin.next_below(&mut found.doubts) {
            has_protocol_pair |= !has_protocol_pair
                && FIXED.iter().any(|(name, other)| {
                    !other.is_empty()
                        && Name::new(name) == self.name
                        && self.generation.has_member(file, path, Name::new(other))
                });
            if self.key(file, path).is_some_and(|key| self.looked_at.insert(key)) {
                self.look(file, path, found);
            }
        }
        let at = self.declaring(symbol);
        if has_protocol_pair {
            found.obstacles.push(Doubt { kind: DoubtKind::Fixed, file: symbol.file, at });
        }
        if self.outside.contains(&symbol) {
            found.obstacles.push(Doubt { kind: DoubtKind::Outside, file: symbol.file, at });
        }
        found.doubts.extend(self.doubts.remove(&symbol).into_iter().flatten());
        let tied = self.ties.get(&symbol).into_iter().flatten();
        tied.filter_map(|other| Declared::of_symbol(self.generation, *other)).collect()
    }

    fn look(&mut self, file: FileId, path: TypePath, found: &mut Related) {
        let Some((facts, key)) = self.generation.facts(file).zip(self.key(file, path)) else { return };
        // The name of an interface in front of a member is no type below that.
        let Some(own) = facts.first_with_path(path) else { return };
        let slots = csharp_slots(file, facts, self.generation.reader(), path, self.name);
        // A member with the name of the interface in front comes before any other one.
        let is_free = |asked: &Symbol| !self.explicit.contains(&(key, *asked));
        let missing: Vec<_> = slots.missing.into_iter().filter(is_free).collect();
        let tied: Vec<_> = slots.tied.into_iter().filter(|(asked, _)| is_free(asked)).collect();
        for (one, other) in tied {
            self.tie(one, other);
        }
        for (one, other) in slots.unknown {
            for (of, with) in [(one, other), (other, one)] {
                let at = self.declaring(with);
                self.doubt(of, with.file, at);
            }
        }
        self.outside.extend(slots.outside);
        // Something from outside has it for the type, or a tool that writes code.
        self.outside.extend(missing);
        let is_taken = self.new_name.is_some_and(|name| self.generation.has_member(file, path, name));
        let at = facts.declaring_use(own);
        found.obstacles.extend(is_taken.then_some(Doubt { kind: DoubtKind::Taken, file, at }));
    }
}

/// What the new name of something would mean elsewhere, or no longer mean, although every use still finds it.
pub(crate) fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    targets: &HashSet<Declared>,
    sites: &[Site],
    name: &str,
) -> Option<Doubt> {
    let mut own: Vec<_> = targets.iter().copied().collect();
    own.sort_unstable_by_key(|each| (each.file, each.decl.index()));
    let own = own.into_iter().filter_map(|each| Some((each, generation.facts(each.file)?, each.get(generation)?)));
    let own: Vec<_> = own.collect();
    let each = || own.iter().copied();
    let new = Name::new(name);
    let taken = each().find_map(|(at, facts, decl)| {
        let is_taken =
            is_like_its_type(generation, at, facts, decl, name) || is_beside(generation, at, facts, decl, name);
        is_taken.then_some(Doubt { kind: DoubtKind::Taken, file: at.file, at: facts.declaring_use(at.decl) })
    });
    let captured = |file, at| Doubt { kind: DoubtKind::Captured, file, at: Some(at) };
    let inside = || each().find_map(|(at, facts, decl)| Some(captured(at.file, in_function(facts, decl, new)?)));
    let called = || each().find_map(|(_, facts, decl)| in_calls(generation, facts, decl, sites, new));
    let quoted = || each().find_map(|(at, facts, decl)| in_attributes(at.file, facts, decl));
    let told = || each().find_map(|(at, facts, decl)| bound_by_name(generation, at.file, facts, decl));
    let _ = target;
    taken
        .or_else(inside)
        .or_else(called)
        .or_else(quoted)
        .or_else(told)
        .or_else(|| named_by_use(generation, targets, sites))
}

/// Neither a member nor a type parameter has the name of the type or the function around it, and none of them that of
/// another one there. In a type, its members come before the parameters of its head.
fn is_like_its_type(generation: &Generation, at: Declared, facts: &FileFacts, decl: &Decl, name: &str) -> bool {
    let has_parameter = |of: DeclId| {
        let behind = facts.decls.as_slice()[of.index() + 1..].iter().take(facts.type_parameters(of));
        behind.into_iter().any(|parameter| facts.text(parameter.name) == name)
    };
    // Another part of a type can have the member as well.
    let declares = |unit| {
        let (reader, ty) = (generation.reader(), ThingKey::new(unit, at.file, decl.path));
        let has = |meaning| !reader.members(ty, meaning, Name::new(name)).found.is_empty();
        has(Meaning::VALUE) || has(Meaning::TYPE)
    };
    if has_parameter(at.decl) || is_type(decl.kind) && generation.unit(at.file).is_some_and(declares) {
        return true;
    }
    // `_` stands for nothing, and a record makes `Deconstruct` for itself.
    let is_visible = decl.flags.has(Flags::MEMBER) || is_type(decl.kind);
    if name == "_" || is_visible && is_looked_for(facts, decl, name) {
        return true;
    }
    let is_member = decl.flags.has(Flags::MEMBER);
    let is_of_head = facts.scopes[decl.scope].kind == ScopeKind::Head;
    let Some(owner) = facts.scopes[decl.scope].decl.filter(|_| is_member || is_of_head) else { return false };
    let around = &facts.decls[owner];
    let is_parameter = decl.flags.has(Flags::TYPE_PARAMETER);
    (is_member || is_parameter) && facts.text(around.name) == name
        || is_member && (has_parameter(owner) || csharp_is_of_object(Name::new(name)))
        || is_of_head && is_type(around.kind) && generation.has_member(at.file, around.path, Name::new(name))
}

/// Whether the namespace of a type has something else of the name.
fn is_beside(generation: &Generation, at: Declared, facts: &FileFacts, decl: &Decl, name: &str) -> bool {
    if !is_type(decl.kind) || decl.flags.has(Flags::LOCAL) {
        return false;
    }
    let Some(unit) = generation.unit(at.file) else { return false };
    let (reader, around) = (generation.reader(), ThingKey::new(unit, at.file, decl.container));
    let is_there = |name| !reader.members(around, Meaning::TYPE, name).found.is_empty();
    // A namespace that holds the code counts before whatever a `using` brings.
    is_there(facts.known_as(at.decl, name)) || is_space(generation, Name::new(name))
}

/// Whether some namespace of the project has a name.
fn is_space(generation: &Generation, name: Name) -> bool {
    generation.mentions().of([About::Name(name)]).into_iter().any(|file| {
        generation.facts(file).is_some_and(|facts| {
            let is_one = |at| matches!(facts.uses[at].place, Place::Declaration(id) if facts.decls[id].kind == DeclKind::Namespace);
            uses_of(facts, name).any(is_one)
        })
    })
}

/// A variable cannot have the name of one in a block around its own or inside of that, also where nobody uses either.
fn in_function(facts: &FileFacts, decl: &Decl, name: Name) -> Option<UseId> {
    let is_variable = |decl: &Decl| {
        let is_other = decl.flags.has(Flags::MEMBER) || decl.flags.has(Flags::TYPE_PARAMETER);
        decl.flags.has(Flags::LOCAL) && !is_other && decl.kind != DeclKind::Label
    };
    if !is_variable(decl) {
        return None;
    }
    let span = |decl: &Decl| facts.scopes[decl.scope].span;
    uses_of(facts, name).find(|at| {
        let Place::Declaration(other) = facts.uses[*at].place else { return false };
        let other = &facts.decls[other];
        is_variable(other) && (span(other).contains(decl.span) || span(decl).contains(other.span))
    })
}

/// A label with the new name in a call that could then mean the function of a parameter, or a function of the same name with
/// such a parameter that a label could then mean.
fn in_calls(generation: &Generation, facts: &FileFacts, decl: &Decl, sites: &[Site], name: Name) -> Option<Doubt> {
    let function = facts.scopes[decl.scope].decl.filter(|_| decl.flags.has(Flags::PARAMETER))?;
    // A constructor is spelled like its type, and known by another name.
    let function = facts.decls[function].name;
    let (called, known) = (facts.text(function), facts.name(function));
    let is_label = |site: &Site| {
        let there = generation.facts(site.file);
        there.is_some_and(|there| matches!(there.uses[site.at].place, Place::Argument(_)))
    };
    let has_labels = sites.iter().any(is_label);
    // The index of names leaves out those of parameters.
    generation.mentions().of([About::Name(name), About::Name(known)]).into_iter().find_map(|file| {
        let there = generation.facts(file)?;
        let is_met = |at: &UseId| match there.uses[*at].place {
            Place::Argument(call) => {
                let (Term::Call { callee, .. } | Term::Construct(callee, _)) = there.terms[call] else { return true };
                name_in(there, callee).is_none_or(|id| there.text(there.uses[id].name) == called)
            }
            Place::Declaration(other) if has_labels => {
                let other = &there.decls[other];
                let function = there.scopes[other.scope].decl.filter(|_| other.flags.has(Flags::PARAMETER));
                function.is_some_and(|function| there.text(there.decls[function].name) == called)
            }
            _ => false,
        };
        let at = uses_of(there, name).find(is_met)?;
        Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
    })
}

/// A string in the head of a function that says the name of a parameter: `[NotNullIfNotNull("text")]`.
fn in_attributes(file: FileId, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    if !decl.flags.has(Flags::PARAMETER) {
        return None;
    }
    let scope = &facts.scopes[decl.scope];
    let is_head = |start: u32| scope.span.start <= start && (scope.body <= scope.span.start || start < scope.body);
    let (_, at) = facts.quotes.iter().find(|(name, at)| *name == decl.name && is_head(at.start))?;
    Some(Doubt { kind: DoubtKind::Quoted(*at), file, at: None })
}

/// A parameter with a type in a function literal for a package, which can look for the value by its name:
/// `app.MapGet("/orders/{id}", (int id) => ...)`.
fn bound_by_name(generation: &Generation, file: FileId, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    let Typing::Written(ty) = decl.typing else { return None };
    if !decl.flags.has(Flags::PARAMETER) || facts.scopes[decl.scope].decl.is_some() {
        return None;
    }
    let signature = facts.signatures.iter().find(|(_, each)| facts.list(each.params).contains(&ty))?.0;
    let literal = facts.terms.iter().find(|(_, term)| **term == Term::Function(signature))?.0;
    let callee = facts.terms.iter().find_map(|(_, term)| match *term {
        Term::Call { callee, args } if facts.list(args).contains(&literal) => Some(callee),
        _ => None,
    })?;
    let at = name_in(facts, callee)?;
    let is_outside = generation.results(file)?.of(at) == Resolution::External;
    is_outside.then_some(Doubt { kind: DoubtKind::Outside, file, at: Some(at) })
}

/// A use that also gives its name to something: `new { box.Size }` makes a property, and `(size, 1)` an element that others
/// can call `size`.
fn named_by_use(generation: &Generation, targets: &HashSet<Declared>, sites: &[Site]) -> Option<Doubt> {
    sites.iter().find_map(|site| {
        let facts = generation.facts(site.file)?;
        let span = facts.uses[site.at].span;
        let near = facts.uses.as_slice()[site.at.index()..].iter().take_while(|each| each.span == span);
        let mut made = near.filter_map(|each| match each.place {
            Place::Declaration(decl) => Some(Declared { file: site.file, decl }),
            _ => None,
        });
        let first = made.next().filter(|first| !targets.contains(first))?;
        // An element of a tuple can also be called by its place, so its token declares two names. Nobody outside sees them,
        // and beside a variable an edit can write the old one: `(size: width, 1)`.
        let is_element = made.next().is_some();
        let is_free = is_element && facts.uses[site.at].place == Place::Bare
            || is_element && {
                let uses = references(generation, first, Purpose::Read, 1);
                let is_spelled = |each: &Site| {
                    let there = generation.facts(each.file);
                    there.is_none_or(|there| {
                        there.name(there.uses[each.at].name) == facts.name(facts.uses[site.at].name)
                    })
                };
                !uses.sites.iter().any(is_spelled) && uses.is_complete()
            };
        (!is_free).then_some(Doubt { kind: DoubtKind::SharedToken, file: site.file, at: Some(site.at) })
    })
}
