---
section: Internal
---

With the Rust rules for C and C++, a function or class that is declared in several places is one entry in the symbol graph, and its callers, callees and renames are the same from each place. The rules also read older C forms, keep C tags apart from variables, find includes through `resolutionHints`, and no longer fail on a file that ends with a macro. They stay switched off, so answers for C and C++ files do not change.
