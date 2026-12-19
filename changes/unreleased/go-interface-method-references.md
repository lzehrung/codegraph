---
section: Fixed
---

Go interface method declarations no longer appear as references to concrete methods with the same name. Go-to-definition, references, and the detailed call graph identify the interface declaration when the receiver's type is known. A receiver stays unresolved when multiple build-tag variants declare its package type. Rename previews warn when a method may be required for implicit interface satisfaction or a struct field may be named by an unresolved literal key.
