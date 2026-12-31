---
section: Fixed
---

In C#, a rename preview could call the rename of a parameter safe although it left out a use. This happened when the body of a method with `=>` stands in `#if` and `#else`: only the branch that the newest .NET compiles was changed. The preview now says that the rename is not safe, and the list of references is marked as partial.
