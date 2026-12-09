---
section: Fixed
---

The memory module cache no longer mixes the rows of two project roots when one root's path ends in `::` and a name. A build could list a sibling root's row as a deleted file and remove it, so a later build of that root lost warm rows.
