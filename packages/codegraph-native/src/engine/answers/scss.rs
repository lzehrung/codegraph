//! Additional spellings come from the modules that forward a name, not from suffix matches in unrelated files.

use super::{Declared, Doubt, DoubtKind, Site};
use crate::engine::facts::{Decl, DeclId, DeclKind, Family, FileFacts, Flags, Forward, ImportId, ImportKind, Meaning, Place, PublicApi, ScopeKind, Usage};
use crate::engine::tables::{FileId, UnitId};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::{HashedSet, Name};
use crate::engine::resolve::ImportTarget;
use crate::engine::resolve::Resolution;
use std::collections::HashSet;

// A namespace and a placeholder keep their punctuation and spelling rules. Only Sass members fold underscores.
pub(crate) fn known_as(facts: &FileFacts, id: DeclId, next: &str) -> Option<String> {
    let decl = &facts.decls[id];
    let text = facts.text(decl.name);
    let key = facts.name(decl.name);
    if decl.kind == DeclKind::Namespace { return Some(format!(":{next}")); }
    if decl.kind == DeclKind::Class { return Some(format!("%{next}")); }
    let plain = text.replace('_', "-");
    let prefix = if Name::new(&plain) == key { "" } else { "@" };
    Some(format!("{prefix}{}", next.replace('_', "-")))
}

// Each barrel may change the spelling. Emit hidden spellings too: the hide clause itself must be edited.
fn forwarded(g: &Generation, target: Declared, name: &str, mut visit: impl FnMut(&str, bool)) -> bool {
    let marker = usize::from(name.starts_with(['$', '@']));
    let mut pending = vec![(target.file, name.to_owned())];
    let mut seen = HashSet::new();
    while let Some((file, spelling)) = pending.pop() {
        if !seen.insert((file, Name::new(&spelling))) { continue; }
        if seen.len() > 256 { return false; }
        for caller in g.mentions().of([About::Runs(file)]) {
            let Some(other) = g.facts(caller) else { continue };
            let PublicApi::Forwards(clauses) = &other.public_api else { continue };
            let Some(leads) = g.imports(caller) else { continue };
            for clause in clauses {
                if leads.targets[clause.import.index()] != ImportTarget::File(file) { continue; }
                let next = format!("{}{}{}", &spelling[..marker], clause.prefix, &spelling[marker..]);
                let visible = next.strip_prefix('@').unwrap_or(&next);
                let listed = clause.names.iter().any(|s| s.as_ref() == visible);
                visit(&next, listed);
                if clause.only == listed { pending.push((caller, next)); }
            }
        }
    }
    true
}

// A legacy import runs in the caller's scope. Another declaration of the same
// name can write this slot, even when a separate @use reads it as a module.
fn overlapping(g: &Generation, target: Declared, key: Name) -> Option<Doubt> {
    use crate::engine::facts::ImportKind;
    let loaders = |file| g.mentions().of([About::Holds(file)]).into_iter().filter(move |&from| {
        let Some((other, leads)) = g.facts(from).zip(g.imports(from)) else { return false };
        other.imports.iter().any(|(id, import)| import.kind == ImportKind::Whole
            && leads.targets[id.index()] == ImportTarget::File(file))
    });
    let mut seen = HashSet::new();
    let mut todo: Vec<_> = loaders(target.file).collect();
    while let Some(file) = todo.pop() {
        if !seen.insert(file) { continue; }
        let facts = g.facts(file)?;
        if file != target.file {
            for (decl, item) in facts.decls.iter() {
                if facts.scopes[item.scope].kind != ScopeKind::Module || facts.name(item.name) != key { continue; }
                let at = facts.declaring_use(decl)?;
                if Declared::one(g, file, g.results(file)?.of(at)) != Some(target) {
                    return Some(Doubt { kind: DoubtKind::Linked, file, at: Some(at) });
                }
            }
        }
        todo.extend(loaders(file));
    }
    None
}

// A spread map can name a parameter without spelling its name at the call.
fn spread(g: &Generation, facts: &FileFacts, name: Name) -> bool {
    g.mentions().of([About::Name(name)]).into_iter().any(|file| {
        let Some(other) = g.facts(file) else { return false };
        other.language.family() == facts.language.family() && other.uses.iter().any(|(_, site)| {
            site.usage == crate::engine::facts::Usage::Call(None) && other.name(site.name) == name
        })
    })
}

