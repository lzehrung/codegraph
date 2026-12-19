---
section: Internal
---

Run only affected Vitest suites in `npm run check:pr` unless a shared test input needs a full run. Use `npm run test:affected -- --dry-run` to see why each suite was selected. CI retains full test coverage.
