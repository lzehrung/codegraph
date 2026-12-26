---
section: Fixed
---

Python rename previews no longer call a rename safe when it leaves a project override, a related class's attribute declaration, or a literal `__all__` entry behind. References to attributes shared by related classes report partial coverage without losing their proven sites.