// The sheets with a load that leads to none, or to one that nobody reads.
fn losing(g: &Generation, family: Family) -> Vec<FileId> {
    g.mentions().of([About::Misses(family), About::Reaches(family)])
}

fn is_lost(g: &Generation, target: ImportTarget) -> bool {
    match target {
        ImportTarget::Missing => true,
        ImportTarget::File(file) => g.facts(file).is_none(),
        _ => false,
    }
}

// A placeholder pattern may introduce another rule or another extension. Check both
// the old and the proposed spelling: either change could detach a CSS rule.
fn placeholder_pattern(g: &Generation, source: &FileFacts, name: &str) -> Option<Doubt> {
    let marker = Name::new("%");
    for file in g.mentions().of([About::Name(marker)]) {
        let Some(facts) = g.facts(file).filter(|f| f.language.family() == source.language.family()) else { continue };
        if facts.quotes.iter().any(|&(id, _)| facts.name(id) == marker && name.starts_with(facts.text(id))) {
            return Some(Doubt { kind: DoubtKind::Linked, file, at: None });
        }
    }
    None
}

pub(crate) fn unlisted(g: &Generation, target: Declared, visible: &mut crate::engine::rules::Spellings) -> Option<Doubt> {
    let facts = g.facts(target.file)?;
    let decl = &facts.decls[target.decl];
    let own = |kind| Some(Doubt { kind, file: target.file, at: None });
    let word = facts.text(decl.name);
    let key = facts.name(decl.name);
    if decl.kind == DeclKind::Class && key != Name::new(&format!("%{word}")) {
        // A module exports its local classes without the dot. Scripts import and alias those exports like their own.
        if !decl.flags.has(Flags::INTERNAL) {
            visible.imported_by = Some(crate::engine::facts::Family::Ecma);
        }
        return own(DoubtKind::Selector);
    }
    let names = &mut visible.names;
    // An unread token has only its written name, not the namespace or mixin key.
    names.insert(Name::new(word));
    if decl.kind == DeclKind::Namespace { return None; }
    let member = facts.scopes[decl.scope].decl.filter(|_| decl.flags.has(Flags::PARAMETER)).unwrap_or(target.decl);
    let top = &facts.decls[member];
    let public = facts.scopes[top.scope].kind == ScopeKind::Module && top.flags.has(Flags::EXPORTED);
    let name = known_as(facts, target.decl, word)?;
    if member != target.decl {
        let callable = known_as(facts, member, facts.text(top.name))?;
        let mut splat = spread(g, facts, facts.name(top.name));
        if !splat && public && !forwarded(g, target, &callable, |alias, _| {
            splat |= spread(g, facts, Name::new(alias));
        }) { return own(DoubtKind::Exposed); }
        if splat { return own(DoubtKind::OpenUse(crate::engine::resolve::Reason::Unsupported)); }
    } else if public && decl.kind != DeclKind::Class {
        if !forwarded(g, target, &name, |alias, listed| {
            names.insert(Name::new(alias));
            if listed { names.insert(Name::new(alias.strip_prefix('@').unwrap_or(alias))); }
        }) { return own(DoubtKind::Exposed); }
    }
    if word.contains('\\') { return own(DoubtKind::Linked); }
    // A missing legacy load may write an unmentioned name, in its caller or in a possible partial.
    if facts.scopes[decl.scope].kind == ScopeKind::Module {
        use crate::engine::resolve::scss::published;
        for file in losing(g, facts.language.family()) {
            let Some((other, loads)) = g.facts(file).zip(g.imports(file)) else { continue };
            let missing = other.imports.iter().any(|(id, import)| import.kind == ImportKind::Whole
                && is_lost(g, loads.targets[id.index()])
                && (file == target.file || published(&import.from) == published(&g.file(target.file).path)));
            if missing { return Some(Doubt { kind: DoubtKind::Linked, file, at: None }); }
        }
    }
    if decl.kind == DeclKind::Variable && facts.scopes[decl.scope].kind == ScopeKind::Module {
        if let Some(doubt) = overlapping(g, target, key) { return Some(doubt); }
    }
    if decl.kind == DeclKind::Class { return placeholder_pattern(g, facts, &name); }
    let marker = match name.as_bytes().first() {
        Some(b'$') => "$", Some(b'@') => "@", _ => "()",
    };
    // A forgotten call may be the only evidence that the program reads names as data.
    let lost = crate::engine::facts::scss::LOOKUPS.iter().filter(|(kind, ..)| *kind == marker)
        .flat_map(|(_, _, words)| words.iter().map(|word| About::Lost(Name::new(word))));
    for file in g.mentions().of(lost) {
        if g.facts(file).is_some_and(|other| other.language.family() == facts.language.family()) {
            return Some(Doubt { kind: DoubtKind::Linked, file, at: None });
        }
    }
    let dynamic = Name::new(marker);
    let files = g.mentions().of(names.iter().copied().chain([dynamic]).map(About::Name));
    for file in files {
        let Some(other) = g.facts(file).filter(|other| other.language.family() == facts.language.family()) else { continue };
        for &(name, span) in &other.quotes {
            let key = other.name(name);
            if key != dynamic && !names.contains(&key) { continue; }
            // A deferred body may run after later declarations, unlike an eager expression.
            let block = facts.scopes[decl.scope].kind != ScopeKind::Module;
            if block && (file != target.file || !facts.scopes[decl.scope].span.contains(span)) { continue; }
            let lookup = other.uses_at(span.start).find(|&id| matches!(other.uses[id].usage, Usage::Call(_)));
            if let Some(id) = lookup {
                let call = &other.uses[id];
                // The spelling without the mixin marker is for unread tokens, not function lookups.
                if marker == "@" && !other.text(name).starts_with('@') { continue; }
                if block && other.name(call.name) == Name::new("global-variable-exists") { continue; }
                if file == target.file && span.start < decl.visible_from && other.enclosing_function(call.scope, true).is_none() { continue; }
                if block && key != dynamic && other.decls.iter().any(|(_, inner)| {
                    inner.scope != decl.scope && other.name(inner.name) == key && inner.visible_from <= span.start
                        && other.scopes[inner.scope].span.contains(span)
                        && facts.scopes[decl.scope].span.contains(other.scopes[inner.scope].span)
                }) { continue; }
                if g.results(file).is_some_and(|r| matches!(r.of(id), Resolution::Local(_) | Resolution::Target(_))) { continue; }
            }
            return Some(Doubt { kind: DoubtKind::Linked, file, at: None });
        }
    }
    None
}

