//! Which names a star gives to the symbol graph. A path can open a file,
//! an inline module or an enum. A star in a facade can open another one.

use super::*;
use crate::engine::answers::Declared;
use crate::engine::generation::Generation;

pub(crate) fn globs<'g>(g: &'g Generation, file: FileId, facts: &'g FileFacts, emit: &mut dyn FnMut(&'g str, Declared)) {
    let resolver = Resolver::new(file, facts, g.reader());
    for (id, _) in facts.imports.iter().filter(|(_, i)| i.kind == ImportKind::Star) {
        let owner = resolver.rust_from(id);
        let mut pending = vec![owner];
        let mut seen = HashedSet::default();
        let mut names = HashedSet::default();
        while let Some(at) = pending.pop() {
            if !seen.insert(at) { continue; }
            let (from, scope) = match at {
                Resolution::Module(Module::File(from)) => (from, None),
                Resolution::Target(symbol) => {
                    let Some(d) = Declared::of_symbol(g, symbol) else { continue };
                    (d.file, Some(d.decl))
                }
                _ => continue,
            };
            let Some(source) = g.facts(from) else { continue };
            let mut offer = |word| {
                let name = source.name(word);
                if !names.insert(name) { return; }
                let found = resolver.rust_brings(file, owner, name, Usage::Either);
                let Resolution::Target(symbol) = found else { return };
                if let Some(target) = Declared::of_symbol(g, symbol) { emit(source.text(word), target); }
            };
            if let Some(scope) = scope {
                let kind = source.decls[scope].kind;
                if !matches!(kind, DeclKind::Enum | DeclKind::Namespace) { continue; }
                for (_, decl) in source.decls.iter().filter(|(_, d)| source.scopes[d.scope].decl == Some(scope)) {
                    if kind == DeclKind::Enum || decl.flags.has(Flags::EXPORTED) { offer(decl.name); }
                }
                continue;
            }
            for (_, export) in source.exports.iter() {
                match export.target {
                    ExportTarget::Own(id) if source.decls[id].scope != Builder::module_scope() => continue,
                    ExportTarget::Star { from: ref path } => pending.push(resolver.rust_path(from, path)),
                    _ => if let Some(name) = export.name { offer(name); },
                }
            }
            if at == owner && resolver.descends_from(file, from) {
                for (_, decl) in source.decls.iter().filter(|(_, d)| d.scope == Builder::module_scope() && !d.flags.has(Flags::MEMBER)) {
                    offer(decl.name);
                }
            }
        }
    }
}
