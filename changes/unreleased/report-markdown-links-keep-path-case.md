---
section: Fixed
---

The `markdownLinks` result of impact and review reports now keeps the case of directory names on Windows and macOS. Before, it printed `docs/Guide.md` for `Docs/Guide.md`, because it read the lowercased index keys, so its paths did not match the changed files or the result of `codegraph links`.
