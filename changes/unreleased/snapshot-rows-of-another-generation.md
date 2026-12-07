---
section: Fixed
---

Fix an update that served a stale module after a disk build stopped before it wrote its manifest. Such a build leaves newer module rows beside the older project snapshot, and a later update used them when the source returned to the snapshot's bytes. The same happened after a build over a list of files, and a deleted file's row could reappear as a module. The snapshot now serves a module row only under the key of the file's recorded signature, and extracts the file again otherwise.
