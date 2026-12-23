---
section: Fixed
---

Fix 12 problems in command and tool output. MCP `file_deps`, `deps`, and `rdeps` list direct dependencies unless a `depth` is given, as their schema says, and pretty `refs` and `rename-preview` name the files that coverage skipped (`rename-preview --json` adds `uncheckedFiles` to the site). Pretty `callers`, `callees`, `supertypes`, and `subtypes` print `depth N`, `cycles` uses the singular and project-relative hint paths, `orient` groups each file under its folder, `symbols` prints the handle, `affected` suggests a higher `--depth`, and `search` no longer prints column `0` for a chunk. Pretty `impact` drops the empty gap after a file without symbols, and `impact` and `review` leave function-local variables out of their symbol lists and counts and say how many (`review --json` adds `functionScoped` to symbols).
