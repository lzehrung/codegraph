---
section: Fixed
---

`codegraph impact --ref-context` and the `refContext` option of `analyzeImpactFromDiff` show the reference lines of every directly affected file. Before, a file lost them when it was also a transitive dependent, which is every file that imports the changed one.
