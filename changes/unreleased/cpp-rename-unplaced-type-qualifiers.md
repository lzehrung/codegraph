---
section: Fixed
---

C++ `previewRename` no longer reports a type rename as safe when it cannot place a qualifier that names the type: a nested type between two qualifiers (`Inner` in `N::Outer::Inner::member`), or a namespace type used in a function when another function in the file or an included header declares a local type of the same name. `findReferences` is `partial` and `previewRename` is unsafe for those files, and the proven sites stay in the preview. A qualifier that lookup places on another type stays out: a decoy class or namespace that declares its own member of the same name, a type or template parameter that the use sees, and a qualified call that lands in a class with another path. Unrelated types, unique namespace types, and C answers are unchanged.
