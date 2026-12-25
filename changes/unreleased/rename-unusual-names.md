---
section: Fixed
---

Rename previews are now unsafe when a name is not a plain identifier, such as a C++ operator or destructor or a quoted TypeScript member, whose uses the preview does not edit. PHP variable renames keep the `$` and accept the new name with or without it, PHP property renames are now always unsafe, and Ruby `?` and `!` names are accepted as new method names.
