---
section: Internal
---

Each Vitest run writes its temporary files to one directory and deletes it at the end. The next run removes the directory of a run that was killed. Set `CODEGRAPH_KEEP_TEST_TEMP=1` to keep the files.
