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
use crate::engine::facts::ruby::{sent_to, ANY_KEY};
use crate::engine::facts::{flags::ruby as marks, is_own_file, Decl, DeclId, FileFacts, Flags, Manner, Meaning, Place, ScopeId, Usage, UseId, ROOT_PATH};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::ruby::{is_filled, Kin};
use crate::engine::resolve::{ImportTarget, Reason, Resolution};
use crate::engine::tables::{FileId, Symbol};

/// Methods that Ruby, its library or a test library calls by their names, by what they are for.
const CALLED_BY_OTHERS: [&str; 10] = [
    // Every object has these, and whoever has an object of any class calls them.
    "display enum_for extend freeze frozen? inspect instance_of? instance_variable_get instance_variable_set instance_variables is_a? \
        itself kind_of? method methods nil? object_id public_send send singleton_class tap then to_enum",
    // An object is made, copied, compared, or has no such method.
    "allocate clone coerce dup eql? equal? hash initialize initialize_clone initialize_copy initialize_dup method_missing new \
        respond_to? respond_to_missing? succ",
    // A class or a module changes.
    "append_features const_added const_missing extend_object extended included inherited method_added method_removed \
        method_undefined prepend_features prepended singleton_method_added singleton_method_removed singleton_method_undefined",
    // One value stands for another: `"#{row}"`, `[*row]`, `go(&row)`, `File.open(row)`.
    "as_json to_a to_ary to_c to_d to_f to_h to_hash to_i to_int to_io to_json to_key to_model to_open to_param to_partial_path \
        to_path to_proc to_r to_regexp to_s to_set to_str to_sym to_yaml",
    // `row.(1)`, `{ row: row }.dig(:row, :size)`, `case row in {size:}`, `list[row]`
    "begin call deconstruct deconstruct_keys dig each end exclude_end? yield",
    // A mistake is raised and shown.
    "backtrace backtrace_locations cause detailed_message exception full_message message set_backtrace",
    // Something is printed or stored.
    "_dump _load encode_with init_with inspect json_creatable? json_create marshal_dump marshal_load pretty_print \
        pretty_print_cycle pretty_print_inspect pretty_print_instance_variables yaml_tag",
    // An object stands for a file.
    "binmode close closed? each_byte each_char each_line eof eof? external_encoding fileno flush getbyte getc gets isatty pos read \
        read_nonblock readline readlines readpartial rewind seek tty? ungetbyte ungetc write write_nonblock",
    // A test library runs it.
    "autorun does_not_match? failure_message failure_message_when_negated matches? setup supports_block_expectations? teardown",
    // A framework runs it.
    "change down perform send up",
];
/// Those are methods of libraries by the start of their names.
const STARTS: [&str; 3] = ["test_", "before_", "after_"];
/// Classes and modules that Ruby has itself.
const OF_RUBY: &str = "Array BasicObject Binding Class Comparable Complex Data Date DateTime Dir Encoding Enumerable Enumerator Exception \
    FalseClass Fiber File Float Hash IO Integer Kernel Marshal MatchData Math Method Module NilClass Numeric Object ObjectSpace Proc \
    Process Queue Random Range Rational Regexp Set StandardError String Struct Symbol Thread Time TrueClass";
/// Calls by which code finds variables by their names, or hands all of them on.
const LOOKING: [&str; 7] =
    ["binding", "eval", "instance_eval", "local_variable_defined?", "local_variable_get", "local_variable_set", "local_variables"];

fn at(generation: &Generation, kind: DoubtKind, at: Declared) -> Option<Doubt> {
    let own = generation.facts(at.file)?.declaring_use(at.decl);
    Some(Doubt { kind, file: at.file, at: own })
}

fn is_object_variable(facts: &FileFacts, decl: &Decl) -> bool {
    decl.flags.has(Flags::MEMBER) && facts.text(decl.name).starts_with('@')
}

/// A word that no rule took, in a file that spells the name. It can be the class above the code there, or a call that changes
/// what the name stands for.
fn unread_word(generation: &Generation, name: Name) -> Option<Doubt> {
    generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let (at, _) = generation.facts(file)?.uses.iter().find(|(_, each)| each.place == Place::Unplaced)?;
        Some(Doubt { kind: DoubtKind::OpenUse(Reason::Unsupported), file, at: Some(at) })
    })
}

