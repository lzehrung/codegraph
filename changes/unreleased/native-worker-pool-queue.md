---
section: Internal
---

The native worker pool queues every extraction task for a free worker instead of refusing it once a queue limit is reached. A build whose pool is still at its starting size no longer parses a file on the main thread because the queue was full, and `BuildReport.workerPool` no longer counts that refusal as a failed task.
