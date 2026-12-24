---
section: Fixed
---

Rust inline modules and function blocks no longer leak their imports and items into other scopes. Go-to-definition, references, rename previews, and detailed call edges use the visible binding, including private parent names brought into test modules by `use super::*`. References and rename previews include proven `crate::` paths in macro bodies and leave unplaced candidates partial or unsafe.
