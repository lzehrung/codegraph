//! What belongs to a Go declaration besides its uses.

use super::new_names::members_of;
use super::{Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::{go, Decl, DeclKind, FileFacts, Flags};
use crate::engine::generation::Generation;

/// No form works out a name, but the language itself starts `main` and `init`. An interface of another module can need an
/// exported method, and nobody here knows which one: `suite.Run` of testify calls `SetupTest`. A struct converted to one of
/// another module, as in `image.Point(value)`, has to keep the names of its fields as well, which nothing here sees.
pub(crate) fn unproven(generation: &Generation, facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    if decl.flags.has(Flags::METHOD) {
        let is_asked_for = || is_asked_for(generation, facts, decl);
        return if decl.flags.has(Flags::EXPORTED) {
            Some(DoubtKind::Outside)
        } else {
            is_asked_for().then_some(DoubtKind::Alike)
        };
    }
    let name = facts.text(decl.name);
    let is_main = name == "main" && facts.package.is_some_and(|package| facts.text(package) == "main");
    let is_started = decl.kind == DeclKind::Function && !decl.flags.has(Flags::MEMBER) && (is_main || name == "init");
    is_started.then_some(DoubtKind::Fixed)
}

/// Whether an interface of the package has the method. A type fits it without saying so, also one that only embeds the type
/// of the method. A lower-case name of another package is another name.
fn is_asked_for(generation: &Generation, facts: &FileFacts, method: &Decl) -> bool {
    let named = members_of(generation, facts.name(method.name), Vec::new());
    let own = named.iter().find(|(_, _, each)| std::ptr::eq(*each, method)).map(|(file, ..)| generation.unit(*file));
    let arity = |facts: &FileFacts, decl: &Decl| {
        decl.signature.map(|id| (facts.signatures[id].min_args, facts.signatures[id].max_args))
    };
    let method = arity(facts, method);
    named.iter().any(|(file, _, each)| {
        each.flags.has(Flags::SIGNATURE)
            && own == Some(generation.unit(*file))
            && generation.facts(*file).is_some_and(|facts| method.zip(arity(facts, each)).is_none_or(|(a, b)| a == b))
    })
}

/// A use in another package that a name in lower case hides the declaration from.
pub(crate) fn hidden(generation: &Generation, target: Declared, sites: &[Site], name: &str) -> Option<Doubt> {
    let is_hidden = target.get(generation)?.flags.has(Flags::EXPORTED) && !go::is_exported(name);
    let unit = generation.unit(target.file);
    let site = sites.iter().find(|site| is_hidden && generation.unit(site.file) != unit)?;
    Some(Doubt { kind: DoubtKind::Hidden, file: site.file, at: Some(site.at) })
}
