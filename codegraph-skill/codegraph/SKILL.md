---
name: codegraph
description: "Use for symbol definitions, references, call hierarchy, file dependencies, change impact, duplicate triage, and rename previews when plain text search is too shallow."
---

# codegraph

Use Codegraph for definitions, references, calls, dependencies, and change impact.
Use plain text search for exact strings, logs, config keys, and prose.
Results are static evidence, not runtime proof.

Prefer mounted MCP tools for repeated queries (warm index); otherwise use the CLI.
MCP accepts flat schema fields, not CLI flags or per-call roots.
Use `--json` for exact fields, ranges, or handles; do not parse display text.
Use `codegraph help <command>` (`codegraph help advanced` for all commands) for flags, and MCP schemas for fields and limits.

## Tool map

| Task                           | CLI                                            | MCP                            |
| ------------------------------ | ---------------------------------------------- | ------------------------------ |
| Map an unfamiliar repo         | `codegraph orient`                             | `orient`                       |
| Find a declaration by name     | `codegraph symbols "Name"`                     | `workspace_symbols`            |
| Search code, paths, docs, SQL  | `codegraph search "query"`                     | `search`                       |
| Find a definition              | `codegraph goto <target>`                      | `goto`                         |
| Find all references            | `codegraph refs <target>`                      | `refs`                         |
| Find callers or callees        | `codegraph callers` / `callees <sym>`          | `calls` (`direction`)          |
| Find file imports or importers | `codegraph deps` / `rdeps <file>`              | `file_deps` (`direction`)      |
| Find shortest file path        | `codegraph path <from> <to>`                   | `path`                         |
| Find base or derived types     | `codegraph supertypes` / `subtypes <sym>`      | `type_hierarchy` (`direction`) |
| Find implementations           | `codegraph implementations <sym>`              | `implementations`              |
| Read live source lines         | `codegraph file <path>`                        | `get_file`                     |
| Get context for a target       | `codegraph packet get <target>`                | `packet_get`                   |
| Resolve a search handle        | `codegraph explain <handle>`                   | `get_symbol`                   |
| Review local or branch diff    | `codegraph review [--base <ref> --head <ref>]` | `review` (`base`, `head`)      |
| Analyze change impact          | `codegraph impact [--base <ref> --head <ref>]` | `impact` (`base`, `head`)      |
| List affected test candidates  | `codegraph affected --base <ref> --head <ref>` | (CLI only)                     |
| Build refactor evidence packet | `codegraph refactor-plan <sym>`                | `refactor_plan`                |
| Preview a semantic rename      | `codegraph rename-preview <sym> <name>`        | `rename_preview`               |
| Search plus top-result context | `codegraph explore "query"`                    | `explore`                      |

## Target forms

Use project-relative paths. CLI `--root` sets the project boundary; MCP uses its startup root.
Queries reuse the disk index automatically; `init`, `index`, and `sync` are not prerequisites.

- CLI `goto` / `refs`: pass `file:line:column`, `file::symbol`, a returned `symbol:` handle, or `file` alone (`refs` checks every definition; `goto` resolves a single-definition file or returns candidates). Do not mix forms.
- `goto` with `note: likely definition, not certain` (JSON: `provenance.confidence` is `low`) is a best match, not proof. Read the source before you rely on it.
- `goto` import provenance names the imported file, including a barrel. For a Go package resolved by the Rust engine it names the selected declaration's file.
- CLI `<sym>` (`callers`, `callees`, `supertypes`, `subtypes`, `implementations`, `rename-preview`, `refactor-plan`): pass a returned `symbol:` handle, a unique exact name, a single-definition file, or `file:line[:column]`. Ambiguous names return copyable handles.
- CLI `deps` / `rdeps` and MCP `file_deps`: pass a file, `file::symbol`, or `symbol:` handle. They traverse the declaring file, not symbol calls, and list direct dependencies unless you pass `--depth` / `depth`.
- MCP `goto` / `refs`: pass `file`, `line`, `column` together, or pass `handle` (`symbol:` handle or `file::symbol`). Never mix `handle` with coordinates.
- MCP `calls`, `type_hierarchy`, `implementations`, `rename_preview`, `refactor_plan`, `get_symbol`: pass a returned `handle`. Do not invent handles.
- MCP `review` and `impact` require `base` and `head`. CLI `review` and `impact` default to local changes.

## Recommended order

