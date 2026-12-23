---
section: Fixed
---

Rust go-to-definition, references, and detailed call graphs now follow written receiver types, named struct fields, and local initializers with a written call result such as `Repo::new()`, including types imported through `use super::*` or `use a::{self}`. Unproven receivers and shorthand fields keep references partial and rename previews unsafe, and the call graph adds a Rust member call edge only where go-to-definition proves the same target.
