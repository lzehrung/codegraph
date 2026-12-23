---
section: Fixed
---

C++ classes whose head has an export or visibility macro before the name (`class LIB_API Widget : public Base {`) keep their name, members, base classes and rename sites, so go-to-definition, references, call edges and type hierarchy reach them instead of a class named after the macro.