pub(crate) fn unproven(id: &Decl) -> Option<DoubtKind> {
    crate::engine::facts::flags::scss::inferred(id.flags).then_some(DoubtKind::Fixed)
}

// A bare use shares names with star loads; a module exports forwards and legacy imports, not stars.
// A supplier is checked for collisions, but its unrelated callers do not join this scope.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Reach { Module, Bare, Supplier, Hidden }

fn clause(facts: &FileFacts, id: ImportId) -> Option<&Forward> {
    let PublicApi::Forwards(all) = &facts.public_api else { return None };
    all.iter().find(|c| c.import == id).map(AsRef::as_ref)
}

pub(crate) fn new_name(g: &Generation, target: Declared, sites: &[Site], proposed: &str) -> Option<Doubt> {
    let facts = g.facts(target.file)?;
    let decl = &facts.decls[target.decl];
    // Local declarations and aliases are checked by the common lexical scope walk.
    if facts.scopes[decl.scope].kind != ScopeKind::Module || decl.kind == DeclKind::Namespace { return None; }
    let own = |kind| Some(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) });
    let next = known_as(facts, target.decl, proposed)?;
    if decl.kind == DeclKind::Function && !next.starts_with('@') && reserved(&next.to_ascii_lowercase()) {
        return own(DoubtKind::Reserved);
    }
    let key = Name::new(&next);
    if key == facts.name(decl.name) { return None; }
    let current = known_as(facts, target.decl, facts.text(decl.name))?;
    let marker = usize::from(next.starts_with(['$', '@']));
    let selector = decl.kind == DeclKind::Class;
    if selector {
        if let Some(doubt) = placeholder_pattern(g, facts, &next) { return Some(doubt); }
    }
    let private = proposed.trim_start_matches('$').starts_with(['-', '_']);
    let width = next.len() - marker;
    let mut todo = vec![(target.file, next, Reach::Module)];
    let mut seen = HashSet::new();
    let mut uncertain = false;
    let reader = g.reader();
    while let Some((file, name, reach)) = todo.pop() {
        let spelling = Name::new(&name);
        if !seen.insert((file, spelling, reach)) { continue; }
        // A cycle that adds a prefix has no finite set of spellings.
        if seen.len() > 4096 { return own(DoubtKind::Exposed); }
        let sheet = g.facts(file)?;
        if reach == Reach::Hidden || (spelling != key && reach != Reach::Supplier) {
            let before = Name::new(&format!("{}{}", &name[..name.len() - width], &current[marker..]));
            let local: Vec<_> = sheet.decls.iter().filter_map(|(_, d)| {
                (sheet.name(d.name) == spelling && sheet.scopes[d.scope].kind != ScopeKind::Module).then_some(d)
            }).collect();
            for site in sites.iter().filter(|s| s.file == file) {
                let at = &sheet.uses[site.at];
                if sheet.name(at.name) != before { continue; }
                if reach == Reach::Hidden {
                    if at.usage == Usage::Either { continue; }

                    return Some(Doubt { kind: DoubtKind::Hidden, file, at: Some(site.at) });
                }
                let captures = |d: &&Decl| d.visible_from <= at.span.start && sheet.scopes[d.scope].span.contains(at.span);
                if at.place == Place::Bare && local.iter().any(captures) {
                    return Some(Doubt { kind: DoubtKind::Captured, file, at: Some(site.at) });
                }
            }
        }
        if reach != Reach::Hidden {
            let names = reader.names(UnitId::file(file), Meaning::VALUE, spelling);
            if let Some(found) = names.found.first().filter(|_| file != target.file || spelling != key) {
                let other = Declared::of_symbol(g, found.symbol)?;
                return Some(Doubt { kind: DoubtKind::Taken, file, at: sheet.declaring_use(other.decl) });
            }
            let leads = g.imports(file)?;
            for (id, import) in sheet.imports.iter() {
                let legacy = import.kind == ImportKind::Whole;
                let forward = clause(sheet, id);
                let star = import.kind == ImportKind::Star && reach != Reach::Supplier;
                if !selector && !legacy && !star && forward.is_none() { continue; }
                let from = leads.targets[id.index()];
                uncertain |= is_lost(g, from);
                let ImportTarget::File(from) = from else { continue };
                let member = if let Some(c) = forward.filter(|_| !selector) {
                    let Some(original) = crate::engine::resolve::scss::original(c, &name) else { continue };
                    original.into_owned()
                } else { name.clone() };
                todo.push((from, member, Reach::Supplier));
            }
        }
        if reach == Reach::Supplier { continue; }
        for caller in g.mentions().of([About::Runs(file), About::Takes(file)]) {
            let Some(other) = g.facts(caller).filter(|f| f.language.family() == facts.language.family()) else { continue };
            let loads = g.imports(caller)?;
            for (id, import) in other.imports.iter().filter(|(id, _)| loads.targets[id.index()] == ImportTarget::File(file)) {
                let legacy = import.kind == ImportKind::Whole;
                if reach == Reach::Bare && !legacy { continue; }
                let mut state = reach;
                let mut alias = name.clone();
                if !legacy && private { state = Reach::Hidden; }
                if let Some(c) = clause(other, id).filter(|_| !selector) {
                    alias.insert_str(marker, &c.prefix);
                    let old = format!("{}{}", &alias[..alias.len() - width], &current[marker..]);
                    let listed = c.names.iter().any(|n| [old.trim_start_matches('@'), alias.trim_start_matches('@')].contains(&n.as_ref()));
                    if c.only != listed { state = Reach::Hidden; }
                } else if !selector && !legacy && state != Reach::Hidden {
                    if import.kind != ImportKind::Star { continue; }
                    state = Reach::Bare;
                }
                todo.push((caller, alias, state));
            }
        }
    }
    // A caller outside this walk could import one of the visited modules by a
    // search root. Only a missing path with a matching module name can do so.
    let misses = losing(g, facts.language.family());
    if !uncertain && !misses.is_empty() {
        use crate::engine::resolve::scss::published;
        let visible: HashedSet<_> = seen.iter().map(|(file, ..)| published(&g.file(*file).path)).collect();
        uncertain = misses.into_iter().any(|file| {
            let Some((other, loads)) = g.facts(file).zip(g.imports(file)) else { return false };
            other.imports.iter().any(|(id, import)| is_lost(g, loads.targets[id.index()])
                && visible.contains(&published(&import.from)))
        });
    }
    if uncertain && g.mentions().of([About::Name(key)]).iter().any(|&file| {
        g.facts(file).is_some_and(|f| f.language.family() == facts.language.family())
    }) { return own(DoubtKind::Exposed); }
    None
}

