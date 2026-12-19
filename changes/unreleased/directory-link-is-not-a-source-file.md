---
section: Fixed
---

Fix an importer that stayed unresolved after a mapped path, such as `known.custom` under a `languages.extensions` mapping, pointed at a directory and then back at a file or a regular file again. Git lists a link to a directory as one file, so discovery kept it in the index as an empty module and the update that followed never checked the importers of an unresolved specifier; every warm update, session and reopened disk cache then disagreed with a cold build until the importer changed. A link to a directory is no longer listed as a source file by full builds or updates, so it leaves and rejoins the listing like any other removed or added path, and full builds with a module cache no longer keep an import bound to it.
