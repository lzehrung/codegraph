---
section: Changed
---

Rust answers are more accurate. The code that finds Rust definitions, references and callers, and checks whether a rename is safe, is now written in Rust, as it is for Go, JavaScript, TypeScript, Python and C#. For example, `store.lock().unwrap().find(id)?.name` now opens the field of the item, a call between two crates of a workspace opens the function, and of two functions under `#[cfg(feature = "tls")]` and `#[cfg(not(feature = "tls"))]` the one opens that the default features select. A rename of an exported macro now includes calls through paths such as `tools::stamp!()`. Codegraph still does not run Cargo or expand macros, so a use in the arguments of a custom macro keeps a reference list partial and a rename unsafe. If an answer looks wrong, `CODEGRAPH_ENGINE=typescript` gives the one of the previous engine.