/// A gem that adds to a module of the project can use it as well, and somebody else includes one that nobody here does. Keys
/// reach a method without a call that spells them. And one object has one `@name`, whichever of its classes and modules
/// write it.
pub(crate) fn unlisted(generation: &Generation, target: Declared) -> Option<Doubt> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    if let Some(unread) = Some(facts.name(decl.name)).filter(|_| !decl.flags.has(Flags::LOCAL)).and_then(|name| unread_word(generation, name)) {
        return Some(unread);
    }
    if is_filled(target.file, facts, generation.reader(), decl) {
        return at(generation, DoubtKind::Outside, target);
    }
    // `/(?<size>\d+)/ =~ text` writes it, and no token spells that.
    if marks::captured(decl.flags) {
        return at(generation, DoubtKind::OpenUse(Reason::Unsupported), target);
    }
    if decl.flags.has(Flags::PARAMETER) {
        let method = &facts.decls[facts.scopes[decl.scope].decl?];
        let file = handing_keys(generation, facts.text(method.name))?;
        return Some(Doubt { kind: DoubtKind::HandedOn, file, at: None });
    }
    if !decl.flags.has(Flags::MEMBER) || decl.meaning == Meaning::TYPE {
        return None;
    }
    // `run("size")` beside `public_send(action)`
    let sends = |facts: &FileFacts| facts.bases.iter().any(|base| base.of == sent_to());
    if let Some(text) = Some(()).filter(|_| decl.flags.has(Flags::METHOD)).and_then(|_| quoted(generation, facts.name(decl.name), sends)) {
        return Some(text);
    }
    let Some(kin) = Kin::of(target.file, facts, generation.reader(), decl) else {
        // `def row.size`: nobody knows who else has the object. A group of tests has its methods for itself.
        let is_of_object = decl.flags.has(Flags::METHOD) && is_own_file(decl.container) && facts.scopes[decl.scope].container != decl.container;
        return at(generation, DoubtKind::Outside, target).filter(|_| is_of_object);
    };
    if kin.is_for_others() {
        return at(generation, DoubtKind::Outside, target);
    }
    let name = Some(facts.name(decl.name)).filter(|_| is_object_variable(facts, decl))?;
    let other = kin.beside(Meaning::VALUE, name).first().map(|item| item.symbol).or_else(|| kin.apart(name))?;
    at(generation, DoubtKind::Linked, Declared::of_symbol(generation, other)?)
}

/// The name of a class, a module or a constant with those of the modules around it, as in `RuboCop::Cop::Base`.
pub(crate) fn exported_as(facts: &FileFacts, id: DeclId) -> Option<String> {
    let decl = Some(&facts.decls[id]).filter(|decl| is_type(decl.kind) || decl.meaning == Meaning::TYPE)?;
    let around = facts.scopes_from(decl.scope).filter_map(|(_, scope)| scope.decl.filter(|around| is_type(facts.decls[*around].kind)));
    let mut around: Vec<_> = around.collect();
    // `class << self` is a scope of the same class.
    around.dedup();
    let mut names: Vec<_> = std::iter::once(id).chain(around).map(|each| written(facts, each)).collect();
    names.reverse();
    Some(names.concat().join("::"))
}

/// The parts of a name as a definition writes it: `class Kit::Box`.
fn written<'f>(facts: &'f FileFacts, id: DeclId) -> Vec<&'f str> {
    let uses = facts.uses.as_slice();
    let mut names = vec![facts.text(facts.decls[id].name)];
    let mut at = facts.declaring_use(id).map_or(0, |own| own.index());
    while let Some(before) = at.checked_sub(1).filter(|before| uses[*before].span.end + 2 == uses[at].span.start && uses[*before].usage == Usage::Type) {
        names.push(facts.text(uses[before].name));
        at = before;
    }
    names.reverse();
    names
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
    // Nobody can tell what a text means that the parser does not understand.
    let mut files = sites.iter().map(|site| site.file).chain([target.file]);
    if let Some(file) = files.find(|file| generation.facts(*file).is_none_or(|facts| !facts.errors.is_empty())) {
        return Some(Doubt { kind: DoubtKind::SyntaxError, file, at: None });
    }
    // `f(size:)` is a keyword and a variable, as is `in {size:}`, and `size += 1` runs two methods.
    let places = sites.iter().map(|site| (site.file, site.at)).chain(facts.declaring_use(target.decl).map(|own| (target.file, own)));
    let is_shared = |(file, at): &(FileId, UseId)| generation.facts(*file).is_some_and(|facts| roles(facts, *at).len() > 1);
    if let Some((file, at)) = places.into_iter().find(is_shared) {
        return Some(Doubt { kind: DoubtKind::SharedToken, file, at: Some(at) });
    }
    let sigil = |text: &str| text.len() - text.trim_start_matches(['@', '$']).len();
    let is_constant = |text: &str| text.starts_with(char::is_uppercase);
    if sigil(text) != sigil(new_name) || is_constant(text) != is_constant(new_name) {
        return refused(DoubtKind::Fixed);
    }
    if let Some(hidden) = hiding(generation, target, sites, Name::new(new_name)) {
        return Some(hidden);
    }
    let class = if is_type(decl.kind) { Some(decl) } else { facts.scopes[decl.scope].decl.map(|around| &facts.decls[around]) };
    let class = class.filter(|class| is_type(class.kind) && !decl.flags.has(Flags::LOCAL));
    if class.is_some_and(|class| is_of_library(generation, facts.text(class.name))) {
        return refused(DoubtKind::Outside);
    }
    match () {
        _ if decl.flags.has(Flags::LOCAL) => variable(generation, target, facts, decl),
        _ if text.starts_with('$') => refused(DoubtKind::Fixed),
        _ if is_object_variable(facts, decl) => object_variable(generation, target, facts, decl),
        _ if decl.meaning == Meaning::TYPE || is_type(decl.kind) => constant(generation, targets, target, facts, decl),
        _ => method(generation, targets, target, facts, decl),
    }
}

