---
section: Fixed
---

Fix go-to-definition in Go that did not end, or used memory until the process stopped, at a local or parameter named like the package of its own type (`var bytes bytes.Buffer`, `func(bug bug.Bug)`) and at member uses through it. Such a site now reports `not_found`. References that such a use may name report partial coverage, so a rename preview through it is unsafe.
