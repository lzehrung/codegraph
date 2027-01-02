---
section: Removed
---

`CODEGRAPH_ENGINE=typescript` no longer brings back the older answers for C, C++, C#, Java, Kotlin, Ruby, Rust, Terraform, and Zig. If you use the setting for one of these languages, its answers can change, and Codegraph says so once. It already worked like this for Go, Python, JavaScript, and TypeScript, and it still changes the answers for SQL. For the nine languages, a native addon that does not fit the version of Codegraph is now an error, where Codegraph quietly used the older rules before. To repair it, install the package again.
