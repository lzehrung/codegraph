---
section: Fixed
---

Rust `super::` imports and written receiver types now agree on parent files in both `model.rs` and `model/mod.rs`, including inline and repeated qualifiers. Warm indexes refresh when a parent file or `mod` declaration is added, removed, or moved, and neither layout wins if both exist. Unresolved named relative imports no longer permit a safe rename of a possible target. File-level nested `pub use` groups forward named items and module aliases, so references and renames can reach downstream imports.
