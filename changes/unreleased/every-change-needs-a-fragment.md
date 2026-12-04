---
section: Internal
---

Every pull request now adds a `changes/unreleased/<slug>.md` fragment, and `npm run changes:check` fails when a branch adds or edits none, except on a push to `main` and on a release commit. The new `Documentation` and `Internal` sections hold documentation, refactor, test, CI, tooling, and internal performance entries, and each release publishes every fragment in `CHANGELOG.md` and in the GitHub release notes.
