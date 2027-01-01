---
section: Internal
---

With `CODEGRAPH_RUST_ZIG=1`, Zig reference lists can now be complete and a rename can be marked safe. For example, renaming `run` in `const start = @import("lib.zig").run;` changes the selector, not the alias. A selector on an unknown receiver or a field read through reflection can still make the list partial. The default reader is unchanged.
