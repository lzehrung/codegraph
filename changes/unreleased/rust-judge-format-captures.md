---
section: Internal
---

The Rust accuracy checks now count implicit format arguments such as `println!("{sum}")` as references. Escaped braces and explicit formatting names are not local variable references.
