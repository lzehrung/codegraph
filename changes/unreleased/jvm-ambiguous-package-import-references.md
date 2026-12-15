---
section: Fixed
---

Report `findReferences` as `partial` with `unresolved_import`, and `previewRename` as unsafe, for a Java or Kotlin declaration whose name two or more files declare in one package, when a file imports that name or has a use of it, from the same package or through `import lib.*`, that resolves to no declaration. Those uses stayed unresolved while the references were reported `complete` and the rename `safe`; this covers Kotlin overloads and extensions and a class beside its same-named factory function. A file whose uses all bind (by receiver, by argument count, or through an explicit import of another package's name such as `import java.io.IOException`), a same-named declaration in another package, a name with one declarer, and a name nothing imports or uses stay complete and safe to rename.
