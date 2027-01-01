//! Zig reads some names without writing them. Reflection never looks into a function's locals.

use super::new_names::uses_of;
use super::{Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::flags::zig as marks;
use crate::engine::facts::{is_inner, zig, Decl, FileFacts, Flags, Place, Unnamed};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;

pub(crate) fn unlisted(generation: &Generation, target: Declared) -> Option<Doubt> {
    let facts = generation.facts(target.file)?;
    let decl = &facts.decls[target.decl];
    if is_inner(decl) {
        return None;
    }
    let public = decl.flags.has(Flags::EXPORTED);
    let mentions = generation.mentions();
    if public {
        // A source we could not follow can refer back to any public name.
        let family = facts.language.family();
        if let Some(file) = mentions.of([About::Misses(family), About::Reaches(family)]).first() {
            return Some(Doubt { kind: DoubtKind::UnresolvedImport, file: *file, at: None });
        }
    }
    let kind = if marks::field(decl.flags) { zig::FIELDS } else { zig::DECLS };
    let keys = [kind, zig::COMPUTED].map(|key| About::Name(Name::new(key)));
    let file = mentions.of(keys).into_iter().find(|file| {
        *file == target.file || public && generation.facts(*file).is_some_and(|f| f.language == facts.language)
    })?;
    Some(Doubt { kind: DoubtKind::Exposed, file, at: None })
}

fn fixed(decl: &Decl, name: &str) -> bool {
    if is_inner(decl) {
        return false;
    }
    if decl.flags.has(Flags::MEMBER) {
        matches!(
            name,
            "format" | "formatNumber" | "jsonStringify" | "jsonParse" | "jsonParseFromValue" | "eql" | "hash"
        )
    } else {
        matches!(
            name,
            "main"
                | "panic"
                | "std_options"
                | "build"
                | "root"
                | "os"
                | "_start"
                | "wmain"
                | "WinMain"
                | "wWinMain"
                | "DllMain"
        )
    }
}

pub(crate) fn unproven(facts: &FileFacts, decl: &Decl) -> Option<DoubtKind> {
    if marks::label(decl.flags) {
        return Some(DoubtKind::Label);
    }
    (marks::abi(decl.flags) || fixed(decl, facts.text(decl.name))).then_some(DoubtKind::Fixed)
}

pub(crate) fn new_name(generation: &Generation, target: Declared, sites: &[Site], proposed: &str) -> Option<Doubt> {
    // In test name {} the header refers to a declaration and also selects the test.
    // The body has a separate lexical scope, so ordinary references in it are editable.
    for site in sites {
        let facts = generation.facts(site.file)?;
        if facts.scopes[facts.uses[site.at].scope].unnamed == Unnamed::Block {
            return Some(Doubt { kind: DoubtKind::Fixed, file: site.file, at: Some(site.at) });
        }
    }
    let file = target.file;
    let facts = generation.facts(file)?;
    let decl = &facts.decls[target.decl];
    let name = proposed.strip_prefix("@\"").and_then(|s| s.strip_suffix('"')).unwrap_or(proposed);
    let primitive = matches!(
        name,
        "comptime_int"
            | "comptime_float"
            | "anyerror" | "anyframe" | "bool" | "isize" | "usize" | "type" | "void" | "noreturn"
            | "f16" | "f32" | "f64" | "f80" | "f128"
            | "c_char"
            | "c_short"
            | "c_ushort"
            | "c_int"
            | "c_uint"
            | "c_long"
            | "c_ulong"
            | "c_longlong"
            | "c_ulonglong"
            | "c_longdouble"
            | "anyopaque"
    );
    let integer = name.strip_prefix(['u', 'i']).is_some_and(|width| {
        !width.is_empty() && width.bytes().all(|b| b.is_ascii_digit())
    });
    if primitive || integer || fixed(decl, name) || proposed == name && !name.is_ascii() || name.contains('\\') {
        return Some(Doubt { kind: DoubtKind::Reserved, file, at: facts.declaring_use(target.decl) });
    }
    if marks::source(decl.flags) {
        let at = uses_of(facts, Name::new("@src")).find(|id| {
            facts.scopes_from(facts.uses[*id].scope).find_map(|(_, s)| s.decl) == Some(target.decl)
        });
        return Some(Doubt { kind: DoubtKind::Observed, file, at });
    }
    if let Some(read) = crate::engine::resolve::zig::observed(generation, file, decl) {
        return Some(read);
    }
    // A local may not hide a visible binding even if there are no uses in the overlap.
    let hides = |outer: &Decl, inner: &Decl| {
        outer.visible_from <= inner.span.start && facts.scopes_from(inner.scope).any(|(id, _)| id == outer.scope)
    };
    let at = uses_of(facts, Name::new(name)).find(|id| {
        let Place::Declaration(other) = facts.uses[*id].place else { return false };
        let other = &facts.decls[other];
        if decl.scope == other.scope {
            return true;
        }
        if marks::field(decl.flags) || marks::field(other.flags) {
            return false;
        }
        hides(other, decl) || hides(decl, other)
    })?;
    Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
}
