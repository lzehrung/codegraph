---
section: Fixed
---

`codegraph apisurface` no longer lists renamed imports from outside the project as part of its public API. For example, `from werkzeug.wrappers import Response as BaseResponse` does not publish `BaseResponse` in the report unless the module lists it in `__all__`.
