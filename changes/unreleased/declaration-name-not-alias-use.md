---
section: Fixed
---

Detailed symbol graphs no longer emit false `uses` edges when a declaration name matches an imported symbol of the same name across non-C-family source languages (including Rust, TypeScript, JavaScript, Python, PHP, Go, Java, Kotlin, Ruby, Swift, and Zig, in addition to C#). C and C++ keep their existing detailed-graph behavior because their declaration-name hook also drives scope construction.
