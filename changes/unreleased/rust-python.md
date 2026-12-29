---
section: Changed
---

`codegraph graph --symbols-detailed --json` now links a Python function that reads `self.app.name` to the declaration of `name`. `codegraph apisurface` shows `run`, not `helper`, when a module declares both but lists only `run` in `__all__`. `codegraph symbols` leaves parameters out of file-wide listings, but you can still jump to or rename them. If a Python answer looks wrong, run `CODEGRAPH_ENGINE=typescript codegraph goto app.py:5:12` to try the previous code.
