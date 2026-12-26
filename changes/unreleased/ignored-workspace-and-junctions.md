---
section: Fixed
---

Callers and call graphs now follow a `go.work` that the project ignores when it names another module. Before, they kept the calls of the old one, also after a new command. In a Git project on Windows, an update now leaves out the files of a folder that a junction took out of the project, as a new index does. Before, it kept them, and a live session failed.
