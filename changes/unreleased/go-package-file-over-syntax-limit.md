---
section: Fixed
---

Fix `findReferences`, `goToDefinition` and rename preview throwing on Go code when a file of the same package exceeds the syntax tree node or depth limit (for example a generated `manifest.go`). That file is now skipped when looking up methods and embedded members, the other files of the package keep their answers, and references report `partial` coverage with `parser_degraded` and the skipped file in `affectedFiles`. A method or field that Go promotes from an embedded type is not returned while the skipped file could hide it with a method of the outer type. A local variable inside a method body is no longer taken for a method of its receiver type.
