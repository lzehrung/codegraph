---
section: Changed
---

For a deleted C, C++, C#, Java, Kotlin, Ruby, Rust, Terraform, or Zig file, `codegraph review` now lists the same symbols that the index listed while the file was there: no parameters or variables inside of functions, and a Java class without `public` as not exported. It already did this for Go, Python, JavaScript, and TypeScript.
