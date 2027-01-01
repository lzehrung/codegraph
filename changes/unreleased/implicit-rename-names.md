---
section: Fixed
---

In Swift, renaming a variable, function or type no longer changes an argument label of the same name: with `func area(size s: Int)`, renaming a variable `size` left the callers of `area` broken. Rename previews in Swift and C++ also warn about names that the language itself looks for, such as `wrappedValue`, `callAsFunction`, or `begin` in C++.
