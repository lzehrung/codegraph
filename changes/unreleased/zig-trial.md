---
section: Changed
---

Zig now uses the Rust engine by default. With `const start = @import("api.zig").add;`, `goto` on `start()` opens the alias, and renaming `add` changes the selector but leaves `start` alone. `refs` and `rename` also distinguish fields from local variables and follow loop captures. A computed field name or an unknown receiver can still leave a list partial and a rename unsafe.
