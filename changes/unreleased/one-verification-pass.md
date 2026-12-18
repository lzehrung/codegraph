---
section: Internal
---

Contributor guidance runs the full `npm run check:pr` gate once per change on the final rebased head, measures performance once, runs one `codegraph-pre-merge` review per change, and verifies fix rounds from the reviewer's repros and the answer ledger instead of a new review.
