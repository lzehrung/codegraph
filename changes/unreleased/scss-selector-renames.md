---
section: Fixed
---

Renaming an SCSS selector such as `.card` or `#panel` no longer looks safe when Codegraph cannot check its uses in HTML, templates, or scripts. Reference lists mark these selectors as partial, and the rename preview tells you where to check for uses by hand, including CSS Modules composition rules.
