---
section: Fixed
---

Resolve same-project Python imports from `src` when the root `pyproject.toml` explicitly selects the package, including Flask-style layouts. Nested projects and unsupported layouts do not supply a target, and a competing import keeps references partial and rename unsafe.
