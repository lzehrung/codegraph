---
section: Fixed
---

A warm build (`codegraph index`, agent sessions, and the cached library builds) now drops a file that a new or edited `.gitignore` or Git exclude file hides, and re-resolves the files that import it, as a cold build does. Before, C#, Java, Kotlin, and C++ files kept resolving a namespace, package, or module to the hidden file, so go-to-definition, references, and the file graph still pointed at it. A file that a caller named while a rule hid it is left out of an agent session's file list while the rule still hides it, and listed again once the rule stops.
