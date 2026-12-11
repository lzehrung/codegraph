---
section: Fixed
---

Index updates now find new and edited files below a scan root that Git ignores. Exact file scopes no longer reuse or change the shared project index; scoped `inspect` and `hotspots` parse only the selected files on each run. Agent sessions report the files accepted by the index. A warm bare file listing checks current ignore rules, which can add six Git processes and a probe in each candidate directory.
