---
section: Internal
---

The affected-test selector (`npm run test:affected`) now also selects the top-level suites named for a language (`tests/<language>-*.test.ts`) when a source file of that language changes, and for every language when a shared scope file changes. These suites reach language code only through the public entry point, so import scanning missed them.
