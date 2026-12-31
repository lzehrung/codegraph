---
section: Fixed
---

In C#, a call such as `Fill(1)` in a nested class now opens the method `Fill` of the class around it, if the nested class has only a field, a property or a type of that name. Before, Codegraph said that the method is declared outside the project.
