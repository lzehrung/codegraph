---
section: Fixed
---

C field navigation, references, and rename previews now follow the receiver's declared struct or union, including typedefs, project headers, and the type in `offsetof`. A function-pointer call names its field instead of a same-named free function. Unproven macro arguments can make a field rename unsafe.
