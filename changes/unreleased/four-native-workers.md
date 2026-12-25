---
section: Changed
---

Indexing uses at most 4 native worker threads. It no longer grows the pool to 8 in the middle of a large build, which cost much memory for little time. The library option `nativeThreads` still sets any other count.
