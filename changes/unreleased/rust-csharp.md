---
section: Changed
---

Codegraph now follows C# definitions and references across files, including `using` aliases, partial classes, and overloads. For example, if `Order` is split across two files, go-to-definition on `order.Total()` opens the parameterless method, and find-references leaves out calls to `Total(currency)`. Rename previews also account for interfaces and overrides and warn when a use cannot be verified.
