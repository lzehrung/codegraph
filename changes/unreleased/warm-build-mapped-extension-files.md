---
section: Fixed
---

A warm build (`codegraph index`, agent sessions, and the cached library builds) now indexes a new untracked file whose extension `languages.extensions` maps to a language, as a cold build does, and restores such a file when an ignore rule stops hiding it. Before, a warm update listed only the built-in extensions among untracked files, so the file stayed out of the index and the files that import it kept an unresolved import until a cold build. A warm update also finds an edit to such a file by its stat, as it does for a file with a built-in extension; before, it kept the file's old imports, so go-to-definition, references and rename edits answered for the old target.