/// Whether the project opens a class that a library declares: `require "net/http"` beside `class HTTP`.
fn is_of_library(generation: &Generation, class: &str) -> bool {
    let class = plain(class);
    let loads = |from: &FileId| {
        let (facts, leads) = (generation.facts(*from)?, generation.imports(*from)?);
        // The second one only loads the first.
        let loaded = |from: &str| if from == "net/https" { plain("http") } else { plain(from.rsplit('/').next().unwrap_or(from)) };
        let mut named = facts.imports.iter().filter(|(_, import)| loaded(&import.from) == class);
        named.find(|(id, _)| leads.targets_of(*id).any(|target| target == ImportTarget::Outside))
    };
    generation.listed().iter().any(|from| loads(from).is_some())
}

/// Whether a place stands in a scope or further inside.
fn is_in(facts: &FileFacts, scope: ScopeId, id: UseId) -> bool {
    facts.scopes_from(facts.uses[id].scope).any(|(each, _)| each == scope)
}

/// A variable of the new name around a call, which then means the variable. Or the other way around: what has the new name in
/// the scope of a variable, which can be a call.
fn hiding(generation: &Generation, target: Declared, sites: &[Site], name: Name) -> Option<Doubt> {
    let (own, decl) = (generation.facts(target.file)?, target.get(generation)?);
    if decl.flags.has(Flags::LOCAL) {
        let (at, _) = own.uses.iter().find(|(id, each)| own.name(each.name) == name && is_in(own, decl.scope, *id))?;
        return Some(Doubt { kind: DoubtKind::Captured, file: target.file, at: Some(at) });
    }
    let is_hidden = |site: &&Site| {
        let Some(facts) = generation.facts(site.file) else { return true };
        if facts.uses[site.at].manner != Manner::Alone {
            return false;
        }
        let mut variables = facts.decls.iter().filter(|(_, other)| other.flags.has(Flags::LOCAL) && facts.name(other.name) == name);
        variables.any(|(_, other)| is_in(facts, other.scope, site.at))
    };
    let site = sites.iter().find(is_hidden)?;
    Some(Doubt { kind: DoubtKind::Captured, file: site.file, at: Some(site.at) })
}

fn variable(generation: &Generation, target: Declared, facts: &FileFacts, decl: &Decl) -> Option<Doubt> {
    // Only names with this mark can stand twice in one list.
    if facts.text(decl.name).starts_with('_') || marks::captured(decl.flags) {
        return at(generation, DoubtKind::Fixed, target);
    }
    let looking = LOOKING.map(Name::new);
    let looks = facts.uses.iter().find(|(id, each)| looking.contains(&facts.name(each.name)) && is_in(facts, decl.scope, *id));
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

/// A file that gives a method keys without spelling them: `go(**row)`, `go(...)`, `alias run go`.
fn handing_keys(generation: &Generation, method: &str) -> Option<FileId> {
    let names = [method, if method == "initialize" { "new" } else { method }].map(Name::new);
    let gives = |file: &FileId| {
        let Some(facts) = generation.facts(*file) else { return true };
        let mut any = facts.use_names.iter().filter(|(key, _)| facts.name(*key) == Name::new(ANY_KEY));
        any.any(|(_, called)| names.contains(&facts.name(*called)))
    };
    generation.mentions().of(names.map(About::Name)).into_iter().find(gives)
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
    quoted(generation, name, |facts| is_type(decl.kind) || looks(facts)).or_else(|| linked(generation, Kin::of(target.file, facts, generation.reader(), decl)?.beside(Meaning::TYPE, name).first()?.symbol))
}

/// A text that is nothing but the name, in one of some files.
fn quoted(generation: &Generation, name: Name, counts: impl Fn(&FileFacts) -> bool) -> Option<Doubt> {
    generation.mentions().of([About::Name(name)]).into_iter().find_map(|file| {
        let facts = generation.facts(file).filter(|facts| counts(facts))?;
        let (_, at) = facts.quotes.iter().find(|(quoted, _)| facts.name(*quoted) == name)?;
        Some(Doubt { kind: DoubtKind::Quoted(*at), file, at: None })
    })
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
    let is_known = CALLED_BY_OTHERS.iter().flat_map(|names| names.split_whitespace()).any(|known| known == text) || STARTS.iter().any(|start| text.starts_with(start));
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
        let other = others.find(|other| !targets.contains(other)).and_then(|other| at(generation, DoubtKind::Linked, other));
        return other.or_else(|| quoted(generation, name, |_| true));
    };
    if let Some(other) = kin.at_top(name) {
        return linked(generation, other);
    }
    if kin.gets_computed_calls() {
        return refused(DoubtKind::Exposed);
    }
    if let Some(other) = kin.beside(Meaning::VALUE, name).into_iter().chain(kin.own(Meaning::VALUE, name)).find(|item| {
        !Declared::of_symbol(generation, item.symbol).is_some_and(|other| targets.contains(&other))
    }) {
        return linked(generation, other.symbol);
    }
    refused(DoubtKind::Outside).filter(|_| kin.has_outside())
}
