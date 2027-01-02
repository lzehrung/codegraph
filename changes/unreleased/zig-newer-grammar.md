---
section: Fixed
---

Codegraph now reads Zig files that use `bitpack` types, and fields named like an old keyword such as `async`. Before, such a file did not parse as a whole: with `const Flags = bitpack struct(u8) { ready: bool, rest: u7 };`, `codegraph goto` on `ready` in `return flags.ready;` found nothing, and `codegraph refs` of a function in that file said `reference coverage partial (parse_error)`. Both now give the full answer. A variable with a written type such as `var state: union(enum) { ... }` is now listed as a variable, not as a type, and an enum field named like a built-in type, such as `f80`, is found.
