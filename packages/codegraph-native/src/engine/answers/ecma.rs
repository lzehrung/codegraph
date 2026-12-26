//! What belongs to an ECMAScript declaration besides its uses.

use super::parts::parts;
use super::renames::is_global;
use super::{Declared, DoubtKind, Purpose, Twins};
use crate::engine::facts::{is_inner, Decl, DeclId, DeclKind, FileFacts, Flags, Usage, UseId};
use crate::engine::generation::Generation;
use crate::engine::resolve;
use crate::engine::tables::FileId;

/// Overloads and merged declarations, also in other modules, and whatever one token declares together.
pub(crate) fn twins(generation: &Generation, target: Declared, purpose: Purpose) -> Twins {
    let Some(facts) = generation.facts(target.file) else { return Twins::default() };
    let decl = &facts.decls[target.decl];
    let of_file = |ids: Vec<DeclId>| -> Vec<_> {
        let others = ids.into_iter().filter(|other| *other != target.decl);
        others.map(|decl| Declared { decl, ..target }).collect()
    };
    // `const Shape` and `type Shape` are one symbol to the compiler, which takes a new name as a whole.
    let same_name = facts.same_name(target.decl);
    let (mut paired, mut beside) = if purpose == Purpose::Rename {
        (same_name, Vec::new())
    } else {
        let own = facts.namesakes(target.decl);
        same_name.into_iter().partition(|other| own.contains(other))
    };
    if purpose == Purpose::ReadMeaning {
        beside.clear();
    }
    // `constructor(private store: Store)` declares a parameter and a field with one token.
    paired.extend(facts.decls.iter().filter(|(_, other)| other.span == decl.span).map(|(id, _)| id));
    let (mut paired, beside) = (of_file(paired), of_file(beside));
    if !is_inner(decl) && !decl.flags.has(Flags::MEMBER) {
        paired.extend(parts(generation, target).into_iter().filter(|part| part.file != target.file));
    }
    Twins { paired, beside, rival: None }
}

/// The types that the compiler takes from the namespace `JSX`.
const JSX_TYPES: [&str; 9] = [
    "Element",
    "ElementAttributesProperty",
    "ElementChildrenAttribute",
    "ElementClass",
    "ElementType",
    "IntrinsicAttributes",
    "IntrinsicClassAttributes",
    "IntrinsicElements",
    "LibraryManagedAttributes",
];

/// Names that the compiler or the platform looks for. What else needs a member says `members`.
pub(crate) fn unproven(generation: &Generation, target: Declared) -> Option<DoubtKind> {
    let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
    let name = facts.text(decl.name);
    let scope = &facts.scopes[decl.scope];
    let is_member = decl.flags.has(Flags::MEMBER);
    let is_jsx = |decl: &Decl| decl.kind == DeclKind::Namespace && facts.text(decl.name) == "JSX";
    let is_in_jsx = |around: DeclId| is_jsx(&facts.decls[around]) && JSX_TYPES.contains(&name);
    // Elements call `React` by default.
    let is_constructor = decl.flags.has(Flags::METHOD) && name == "constructor";
    let is_react = name == "React" && !is_member && !decl.flags.has(Flags::LOCAL);
    if is_constructor || is_react || is_jsx(decl) || scope.decl.is_some_and(is_in_jsx) {
        return Some(DoubtKind::Fixed);
    }
    // `interface Window {}` in a script adds to the one of the platform.
    let is_mergeable = matches!(decl.kind, DeclKind::Interface | DeclKind::Namespace) && is_global(facts, decl);
    (is_mergeable && may_be_declared_outside(generation, target.file, decl)).then_some(DoubtKind::Linked)
}

/// Whether something from outside the project can declare the global name of a script as well: the platform, or a package
/// that the project asks for, as `@types/jquery` does.
pub(crate) fn may_be_declared_outside(generation: &Generation, file: FileId, decl: &Decl) -> bool {
    let is_of_platform = |facts: &FileFacts| facts.rules().platform_names.contains(&facts.name(decl.name));
    let path = &generation.file(file).path;
    generation.facts(file).is_none_or(is_of_platform)
        || resolve::ecma_modules::has_packages_around(&generation.reader(), path)
}

/// A type from outside can ask for any member, unless it only carries another type. Nobody knows what a function from
/// outside asks for, and most take anything.
pub(crate) fn asks_for(generation: &Generation, file: FileId, id: UseId, _: &str) -> bool {
    generation.facts(file).is_none_or(|facts| {
        let each = &facts.uses[id];
        !matches!(each.usage, Usage::Call(_)) && !resolve::ecma::is_carrier(facts.name(each.name))
    })
}
