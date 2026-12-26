---
section: Changed
---

With `CODEGRAPH_ENGINE=rust`, go-to-definition on the name of a whole module opens that module: the start of its file for JavaScript and TypeScript, and the import that binds the name for a Go package. The path in an import, an export, `require()` or `import()` works like the name. References list every place that writes a name or a path for the module, and never the uses of its first declaration. Callers, type relations and renames say that such a name stands for a module instead of reporting an unknown symbol.
