//! What else can use a declaration of Ruby than the places that spell its name, and what keeps the name as it is.
//!
//! | Declaration | A new name is refused if |
//! |---|---|
//! | variable | its token is a keyword as well, or code asks for variables by their names |
//! | keyword | an unknown method can take the place of its method, or `super` passes it on |
//! | `@name` | a word makes a method out of it, or a class from outside can use it |
//! | constant | the name of a file or a folder promises it, others own the module around it, or a text spells it |
//! | method | a word makes it, Ruby or a library calls it, or a related class has one of the name |

use std::collections::HashSet;

use super::references::roles;
use super::{is_type, Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::{flags::ruby as marks, Decl, FileFacts, Flags, Meaning, UseId, ROOT_PATH};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::ruby::{is_filled, Kin};
use crate::engine::resolve::{ImportTarget, Resolution};
use crate::engine::tables::{FileId, Symbol};

/// Methods that Ruby, its library or a test library calls by their names.
const CALLED_BY_OTHERS: &str = "autorun call change class clone coerce const_missing down dup each encode_with eql? exception extended freeze \
    hash included inherited init_with initialize initialize_copy inspect marshal_dump marshal_load method method_added \
    method_missing new perform prepended respond_to_missing? run send setup teardown to_a to_ary to_h to_hash to_i to_int to_json \
    to_proc to_s to_str to_sym up backtrace";
/// Those are methods of libraries by the start of their names.
const STARTS: [&str; 3] = ["test_", "before_", "after_"];
/// Classes and modules that Ruby has itself.
const OF_RUBY: &str = "Array BasicObject Binding Class Comparable Complex Data Date DateTime Dir Encoding Enumerable Enumerator Exception \
    FalseClass Fiber File Float Hash IO Integer Kernel Marshal MatchData Math Method Module NilClass Numeric Object ObjectSpace Proc \
    Process Queue Random Range Rational Regexp Set StandardError String Struct Symbol Thread Time TrueClass";
/// Calls by which code finds variables by their names, or hands all of them on.
const LOOKING: [&str; 5] = ["binding", "eval", "instance_eval", "local_variable_get", "local_variable_set"];

fn at(generation: &Generation, kind: DoubtKind, at: Declared) -> Option<Doubt> {
    let own = generation.facts(at.file)?.declaring_use(at.decl);
    Some(Doubt { kind, file: at.file, at: own })
}

fn is_object_variable(facts: &FileFacts, decl: &Decl) -> bool {
    decl.flags.has(Flags::MEMBER) && facts.text(decl.name).starts_with('@')
}

/// A gem that adds to a module of the project can use it as well, and somebody else includes one that nobody here does. And
/// one object has one `@name`, whichever of its classes and modules write it.
pub(crate) fn unlisted(generation: &Generation, target: Declared) -> Option<Doubt> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    if is_filled(target.file, facts, generation.reader(), decl) {
        return at(generation, DoubtKind::Outside, target);
    }
    if !decl.flags.has(Flags::MEMBER) || decl.meaning == Meaning::TYPE {
        return None;
    }
    let kin = Kin::of(target.file, facts, generation.reader(), decl)?;
    if kin.is_for_others() {
        return at(generation, DoubtKind::Outside, target);
    }
    let name = Some(facts.name(decl.name)).filter(|_| is_object_variable(facts, decl))?;
    let other = kin.beside(Meaning::VALUE, name).first().map(|item| item.symbol).or_else(|| kin.apart(name))?;
    at(generation, DoubtKind::Linked, Declared::of_symbol(generation, other)?)
}

pub(crate) fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    targets: &HashSet<Declared>,
    sites: &[Site],
    new_name: &str,
) -> Option<Doubt> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    let text = facts.text(decl.name);
    let refused = |kind| at(generation, kind, target);
    // `f(size:)` is a keyword and a variable, and `size += 1` runs two methods.
    let shared = sites.iter().find(|site| generation.facts(site.file).is_some_and(|facts| roles(facts, site.at).len() > 1));
    if let Some(site) = shared {
        return Some(Doubt { kind: DoubtKind::SharedToken, file: site.file, at: Some(site.at) });
    }
    let sigil = |text: &str| text.len() - text.trim_start_matches(['@', '$']).len();
    let is_constant = |text: &str| text.starts_with(char::is_uppercase);
    if sigil(text) != sigil(new_name) || is_constant(text) != is_constant(new_name) {
        return refused(DoubtKind::Fixed);
    }
    if let Some(hidden) = hiding(generation, target, sites, Name::new(new_name)) {
        return Some(hidden);
    }
    match () {
        _ if decl.flags.has(Flags::LOCAL) => variable(generation, target, facts, decl),
        _ if text.starts_with('$') => refused(DoubtKind::Fixed),
        _ if is_object_variable(facts, decl) => object_variable(generation, target, facts, decl),
        _ if decl.meaning == Meaning::TYPE || is_type(decl.kind) => constant(generation, targets, target, facts, decl),
        _ => method(generation, targets, target, facts, decl),
    }
}

