---
section: Fixed
---

C++ references report partial coverage and rename previews stay unsafe when a class, alias, enum, or namespace may be named by an unresolved use. This includes unresolved constructor expressions, type qualifiers supplied through block using-directives, and names spelled in opaque macro replacement lists.
