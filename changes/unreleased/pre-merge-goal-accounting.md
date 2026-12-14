---
section: Internal
---

`codegraph-pre-merge` splits `goals` into items at line breaks and numbered clauses (`(1)`, `1.`) instead of at every sentence, so a paragraph of checks gives one item per check. A goal accounting mistake that a lane repeats after its correction round no longer fails the review: the lane keeps its findings and measurements, the item counts as not probed, the report lists it as an unprobed goal, the outcome is not clean, and a rerun with the same `scratch` runs only the lanes that own it. `codegraph-fix` reports the status `incomplete` while its review leaves a goal item unprobed.
