---
section: Fixed
---

TypeScript and TSX constructor parameter properties now resolve like declared instance fields in go-to-definition, references, rename previews, and the detailed call graph. Their constructor-local uses still name the same declaration. TypeScript field renames are now unsafe when a possible destructuring key, literal subscript, or indexed-access type cannot be updated. JavaScript destructured parameters named `readonly` and C# `ref readonly` parameters are no longer mistaken for fields.
