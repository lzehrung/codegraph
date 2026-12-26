---
section: Changed
---

With `CODEGRAPH_ENGINE=rust`, a JavaScript variable has the type of its value only if it gets no other value besides `null`, and a property has none, because any code can replace it. What follows from another value is reported as unknown. This replaces a search through every file for the values of names with the same spelling.
