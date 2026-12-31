---
section: Fixed
---

In C#, `rename-preview` could call a rename safe that leaves out a call, so that the code no longer compiles. This happened to a method `Fill` if a class inside or below its own has a field, a property or a type of the same name: nobody can call those, so `Fill(1)` there runs the method, but Codegraph said that it is declared outside the project. It now suggests the method for such a call, as a likely definition (`confidence: "low"`). The list of its references is partial, its rename is not safe, and the call graph has no edge for the call. `Fill<int>(1)` beside a nearer `Fill` without type parameters gets the same answers.
