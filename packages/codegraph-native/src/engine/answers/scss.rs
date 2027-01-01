//! Additional spellings come from the modules that forward a name, not from suffix matches in unrelated files.

use super::{Declared, Doubt, DoubtKind};
use crate::engine::facts::{DeclId, DeclKind, FileFacts, Flags, Place, PublicApi, ScopeKind};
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
    if decl.kind == DeclKind::Variable && facts.scopes[decl.scope].kind == ScopeKind::Module {
        if let Some(doubt) = overlapping(g, target, key) { return Some(doubt); }
    }
    let marker = match name.as_bytes().first() {
        Some(b'$') => "$", Some(b'@') => "@", Some(b'%') => "%", _ => "()",
    };
    let dynamic = Name::new(marker);
    let files = g.mentions().of(names.iter().copied().chain([dynamic]).map(About::Name));
    for file in files {
        let Some(other) = g.facts(file).filter(|other| other.language.family() == facts.language.family()) else { continue };
        for &(name, span) in &other.quotes {
            let key = other.name(name);
            if key != dynamic && !names.contains(&key) { continue; }
            let local = g.results(file).is_some_and(|results| other.uses_at(span.start).any(|id| {
                matches!(results.of(id), Resolution::Local(_) | Resolution::Target(_))
            }));
            let visible = if facts.scopes[decl.scope].kind == ScopeKind::Module { true }
                else { file == target.file && facts.scopes[decl.scope].span.contains(span) };
            if !local && visible { return Some(Doubt { kind: DoubtKind::Linked, file, at: None }); }
        }
    }
    None
}

pub(crate) fn unproven(facts: &FileFacts, id: &crate::engine::facts::Decl) -> Option<DoubtKind> {
    // The inferred namespace in @use "path" is part of the URL. Replacing it would load another sheet.
    let inferred = id.kind == DeclKind::Namespace && facts.uses_at(id.span.start).any(|u| {
        matches!(facts.uses[u].place, Place::Address(_))
    });
    inferred.then_some(DoubtKind::Fixed)
}

pub(crate) fn new_name(g: &Generation, target: Declared, proposed: &str) -> Option<Doubt> {
    let facts = g.facts(target.file)?;
    let decl = &facts.decls[target.decl];
    let own = |kind| Some(Doubt { kind, file: target.file, at: facts.declaring_use(target.decl) });
    let next = known_as(facts, target.decl, proposed)?;
    let old = facts.text(decl.name);
    if decl.kind == DeclKind::Function && !next.starts_with('@') && reserved(&next.to_ascii_lowercase()) {
        return own(DoubtKind::Reserved);
    }
    if decl.kind != DeclKind::Namespace && old.trim_start_matches('$').starts_with(['_', '-']) != proposed.trim_start_matches('$').starts_with(['_', '-']) {
        return own(DoubtKind::Hidden);
    }
    let key = Name::new(&next);
    if key == facts.name(decl.name) { return None; }
    let taken = |key: Name| {
        g.mentions().of([About::Name(key)]).into_iter().chain([target.file]).any(|file| {
            let Some(other) = g.facts(file) else { return false };
            other.language.family() == facts.language.family() && other.uses.iter().any(|(_, site)| other.name(site.name) == key)
        })
    };
    if taken(key) { return own(DoubtKind::Taken); }
    if decl.flags.has(Flags::EXPORTED) && decl.kind != DeclKind::Class {
        let current = known_as(facts, target.decl, old)?;
        let marker = usize::from(next.starts_with(['$', '@']));
        let mut conflict = false;
        if !forwarded(g, target, &current, |alias, _| {
            let prefix = &alias[..alias.len() - current.len() + marker];
            if prefix.len() > marker && !conflict {
                conflict = taken(Name::new(&format!("{prefix}{}", &next[marker..])));
            }
        }) { return own(DoubtKind::Exposed); }
        if conflict { return own(DoubtKind::Taken); }
    }
    None
}

// Show direct imports, including named namespaces and modules passed on by a barrel.
pub(crate) fn globs<'g>(g: &'g Generation, file: crate::engine::tables::FileId, facts: &'g FileFacts, emit: &mut dyn FnMut(&'g str, Declared)) {
    let Some(leads) = g.imports(file) else { return };
    for (id, import) in facts.imports.iter() {
        let legacy = import.kind == crate::engine::facts::ImportKind::Whole;
        let clause = match &facts.public_api {
            PublicApi::Forwards(all) => all.iter().find(|clause| clause.import == id),
            _ => None,
        };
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
