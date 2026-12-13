---
section: Fixed
---

A build over an explicit file list (`buildProjectIndexFromFiles`, and `index` or `graph` with `--changed-since` or `--git-base`) now follows a file that is deleted and later restored, moved away and back, or created while an importer stays in the list. Before, an unchanged importer could keep an unresolved import, so go-to-definition, references, and the detailed graph differed from a cold build. The build now deletes the cached row of a file it proves missing and extracts an importer again when a file edge matches its unresolved import or re-export, including Java named static imports. A build that reads but does not rewrite a manifest skips replacement rows for importers found stale before edge collection and for JSON import repairs; the project snapshot rejects rows with a different key.
