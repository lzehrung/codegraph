---
section: Fixed
---

Rust field reads no longer resolve to same-named methods. Unresolved calls that may dispatch through `Deref` or another impl keep references partial and rename previews unsafe.
