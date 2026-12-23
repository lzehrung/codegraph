---
section: Fixed
---

In Java, Kotlin, Swift, and Rust, a comment inside a call or a parameter list no longer counts as an argument or a parameter. `save(user, /* force */ true)` opened an overload with one more parameter, and an override declared `save(int a, /* force */ int b)` no longer matched the method it overrides, so `goToDefinition`, `findReferences`, rename previews, and the call and override edges of the detailed graph agree again.
