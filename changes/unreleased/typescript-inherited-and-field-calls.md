---
section: Fixed
---

The TypeScript and TSX call graph now finds methods inherited from generic base classes. Calls through a concrete receiver target its function-valued field when the field names the same function in its `typeof` annotation and initializer, rather than the interface method.