1. Known target: call `goto`, `refs`, `calls`, `file_deps`, or `get_file`. Use `orient` only for a repo map.
2. Unknown location: call `workspace_symbols` / `symbols` for declarations, or `search` for broader queries.
3. Read source, then follow `refs`, `calls`, or `file_deps`. Do not start with `explore`; it is one search plus top-result context, with no query planning.
4. Before renaming, inspect `refs` and `refactor_plan` / `rename_preview`. After edits, run `review`, `impact`, or `affected`, then run tests.

## When to trust an answer

- Require `referenceCoverage.state: complete` before claiming no other uses. For `unaccounted_occurrence`, read the indicated token before renaming or deleting; JSON gives `referenceCoverage.unaccountedOccurrence` with the file and range. Skipped files use `referenceCoverage.affectedFiles` or `unsafeSites[].uncheckedFiles`. Even `complete` covers indexed candidates only, not dynamic imports or wider compiler units outside same-directory lookup.
- Missing `calls`, `type_hierarchy`, or `implementations` edges do not prove absence.
- `truncated`, `omitted`, and `omittedCounts` mark incomplete results; narrow the query or raise the limit.
- `sourceTooLarge` and `queryFailure` in `analysis` / backend reports mean skipped or failed work, not absent symbols.
- If MCP `freshness` is `stale`, call `refresh_index` and retry. The watcher normally refreshes in the background.
- On cold start, `{ "status": "index_building" }` with `progress` is normal: call the same tool again; do not restart or switch tools.
- Rename and refactor tools never edit source; no apply tool exists. Treat `safe: false` (or `rename.safe`), conflicts, unsafe sites, omissions, and `sectionIssues` as blockers. Keep `#` for JS/TS private members. Filename matches are suggestions only.
- An SCSS class or ID rename is always unsafe. Check HTML, templates, scripts, and CSS Modules composition rules by hand.
- A `rename_preview` conflict says why the new name fails: `invalid_identifier` (reserved or changes test discovery), `name_collision` or `shadowing` (taken). Choose another name.
- `recreates_resource` is different: Terraform would delete the resource or module and create it again. Never apply such a rename without the `moved` block that the message describes.
- JSON default exports return `not_found` (exit 1) from CLI `refs` and an empty MCP `refs` result; `goto` resolves the module identity.
- Duplicate matches, candidate tests, and `callCompatibility` hints are leads; verify with tests.
- `affected` follows reverse dependencies only to `--depth` (default `1`); `None detected` is not proof that no test applies, so raise `--depth`.
- Pretty `impact` and `review` leave function-local variables out of their symbol lists and counts and say how many; JSON keeps them with `functionScoped: true`.
- Sensitive files return summaries by default; use `--allow-sensitive` / `allowSensitive: true` only when intentional.

## Recovery and exit codes

- MCP startup or transport failure: stop retrying, run `codegraph doctor`, and use the CLI.
- Doubtful C, C++, C#, Java, Kotlin, PHP, Ruby, Rust, SQL, Terraform, or Zig answer: compare it with `CODEGRAPH_ENGINE=typescript codegraph ...`, which uses the older engine. `codegraph doctor` names the engine of each language family.
- Package changed on disk error: restart the MCP client. `refresh_index` reloads project state only.
- Unknown root scope error: restart MCP with `--root <project>` or `--workspace <config>`.
- Exit codes: `0` = success (including empty results); `1` = findings, no target, or failure (read output); `2` = invalid usage.
- First CLI run may build an index (progress on stderr). Do not overwrite config, delete caches, or stop unrelated processes.

## Other commands

- `inspect`, `hotspots`, `cycles`, `unresolved`, `apisurface`: architecture and export checks. If Python `apisurface` reports partial coverage, its list does not prove that names are absent.
- `duplicates`: duplicate code.
- `links`: local Markdown links.
- `grep`: regex or Tree-sitter queries.
- `chunk` / `dumpmod`: embedding chunks or one indexed module.
- `drift` / `graph-delta`: architecture drift across Git refs, or edge changes since last disk build. `drift` skips API additions and removals for files with partial API lists.
- `graph` / `artifact` (`artifact_build`): Mermaid, JSON, DOT, SQLite exports, or artifact bundles.
- `sql` / `query_sqlite`: read-only SQLite queries.
- `workspace_projects` (MCP): list repos in workspace mode.
- `server`, `init`, `status`, `sync`, `uninit`: optional HTTP server and lifecycle metadata.
- `doctor`, `install`, `skill`, `viewer`: runtime health, client setup, and human-only graph UI.

CLI package: `@lzehrung/codegraph`, not unscoped `codegraph`.
