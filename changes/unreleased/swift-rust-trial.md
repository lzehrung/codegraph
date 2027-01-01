---
section: Internal
---

Added an opt-in Swift trial in Rust for navigation, reference lists and rename previews. For example, `book.read(from: 1)` can open a method in another file's extension and the declaration of `from`. Renaming a shared label updates callers, and renaming a protocol requirement includes its witnesses. Unproven references and Swift conventions can prevent a safe rename. Set `CODEGRAPH_RUST_SWIFT=1` to try it in a checkout. Normal Swift analysis is unchanged.
