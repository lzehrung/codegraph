---
section: Changed
---

Optional fields of the library's types that only the older rules for C, C++, C#, Java, Kotlin, Ruby, and Rust gave a value, such as `jvmFacts`, `csharpNamespaceFacts`, `declaredContainers`, and `rubyConstant`, are always absent now. They stay in the types and are marked as deprecated. `collectImportsForFile` now finds the file behind many Rust and Kotlin imports that it called external before. It reads the other files of that language for this, so the first call in a project takes longer: about 0.3 to 0.4 seconds more with 100 to 300 files.
