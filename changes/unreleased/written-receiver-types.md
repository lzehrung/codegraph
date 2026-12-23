---
section: Fixed
---

In Java, Kotlin and C#, `goToDefinition`, `findReferences`, `previewRename`, and detailed call edges now follow a receiver's written type in the file and scope declaring it, even after reassignment. Java statement bindings stay in their own statements, a creation with a class body proves no type for its named base, and a nested Java or Kotlin type does not borrow the written type of an outer field its bases may hide. Kotlin recognizes nullable receivers through `?.` and `!!.`; C# recognizes direct conditional member calls such as `field?.Method()`. A Kotlin primary-constructor parameter without `val` or `var` does not bind inside functions, accessors, or nested types.
