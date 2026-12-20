---
section: Fixed
---

Go-to-definition, references, and rename previews now include directly declared fields and embedded type names in keyed Go literals, including one level of elision when a collection proves the struct type. Direct collection aliases such as `type Rows = []Row` are included in symbol lookup and detailed graphs. Unproven field owners and competing same-package type aliases keep rename previews unsafe. The detailed graph no longer reports a promoted Go method call when a skipped file in the receiver's package could hide it.