/// A variable of the new name around a call, which then means the variable. Or the other way around: what has the new name in
/// the scope of a variable, which can be a call.
fn hiding(generation: &Generation, target: Declared, sites: &[Site], name: Name) -> Option<Doubt> {
    let (own, decl) = (generation.facts(target.file)?, target.get(generation)?);
    if decl.flags.has(Flags::LOCAL) {
        let around = own.scopes[decl.scope].span;
        let (at, _) = own.uses.iter().find(|(_, each)| own.name(each.name) == name && around.contains(each.span))?;
        return Some(Doubt { kind: DoubtKind::Captured, file: target.file, at: Some(at) });
    }
    let is_hidden = |site: &&Site| {
        let Some(facts) = generation.facts(site.file) else { return true };
        let span = facts.uses[site.at].span;
        let mut variables = facts.decls.iter().filter(|(_, other)| other.flags.has(Flags::LOCAL) && facts.name(other.name) == name);
        variables.any(|(_, other)| facts.scopes[other.scope].span.contains(span))
    };
    let site = sites.iter().find(is_hidden)?;
    Some(Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) })
}

fn variable(generation: &Generation, target: Declared, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    // Only names with this mark can stand twice in one list.
    if facts.text(decl.name).starts_with('_') {
        return at(generation, DoubtKind::Fixed, target);
    }
    let around = facts.scopes[decl.scope].span;
    let looking = LOOKING.map(Name::new);
    let looks = facts.uses.iter().find(|(_, each)| looking.contains(&facts.name(each.name)) && around.contains(each.span));
    if let Some((id, _)) = looks {
        return Some(Doubt { kind: DoubtKind::Exposed, file: target.file, at: Some(id) });
    }
    let method = facts.scopes[decl.scope].decl.filter(|_| decl.flags.has(Flags::PARAMETER))?;
    let (owner, own) = (Declared { decl: method, ..target }, &facts.decls[method]);
    if marks::passes_all(own.flags) {
        return at(generation, DoubtKind::Linked, owner);
    }
    let Some(kin) = Kin::of(target.file, facts, generation.reader(), own) else {
        return at(generation, DoubtKind::Outside, owner).filter(|_| own.container != ROOT_PATH);
    };
    // Each class sets its objects up in its own way, but can leave the rest to the one above.
    let is_set_up = facts.text(own.name) == "initialize";
    let mut others = kin.beside(Meaning::VALUE, facts.name(own.name)).into_iter();
    if let Some(other) = others.find(|item| !is_set_up || marks::passes_all(item.flags)) {
        return linked(generation, other.symbol);
    }
    at(generation, DoubtKind::Outside, owner).filter(|_| kin.has_outside())
}

fn linked(generation: &Generation, other: Symbol) -> Option<Doubt> {
    at(generation, DoubtKind::Linked, Declared::of_symbol(generation, other)?)
}

fn object_variable(generation: &Generation, target: Declared, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    let Some(kin) = Kin::of(target.file, facts, generation.reader(), decl) else {
        return at(generation, DoubtKind::Outside, target);
    };
    if kin.has_outside() {
        return at(generation, DoubtKind::Outside, target);
    }
    // `attr_reader :size` reads `@size`.
    let name = Name::new(facts.text(decl.name).trim_start_matches('@'));
    let mut made = kin.own(Meaning::VALUE, name).into_iter().chain(kin.beside(Meaning::VALUE, name));
    linked(generation, made.find(|item| marks::made(item.flags))?.symbol)
}

/// The words of a name in lower case, without what stands between them: `billing_plan` and `BillingPlan`.
fn plain(name: &str) -> String {
    name.chars().filter(|each| *each != '_').flat_map(char::to_lowercase).collect()
}

