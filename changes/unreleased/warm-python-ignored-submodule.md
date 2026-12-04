---
section: Fixed
---

A rebuild that binds a Python `from pkg import name` to an ignored or otherwise unlisted `name.py`, `name.pyi`, or `name/__init__.py` no longer serves the earlier detailed graph from the disk cache with the old `import` binding kind. A directory with no initializer (a namespace package) is not covered. A warm update still does not notice such a module appearing or going until the importer or the package initializer changes or the cache is rebuilt, which `docs/language-parity.md` now states. The disk caches of projects with such Python bindings rebuild once after the upgrade.