// Show direct imports, including named namespaces and modules passed on by a barrel.
pub(crate) fn globs<'g>(g: &'g Generation, file: crate::engine::tables::FileId, facts: &'g FileFacts, emit: &mut dyn FnMut(&'g str, Declared)) {
    let Some(leads) = g.imports(file) else { return };
    for (id, import) in facts.imports.iter() {
        let legacy = import.kind == ImportKind::Whole;
        let clause = clause(facts, id);
        let ImportTarget::File(from) = leads.targets[id.index()] else { continue };
        let Some(other) = g.facts(from) else { continue };
        let mut seen = HashedSet::default();
        for (decl, item) in other.decls.iter() {
            if other.scopes[item.scope].kind != ScopeKind::Module || item.kind == DeclKind::Namespace { continue; }
            if item.flags.has(Flags::INTERNAL) || !legacy && !item.flags.has(Flags::EXPORTED) { continue; }
            if let Some(clause) = clause {
                if !clause.prefix.is_empty() { continue; }
                let written = other.text(item.name);
                let listed = clause.names.iter().any(|s| s.as_ref() == written.replace('_', "-"));
                if clause.only != listed { continue; }
            }
            if seen.insert(other.name(item.name)) { emit(other.text(item.name), Declared { file: from, decl }); }
        }
    }
}

