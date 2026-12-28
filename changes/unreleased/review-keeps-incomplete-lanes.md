---
section: Internal
---

The pre-merge review keeps a lane that reports `incomplete` for any reason, lists it with its reason and ends `incomplete` instead of failing and dropping the other lanes' results. Its timing session also times `findReferences`. The one-file timing there and in `bench:paired` adds a declaration to a median-sized source file instead of editing whichever file is listed first or appending a comment.
