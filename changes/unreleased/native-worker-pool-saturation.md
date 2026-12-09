---
section: Changed
---

Large index builds grow the automatic native worker pool only when the main thread has time to process more results. `BuildReport.workerPool.threads` now counts the worker slots the pool had when the build ended, which can be fewer than the pool's ceiling. If the extra workers cannot start, the build finishes on the first ones and reports `startupError` with `enabled: true`. Explicit concurrency settings still take precedence.
