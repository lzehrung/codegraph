---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, a rename leaves the names alone that a module publishes for itself. `exports.name = name` and `module.exports = { name }` keep `name` for every file behind them, however the module got the value, and so does an export that gives a value its old name back. What stands behind such a name, or behind `module.exports = name`, can be renamed even if other code uses the whole module as a value. Members that are added to an exported function are found. In Go, a rename is refused if an interface asks for the new name and the type could fit it then, also where another type embeds it through an alias.
