---
section: Internal
---

Added an opt-in trial for Swift navigation in Rust. For example, `book.read(from: 1)` can open a method in another file's extension and the declaration of `from`. The trial keeps reference lists partial and refuses renames. To try it on a checkout, run `CODEGRAPH_RUST_SWIFT=1 node dist/cli.js goto App.swift:1:33`. Normal Swift analysis is unchanged.
