---
section: Removed
---

`CODEGRAPH_ENGINE=typescript` no longer brings back the older answers for C, C++, C#, Java, Kotlin, Ruby, Rust, Terraform, and Zig. If you use the setting for one of these languages, its answers can change, and Codegraph says so once. It already worked like this for Go, Python, JavaScript, and TypeScript. The setting still changes the answers for SQL. For PHP, SCSS, and Swift it never made a difference.

For the nine languages, a native addon that does not fit the version of Codegraph is now an error. Before, Codegraph quietly used the older rules. To repair it, install the package again.
