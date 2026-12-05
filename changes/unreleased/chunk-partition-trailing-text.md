---
section: Changed
---

A comment or code that starts on the line where a chunk ends, such as a trailing comment or the comma after an object member, now joins that chunk instead of becoming a chunk of its own. Whitespace between chunks splits at its last line break, so the indentation of a line belongs to the chunk that starts on it and neighboring chunks no longer share a line.
