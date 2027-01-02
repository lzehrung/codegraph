---
section: Changed
---

`CODEGRAPH_ENGINE=typescript` now only changes the answers for Ruby. If you use it for C, C++, C#, Java, Kotlin, Rust, Terraform, or Zig, their answers can change: the older rules that it brought back are gone, as those for Go, Python, JavaScript, and TypeScript already were. Codegraph says so once. PHP, SCSS, SQL, and Swift never depended on the setting. For the eight languages, a native addon that does not fit the version of Codegraph is now an error instead of a silent return to the older rules; install the package again to repair it.
