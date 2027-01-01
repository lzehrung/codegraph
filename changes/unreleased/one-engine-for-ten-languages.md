---
section: Changed
---

If you set `CODEGRAPH_ENGINE=typescript`, answers for C#, Java, Kotlin, Rust, Terraform, and Zig can change: the older rules that it brought back are gone, as those for Go, Python, JavaScript, and TypeScript already were. Codegraph says so once. For these languages, a native addon that does not fit the version of Codegraph is now an error instead of a silent return to those rules; install the package again to repair it.
