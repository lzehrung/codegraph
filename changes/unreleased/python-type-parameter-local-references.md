---
section: Fixed
---

Python references and rename previews keep PEP 695 type parameters in generic headers and aliases separate from same-named locals. A file that could not be parsed no longer makes reference coverage partial just because it mentions an unrelated name imported by a module that also forwards the target.
