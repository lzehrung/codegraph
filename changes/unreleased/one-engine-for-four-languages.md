---
section: Changed
---

Go, Python, JavaScript and TypeScript have only the Rust engine now. `CODEGRAPH_ENGINE=typescript` no longer brings back their older answers, and Codegraph says so once when it is set. It still selects the older rules for C#, Java, Kotlin and Rust. A native addon that does not fit the version of Codegraph is now an error for these four languages; install the package again to repair it.
