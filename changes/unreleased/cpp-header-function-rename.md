---
section: Fixed
---

C++ rename previews no longer leave behind an include-linked function prototype or its qualified callers while reporting the rename as safe. References and rename edits cover both declarations when their identity is proven; uncertain matches make the preview unsafe.
