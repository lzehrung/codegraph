---
section: Changed
---

C# answers are more accurate. The code that finds C# definitions, references and callers, and checks whether a rename is safe, is now written in Rust, as it is for Go, JavaScript, TypeScript and Python. For example, if the class `Order` is split over two files, go-to-definition on `order.Total()` opens the method without parameters, and the list of references leaves out calls of `Total(currency)`. If an answer looks wrong, set the environment variable `CODEGRAPH_ENGINE=typescript` to use the older code.
