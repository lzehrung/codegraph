---
section: Fixed
---

Two kinds of extreme source files no longer end the process: a Go file with thousands of nested parentheses in its `//go:build` line, and a Python type between quotes with thousands of parts, such as `x: "A | A | ..."`. Codegraph now leaves such a line unread and marks the answers that it could change as incomplete.
