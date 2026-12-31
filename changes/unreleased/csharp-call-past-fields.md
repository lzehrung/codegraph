---
section: Fixed
---

In C#, a call such as `Fill(1)` now passes over a field, a property or a type of that name, because nobody can call those. It opens the method `Fill` of a class that the type extends, or of the class around it. Before, Codegraph said that the method is declared outside the project. If a part that only another build compiles (`#if`) has a nearer method of the name, the definition is only a likely one, and the call graph has no edge for it.
