---
section: Fixed
---

Rust go-to-definition, references, and rename previews now use the earlier binding in a `let` initializer or `let ... else` failure block. If a same-named pattern prevents resolution, including in a `for` loop body, the read stays unresolved and rename previews are unsafe. In ripgrep, 143 reads that wrongly pointed back to the pending `let` now stay unresolved, including four `for` pattern reads and four `hir::` path qualifiers. Macro selectors no longer reference same-named locals or free functions: 22 sites across 10 ripgrep declarations, plus four `label` selectors inside `let` initializers; bare arguments and calls still count.
