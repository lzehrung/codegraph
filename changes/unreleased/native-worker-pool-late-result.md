---
section: Fixed
---

An index build that fails or is stopped while native workers are still parsing no longer ends the process with `Unexpected message from Worker`. The pool now ignores the late result of a worker it terminated, and records a worker failure that no task was waiting on in `BuildReport.workerPool.errors`, with an empty `file`, instead of ending the process.