fn constant(
    generation: &Generation,
    targets: &HashSet<Declared>,
    target: Declared,
    facts: &FileFacts,
    decl: &Decl,
) -> Option<Doubt> {
    let text = facts.text(decl.name);
    let refused = |kind| at(generation, kind, target);
    if decl.container == ROOT_PATH && OF_RUBY.split_whitespace().any(|name| name == text) {
        return refused(DoubtKind::Fixed);
    }
    // Others can open the same module in one of theirs.
    let around = facts.scopes[decl.scope].decl.map(|around| &facts.decls[around]).filter(|_| is_type(decl.kind));
    let is_theirs = around.is_some_and(|around| is_filled(target.file, facts, generation.reader(), around));
    if is_theirs || is_in_outside(generation, target, facts) {
        return refused(DoubtKind::Outside);
    }
    // An autoloader makes `Plan` out of `plan.rb`, and never `PLAN`.
    let is_loaded = text.contains(char::is_lowercase);
    let promised = Some(()).filter(|_| is_loaded).and_then(|_| promising_file(generation, targets, text, is_type(decl.kind)));
    if let Some(file) = promised {
        return Some(Doubt { kind: DoubtKind::FileName, file, at: None });
    }
    let name = facts.name(decl.name);
    // `class_name: "Plan"` is a class for everybody, `const_get("LIMIT")` a constant only for this call.
    let looks = |facts: &FileFacts| facts.names.iter().any(|(_, name)| name == Name::new("const_get"));
    let quoted = generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let facts = generation.facts(file).filter(|facts| is_type(decl.kind) || looks(facts))?;
        let (_, at) = facts.quotes.iter().find(|(quoted, _)| facts.name(*quoted) == name)?;
        Some(Doubt { kind: DoubtKind::Quoted(*at), file, at: None })
    });
    quoted.or_else(|| linked(generation, Kin::of(target.file, facts, generation.reader(), decl)?.beside(Meaning::TYPE, name).first()?.symbol))
}

/// Whether what stands before `::` in the name of a definition is not of the project.
fn is_in_outside(generation: &Generation, target: Declared, facts: &FileFacts) -> bool {
    let is_outside = |own: UseId| {
        let before = UseId::new(own.index().checked_sub(1)?);
        let is_before = facts.uses[before].span.end + 2 == facts.uses[own].span.start;
        Some(is_before && generation.results(target.file)?.of(before) == Resolution::External)
    };
    facts.declaring_use(target.decl).and_then(is_outside).unwrap_or(false)
}

/// A file that an autoloader reads for the constant, because its name or the one of its folder says so. Nobody has to promise
/// what code loads by a path.
fn promising_file(generation: &Generation, own: &HashSet<Declared>, name: &str, is_module: bool) -> Option<FileId> {
    let name = plain(name);
    let leads_to = |from: &FileId, file| {
        let (facts, leads) = (generation.facts(*from)?, generation.imports(*from)?);
        Some(facts.imports.iter().any(|(id, _)| leads.targets_of(id).any(|target| target == ImportTarget::File(file))))
    };
    let is_loaded = |file| generation.listed().iter().any(|from| leads_to(from, file).unwrap_or(false));
    let is_test = |path: &str| path.split('/').any(|part| matches!(part, "test" | "spec"));
    let stem = |path: &str| path.rsplit('/').next().and_then(|file| file.split('.').next()).map(plain);
    let own = own.iter().map(|each| each.file).filter(|file| stem(&generation.file(*file).path).as_ref() == Some(&name));
    let is_inside = |file: &FileId| {
        let mut folders = generation.file(*file).path.rsplit('/').skip(1);
        folders.any(|folder| plain(folder) == name) && generation.facts(*file).is_some()
    };
    let inside = generation.listed().iter().copied().filter(|file| is_module && is_inside(file));
    own.chain(inside).filter(|file| !is_test(&generation.file(*file).path) && !is_loaded(*file)).min()
}

fn method(
    generation: &Generation,
    targets: &HashSet<Declared>,
    target: Declared,
    facts: &FileFacts,
    decl: &Decl,
) -> Option<Doubt> {
    let (text, name) = (facts.text(decl.name), facts.name(decl.name));
    let refused = |kind| at(generation, kind, target);
    let is_known = CALLED_BY_OTHERS.split_whitespace().any(|known| known == text) || STARTS.iter().any(|start| text.starts_with(start));
    // The name of `def size=(value)` is `size=`, and an operator has no other.
    // `Box.name` is the name of the class.
    let is_known = is_known || text == "name" && decl.flags.has(Flags::STATIC);
    if is_known || name != Name::new(text) || !text.starts_with(|first: char| first.is_alphabetic() || first == '_') {
        return refused(DoubtKind::Fixed);
    }
    if marks::made(decl.flags) {
        return refused(DoubtKind::Generated);
    }
    let everybody = generation.reader().givers(name).map(|(_, symbol)| symbol);
    let Some(kin) = Kin::of(target.file, facts, generation.reader(), decl) else {
        if decl.container != ROOT_PATH {
            return refused(DoubtKind::Outside);
        }
        // Every object has a method of the program itself.
        let mut others = everybody.filter_map(|symbol| Declared::of_symbol(generation, symbol));
        return at(generation, DoubtKind::Linked, others.find(|other| !targets.contains(other))?);
    };
    if let Some(other) = kin.beside(Meaning::VALUE, name).into_iter().chain(kin.own(Meaning::VALUE, name)).find(|item| {
        !Declared::of_symbol(generation, item.symbol).is_some_and(|other| targets.contains(&other))
    }) {
        return linked(generation, other.symbol);
    }
    refused(DoubtKind::Outside).filter(|_| kin.has_outside())
}
