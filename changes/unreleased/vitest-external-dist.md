---
section: Internal
---

Vitest now loads the built package in `dist` natively, so tests that import it (answer snapshots, the MCP docs benchmark) get one module graph. Before, a checkout whose path length matched the Vitest install path evaluated some `dist` modules twice, and the answer-snapshot test failed on an `instanceof` check.
