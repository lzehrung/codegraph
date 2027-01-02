# Tree-sitter grammar forks

Codegraph builds some parsers from Git revisions rather than released Rust crates. The exact revisions are in [`packages/codegraph-native/Cargo.toml`](../packages/codegraph-native/Cargo.toml) and `Cargo.lock`.

- C++: [lzehrung/tree-sitter-cpp](https://github.com/lzehrung/tree-sitter-cpp)
- Kotlin: [lzehrung/tree-sitter-kotlin](https://github.com/lzehrung/tree-sitter-kotlin)
- Ruby: [lzehrung/tree-sitter-ruby](https://github.com/lzehrung/tree-sitter-ruby)
- SCSS, for the newer stylesheet rules: [lzehrung/tree-sitter-scss](https://github.com/lzehrung/tree-sitter-scss)
- TypeScript and TSX: [lzehrung/tree-sitter-typescript](https://github.com/lzehrung/tree-sitter-typescript)

The Ruby fork starts at upstream `v0.23.1`. In `def card(&)`, a call such as `tag.div class: "card", &` no longer hides the surrounding method or class. The fix adapts [upstream PR #291](https://github.com/tree-sitter/tree-sitter-ruby/pull/291). The fork also recognizes punctuation-global symbols such as `:$'` and `:$=`.
