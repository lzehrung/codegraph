---
section: Changed
---

`codegraph chunk` reports `filePath` relative to `--root` (the current directory by default), with `/` separators, and chunk IDs use that path, so a file gets the same IDs in every checkout; before, both held the absolute path. A file outside `--root`, also through a link, now exits with code 2 instead of being chunked. Pretty output indents each chunk by its depth and shows its `kind` and `names` instead of its type and name.
