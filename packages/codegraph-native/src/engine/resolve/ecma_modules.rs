//! Which file an ECMAScript specifier means.

use super::ty::Module;
use super::*;
use crate::engine::tables::{directory_of, join};

/// What an import may leave out, in the order TypeScript code tries it (`JS_RESOLUTION_EXTENSIONS`).
const EXTENSIONS: [&str; 18] = [
    ".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".d.mts", ".cts", ".d.cts", ".mjs", ".cjs", ".json", ".css",
    ".scss", ".less", ".html", ".vue", ".svelte",
];

/// What a written extension can stand for: `./x.js` is what `x.ts` compiles to.
const WRITTEN: [(&str, &[&str]); 8] = [
    (".ts", &[".ts", ".tsx", ".d.ts", ".js", ".jsx"]),
    (".tsx", &[".tsx", ".jsx", ".ts", ".d.ts", ".js"]),
    (".js", &[".ts", ".tsx", ".d.ts", ".js", ".jsx"]),
    (".jsx", &[".tsx", ".jsx", ".ts", ".d.ts", ".js"]),
    (".mts", &[".mts", ".d.mts", ".mjs"]),
    (".mjs", &[".mts", ".d.mts", ".mjs"]),
    (".cts", &[".cts", ".d.cts", ".cjs"]),
    (".cjs", &[".cts", ".d.cts", ".cjs"]),
];

/// The module name that TypeScript hands over when a mapping can lead every name into the project.
const ANY_MODULE: &str = "*";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EcmaTarget {
    File(FileId),
    /// A listed file that this engine does not read, such as JSON or a component.
    Foreign(FileId),
    Outside,
    Missing,
}

impl EcmaTarget {
    pub(super) fn file(self) -> ImportTarget {
        match self {
            Self::File(file) | Self::Foreign(file) => ImportTarget::File(file),
            Self::Outside => ImportTarget::Outside,
            Self::Missing => ImportTarget::Missing,
        }
    }

    /// The module as a whole.
    pub(super) fn module(self) -> Resolution {
        match self {
            Self::File(file) => Resolution::Module(Module::File(file)),
            Self::Foreign(_) => Resolution::Unresolved(Reason::Unsupported),
            Self::Outside => Resolution::External,
            Self::Missing => Resolution::Unresolved(Reason::MissingModule),
        }
    }
}

/// The paths that `base` can stand for, best first.
fn candidates(base: &str) -> impl Iterator<Item = String> + use<'_> {
    let written = WRITTEN.iter().find_map(|(extension, stand_for)| Some((base.strip_suffix(extension)?, *stand_for)));
    let (stem, tried) = written.unwrap_or((base, &EXTENSIONS));
    let index = written.is_none().then(|| tried.iter().map(move |extension| format!("{base}/index{extension}")));
    let exact = written.is_none().then(|| base.to_string());
    exact
        .into_iter()
        .chain(tried.iter().map(move |extension| format!("{stem}{extension}")))
        .chain(index.into_iter().flatten())
}

impl<'g> Resolver<'g> {
    /// Only relative specifiers are followed here. Any other one leads outside if nothing in the project can answer to
    /// it: no package, no path mapping, no folder that names are looked up in. `#name` is always the package's own.
    pub(super) fn ecma_module(&self, from: FileId, specifier: &str) -> EcmaTarget {
        if !specifier.starts_with(['.', '/']) {
            let ends = specifier.match_indices('/').map(|(end, _)| end).chain([specifier.len()]);
            let mut starts = ends.map(|end| &specifier[..end]).chain([ANY_MODULE]);
            let is_own = specifier.starts_with('#') || starts.any(|start| self.reader.is_module_name(start));
            return if is_own { EcmaTarget::Missing } else { EcmaTarget::Outside };
        }
        let directory = directory_of(self.reader.path_of(from)).unwrap_or_default();
        let base = join(directory, specifier);
        let known = candidates(&base).find_map(|path| self.reader.file_at(&path));
        match known {
            Some((file, Some(language))) if language.family() == Family::Ecma => EcmaTarget::File(file),
            Some((file, _)) => EcmaTarget::Foreign(file),
            None => EcmaTarget::Missing,
        }
    }
}
