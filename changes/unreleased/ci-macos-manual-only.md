---
section: Internal
---

CI runs static checks once, shares one Linux build, and checks coverage across four test shards. Docs-only pull requests skip builds and tests. The macOS source lane runs only when you start CI manually. Use `npm run check:pr` for local checks before opening a pull request.
