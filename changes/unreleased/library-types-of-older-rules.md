---
section: Changed
---

Eleven optional fields of the library's types, such as `moduleRecords` in the report of the workers, never have a value any more, because only the older rules for Python, JavaScript and TypeScript gave them one. They stay in the types and are marked as deprecated. `collectImportsForFile` now also says where the name of a Python `import os` or `import a.b as c` stands (`localRange`).