fn reserved(word: &str) -> bool {
    matches!(word,
        "rgb" | "rgba" | "hsl" | "hsla" | "hwb" | "alpha" | "red" | "green" | "blue" | "mix" | "hue" | "saturation"
        | "lightness" | "adjust-hue" | "lighten" | "darken" | "saturate" | "desaturate" | "grayscale" | "complement"
        | "invert" | "opacity" | "opacify" | "fade-in" | "transparentize" | "fade-out" | "adjust-color" | "scale-color"
        | "change-color" | "ie-hex-str" | "quote" | "unquote" | "str-length" | "str-insert" | "str-index" | "str-slice"
        | "to-upper-case" | "to-lower-case" | "unique-id" | "percentage" | "round" | "ceil" | "floor" | "abs" | "min"
        | "max" | "random" | "unit" | "unitless" | "comparable" | "length" | "nth" | "set-nth" | "join" | "append"
        | "zip" | "index" | "list-separator" | "is-bracketed" | "map-get" | "map-merge" | "map-remove" | "map-keys"
        | "map-values" | "map-has-key" | "keywords" | "selector-nest" | "selector-append" | "selector-extend"
        | "selector-replace" | "selector-unify" | "is-superselector" | "simple-selectors" | "selector-parse" | "if"
        | "feature-exists" | "variable-exists" | "global-variable-exists" | "function-exists" | "mixin-exists" | "inspect"
        | "type-of" | "call" | "content-exists" | "get-function" | "calc" | "var" | "env" | "attr" | "url" | "clamp"
        | "sin" | "cos" | "tan" | "asin" | "acos" | "atan" | "atan2" | "log" | "exp" | "pow" | "sqrt"
        | "hypot" | "mod" | "rem" | "sign" | "element" | "expression" | "calc-size" | "anchor" | "anchor-size")
}
