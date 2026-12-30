---
section: Internal
---

Set `CODEGRAPH_RUST_RUSTLANG=1` to try the Rust source reader for navigation and rename previews. It follows local Cargo dependencies, written return types, the standard containers, locks, futures and iterator adapters, and declarations for different builds, of which it opens the one that the default features of the crate select. In custom macro arguments it suggests possible definitions but keeps reference lists partial and renames unsafe. The default reader is unchanged.
