---
section: Fixed
---

`codegraph rdeps` now finds Rust files that import through a crate that re-exports another one. For example, `use facade::printer::Color` counts as a dependency on `facade` as well as the crate it exports as `printer`. Test-only imports stay out of the production dependency graph.
