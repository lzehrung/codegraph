---
section: Internal
---

A disk update that finds no changed file no longer computes a module row key for every listed file. The project snapshot records the key of each file's module row, and the key options they were computed under, when it is written; a load compares each row's key with the recorded one. A project snapshot written before this change serves no module row, and existing caches rebuild once.
