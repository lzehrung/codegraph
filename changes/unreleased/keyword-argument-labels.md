---
section: Fixed
---

Python, Kotlin, PHP, and Swift named argument labels no longer read same-named caller locals or imports; proven recursive labels and same-file Kotlin constructor, annotation, and data-class `copy` labels keep their parameter references. Rename previews are unsafe for unproven Kotlin parameter labels or when a Python reassignment would leave the original parameter name unchanged. Java annotation element names and C# named arguments and initializer designators no longer create graph uses of unrelated imports or aliases. SCSS rename previews are unsafe when parser recovery cannot prove a local read at a named argument.
