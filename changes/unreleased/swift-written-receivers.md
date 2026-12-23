---
section: Fixed
---

`goToDefinition`, `findReferences` and the detailed call graph now follow Swift's written types on properties, inherited properties, property chains and typed `for` bindings. A same-named type in an unrelated class no longer supplies the receiver's members. A written framework or standard-library type can reach a unique member added by a visible extension. References stay partial and rename previews unsafe for members of unindexed types and struct properties that may be named by synthesized initializer labels.
