---
section: Changed
---

Optional fields of the library's types that only the older rules for C#, Java, Kotlin, and Rust gave a value, such as `jvmFacts` and `csharpNamespaceFacts` of a module, are always absent now. They stay in the types and are marked as deprecated. `collectImportsForFile` now finds the file behind many Rust and Kotlin imports that it called external before. For these languages it reads the other files of the project, so the first call in a large project takes longer.
