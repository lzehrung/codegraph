---
section: Internal
---

The test suites no longer write installer locks, server locks, the compile cache or the native addon copy into the real user folders. Each test run points the user state and cache folders at its own temporary directory and deletes it at the end.
