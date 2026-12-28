import { renderCliCommandList } from "./command-catalog.js";

export { isKnownCliCommand } from "./command-catalog.js";

export const CLI_TASK_HELP_TEXT = `codegraph - Ask structural questions about a repository

Start here:
  Configure every supported agent  codegraph install --all --dry-run
  Map a repository                 codegraph orient --root . --budget small
  Find a symbol or file            codegraph search "SessionManager" --json
  Review local changes             codegraph review
  Check runtime health             codegraph doctor

Run codegraph --help for all commands.`;

export const CLI_HELP_TEXT = `codegraph - Code analysis and dependency graph tool

Start here:
  Configure every supported agent  codegraph install --all --dry-run
  Map a repository                 codegraph orient --root . --budget small
  Find a symbol or file            codegraph search "SessionManager" --json
  Review local changes             codegraph review
  Check runtime health             codegraph doctor

Usage: codegraph <command> [options] [path]

Core commands:
${renderCliCommandList()}

For the complete catalog, run: codegraph help advanced

Graph Options:
  --resolve-node-modules      Include node_modules in resolution
  --dynamic-import-heuristics Attempt to resolve dynamic imports
  --resolution-hint <hint>    Custom resolution hint (e.g., tsconfig:path)
  --include-glob <glob>       Restrict discovered files to extra glob(s), relative to each scan root
  --ignore-glob <glob>        Exclude extra discovered files by glob, relative to each scan root
  --no-gitignore              Do not apply .gitignore files during file discovery

Build Options:
  --threads N               Number of worker threads (default: auto)
  --workers                 Force Piscina native-extraction workers (auto above 250 files)
  --cache <mode>            Cache mode for index builds: disk, memory, off
  --cache-dir <path>        Cache location override (also CODEGRAPH_CACHE_DIR); rejects the home directory or a filesystem root
  --limit N                 Result limit for hotspots/inspect summaries
  --cache-strict            Force strict content-hash cache validation
  --cache-verify            Recheck disk-cache file signatures before reuse
  --progress                Force progress output when stderr is redirected
  --no-progress             Suppress automatic index progress feedback

Analysis Output Options:
  --pretty                  Human-readable output (default)
  --json                    Structured JSON output for automation
  --duplicates              Include duplicate summary in inspect (off by default)
  --mermaid                 Output as Mermaid diagram
  --dot                     Output as DOT graph
  --sqlite <path>           Write to SQLite database
  --sql-artifacts           Include isolated SQL artifact facts in JSON graph output
  --output <path>           Write to file instead of stdout
  --stdout                  Write graph output to stdout (default)

Forgiving inputs:
  File arguments accept file:line[:column] locations from search output.
  Symbol commands accept a portable handle, qualified file::symbol path, unique exact name, file, or file:line[:column].
  refs accepts a file alone and returns references for every symbol defined in that file.
  impact and drift default to HEAD..WORKTREE; artifact, packet, and mcp infer their only subcommand.
  Read-only project commands accept an existing project-root positional where unambiguous.

Recommended review commands:
  codegraph review
  codegraph impact (defaults to HEAD..WORKTREE)
  codegraph search "auth user" --json
  codegraph explain src/auth.ts --json
  codegraph affected --base HEAD --head WORKTREE --quiet

Unfamiliar repo:
  codegraph explore "how does auth reach db?" --root .
  codegraph orient --root . --budget small

Examples:
  codegraph review
  codegraph orient ./src --budget small
  codegraph search "auth user" --json
  codegraph explore "how does auth reach db?"
  codegraph file src/auth.ts
  codegraph explain src/auth.ts --json
  codegraph affected src/auth.ts --quiet
  codegraph impact --provider git --base HEAD --head WORKTREE
  codegraph init --root .
  codegraph status --root . --json
  codegraph sync --root .
  codegraph uninit --root . --force
  codegraph packet file:src%2Fcli.ts --json
  codegraph artifact --root . --out codegraph-out --json
  codegraph mcp --root . --stdio
  codegraph viewer --root . --graph codegraph.json --open
  codegraph install --all --dry-run
  codegraph install --all --yes
  codegraph install --target codex,claude --yes
  codegraph install --refresh
  codegraph install --print-config codex
  codegraph uninstall --target codex --yes
  codegraph inspect ./src --limit 20
  codegraph inspect ./src --limit 20 --duplicates
  codegraph duplicates ./src --min-confidence medium
  codegraph graph ./src
  codegraph graph --root . ./src --include-glob "**/*.ts" --ignore-glob "**/*.spec.ts"
  codegraph skill install --agent agents
  codegraph skill install --agent codex
  codegraph skill install --agent claude
  codegraph skill install --agent cursor
  codegraph skill install --agent gemini
  codegraph skill install --agent opencode
  codegraph skill install --agent omp
  codegraph skill install --agent kilo
  codegraph skill install --target ~/.codex/skills/codegraph --force
  codegraph skill doctor
  codegraph impact --provider git --base main --head HEAD --duplicates off
  codegraph refs src/index.ts:42:10
  codegraph doctor
  codegraph symbols "CodeReviewSession" --root .
  codegraph rename-preview Service RenamedService --include-filenames --json
  codegraph refactor-plan Service --rename RenamedService
  codegraph version
  codegraph -v
`;
export const ADVANCED_HELP_TEXT = `codegraph - Complete command catalog

Commands:
${renderCliCommandList(true)}
`;

export const LIFECYCLE_HELP_TEXT = `codegraph init/status/sync/uninit - Initialize, inspect, refresh, or remove project-local Codegraph state

Usage:
  codegraph init [path] [--force] [--no-update-gitignore] [--json | --pretty]
  codegraph init --root <path> [--force] [--no-update-gitignore] [--json | --pretty]
  codegraph status [path] [--json | --pretty]
  codegraph status --root <path> [--json | --pretty]
  codegraph sync [path] [--init] [--no-update-gitignore] [--json | --pretty]
  codegraph sync --root <path> [--init] [--no-update-gitignore] [--json | --pretty]
  codegraph uninit [path] [--force] [--purge] [--json | --pretty]
  codegraph uninit --root <path> [--force] [--purge] [--json | --pretty]

State:
  Lifecycle commands own .codegraph/manifest.json metadata; a shared MCP server owns .codegraph/server.json and .codegraph/server.log. In a Git worktree, init and sync --init ensure the .codegraph/ directory is effectively ignored, appending .codegraph/ to the resolved root's .gitignore only when needed; opt out with --no-update-gitignore.
  A tracked manifest is left tracked with a warning. Uninit removes the manifest, refuses unknown .codegraph entries without --force, and keeps the cache, server.json, and server.log; it leaves the root .gitignore rule, and ordinary sync never changes ignore policy.
  Uninit --purge also removes the cache and server.log. It refuses while server.json exists (run codegraph server stop first) or when run from inside .codegraph (run it from the project root), and lists paths it cannot remove.
  Purge only removes <root>/.codegraph/. Caches configured with --cache-dir, CODEGRAPH_CACHE_DIR, or the user cache location remain; other projects' cache namespaces under this .codegraph/cache are removed and rebuild on next use.
  Init and sync may warm or update the disk cache under .codegraph/cache/index-v1/. Existing .codegraph-cache/ directories migrate automatically on the next run. Other commands do not depend on the manifest.
  Status does not build an index. It accepts --cache-dir and --cache-strict for file discovery and build-option checks, not --cache or --cache-verify.
  Without a path or --root, lifecycle commands use the nearest parent directory with .codegraph/manifest.json, without crossing a Git repository boundary; from .codegraph itself or its cache, they use the directory that contains it.
  Home and filesystem roots are also boundaries unless they are the current directory. If the current directory is inaccessible, cd to the project directory and rerun.
  Positional paths and --root are used as given and are alternatives for lifecycle commands; do not combine them.
`;

export const AFFECTED_HELP_TEXT = `codegraph affected - List tests likely affected by changed files

Usage:
  codegraph affected [file...] [--stdin] [--base <ref> --head <ref>] [--root <path>] [--depth <n>] [--filter <glob>] [--json | --quiet]

Options:
  --depth <n>       Reverse dependency traversal depth (default: 1)
  --filter <glob>   Restrict returned test files by project-root-relative glob
  --stdin           Read newline-delimited changed files from stdin
  --quiet           Print affected test paths only
`;

export const INSTALL_HELP_TEXT = `codegraph install - Configure Codegraph for supported agent clients

Usage: codegraph install [target] [--target <codex,claude,cursor,gemini,opencode,omp,kilo,agents> | --all] [--yes | --dry-run] [--refresh | --force] [--json | --pretty] [--print-config <target>] [--detect]

Targets:
  codex, claude, cursor, gemini, opencode, omp, kilo, agents
  --all selects the full catalog in the listed order without detection.

Safety:
  Interactive terminals preview changes and ask for confirmation. Noninteractive writes require --yes; use --dry-run to preview changed files or --print-config <target> to print the MCP snippet.
  --refresh previews updates to installed MCP entries and skills. Use --yes to apply only safe changes; no new clients are configured.
  --refresh cannot be combined with --all, --detect, --force, or --print-config.
  --force overwrites conflicting skill files; those collisions tell you to re-run with --force.
  --all cannot be combined with a target, --detect, or --print-config.
`;

export const UNINSTALL_HELP_TEXT = `codegraph uninstall - Remove Codegraph-owned installer configuration

Usage: codegraph uninstall [target] [--target <codex,claude,cursor,gemini,opencode,omp,kilo,agents>] [--yes | --dry-run] [--json | --pretty] [--detect]

Safety:
  Removes only Codegraph-owned marker blocks, marker files, exact bundled skill payloads, or exact installer-owned MCP entries.
`;
const SHARED_INDEX_OPTIONS_HELP = `Index options:
  Supports shared --cache, --cache-dir, --cache-strict, --cache-verify, --threads, --workers, --include-glob, --ignore-glob, and --no-gitignore options.
  Without --cache-strict, index builds use Git's change detection for tracked files and hash files that have no Git signature.
  Cache precedence is --cache-dir, then CODEGRAPH_CACHE_DIR, then cache.location from project/user config, then repository metadata, then the project root. Use cache.location "project", "repo", "user", or an absolute path. A configured anchor that resolves to the home directory or a filesystem root is rejected with an error.
  Index builds report progress automatically on an interactive stderr terminal. Use --progress to force redirected progress logs or --no-progress to suppress feedback.`;

export const EXPLORE_HELP_TEXT = `codegraph explore - Derive context from one hybrid search

Usage: codegraph explore "<query>" [--root <path>] [--limit <n>] [--max-packets <n>] [--max-paths <n>] [--no-source] [--include-graph-context] [--allow-sensitive] [--json | --pretty]

Output:
  One hybrid search plus context from top results.
  Not a first step: \`codegraph orient\`, \`codegraph search\`/\`codegraph grep\`, then \`codegraph refs\`/\`codegraph callers\`. Use explore only for context from a narrow query.
  \`analysis\` is parser backend quality, not query reasoning.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const FILE_HELP_TEXT = `codegraph file - Read a live project file with bounded line pagination

Usage: codegraph file <path> [--root <path>] [--offset <line>] [--limit <lines>] [--max-bytes <bytes>] [--include-graph-context] [--allow-sensitive] [--json | --pretty]

Cache flags require --include-graph-context. Plain file reads do not use a cache.

Output:
  Pretty output is the default and uses exact number<TAB>line source lines plus bounded graph context when requested. Use --json for structured fields.
  A file-ending newline is represented as a final numbered empty line. Follow page.nextOffset or the pretty next-page command for more lines.

Safety:
  Paths are confined to --root after realpath resolution. Binary files are rejected. Known sensitive text configs return structural key summaries; key material returns metadata only. Use --allow-sensitive for raw access subject to binary and UTF-8 guards.
`;

export const SEARCH_HELP_TEXT = `codegraph search - Ranked agent search across project context

Usage: codegraph search "<query>" [--root <path>] [--mode hybrid|symbol|path|text|graph|sql] [--limit <n>] [--from <file|handle>] [--depth <n>] [--no-snippets] [--report [--report-file <path>]] [--json | --pretty]

Search Modes:
  hybrid   Rank across files, symbols, chunks, SQL, and graph context
  symbol   Prefer indexed symbols and stable symbol handles
  path     Match file paths. Without --from, --cache and --cache-verify are not supported.
  text     Prefer text/snippet matches
  graph    Prefer graph neighborhoods
  sql      Prefer SQL object context

Output:
  Results include top-level analysis metadata plus stable handles, rank reasons, provenance, evidence, graph neighbors, follow-up commands, limits, and omission counts.
  Hybrid search is code-first by default: source files and symbols outrank docs unless you use text mode or the docs are the strongest remaining evidence.
  --report writes command and index timings to stderr; --report-file writes the same JSON report to a file without changing search output.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const GOTO_HELP_TEXT = `codegraph goto - Go to a definition

Usage: codegraph goto <file|file::symbol|symbol:...> [--root <path>] [--json | --pretty]
       codegraph goto <file>[:line[:column]] [line] [column] [--root <path>] [--json | --pretty]

A qualified symbol path or portable symbol handle resolves one definition without a location. A file-only target succeeds when the file defines one symbol; otherwise JSON returns bounded candidates. Search-result locations and portable symbol handles can be pasted directly.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const REFS_HELP_TEXT = `codegraph refs - Find semantic references

Usage: codegraph refs <file|file::symbol|symbol:...> [--root <path>] [--json | --pretty]
       codegraph refs <file>[:line[:column]] [line] [column] [--root <path>] [--json | --pretty]
       codegraph refs --file <file> [--line <line> --col <column>] [--root <path>] [--json | --pretty]

A qualified symbol path or portable symbol handle resolves one definition and reports references to it without a location. A file-only target finds references for every definition in the file.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const GREP_HELP_TEXT = `codegraph grep - Search source text or syntax trees

Usage: codegraph grep <regex> [--root <path>] [--pattern|--regex <expr>] [--glob|--include-glob|--ignore-glob <glob>] [--ignore-case|-i] [--max-hits <n>] [--json | --pretty]
       codegraph grep --query <tree-sitter-query> [--root <path>] [--json | --pretty]

A bare positional is a text regex. Use --query explicitly for Tree-sitter queries.
--json returns an envelope { items, limit, totalSeen, truncated, omitted }. For text greps, limit is the effective --max-hits cap (default 5000, max 200000). The scan probes one hit past that cap, so truncated is exact while totalSeen and omitted are lower bounds on observed hits whenever truncated is true. For --query AST greps, which are uncapped today, limit is null and truncated is always false.
`;

export const SQL_HELP_TEXT = `codegraph sql - Query a graph SQLite export read-only

Usage: codegraph sql <sqlite-path> "SELECT ..." [--json | --pretty]
       codegraph sql --db <sqlite-path> --query "SELECT ..." [--json | --pretty]
`;

export const SYMBOLS_HELP_TEXT = `codegraph symbols - Deterministic workspace-symbol lookup

Usage: codegraph symbols [query] [--root <path>] [--kind <kind,...>] [--exported] [--include-imports] [--file-glob <glob>] [--limit <0-500>] [--json | --pretty]

Matching:
  Exact and qualified symbol identities rank ahead of prefix, token, and substring matches. Imports are excluded by default; use --include-imports to include aliases.
  A query is required unless --kind or --file-glob narrows the lookup. --kind accepts function, class, variable, interface, type, default, table, view, index, constraint, routine, resource, data, module, or output.

Output:
  JSON includes portable handles, exact declaration ranges, provenance, limits, and omission counts. Pretty output is concise and intended for direct reading.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const CALLERS_HELP_TEXT = `codegraph callers - Find proven semantic callers

Usage: codegraph callers <symbol-target> [--root <path>] [--depth <1-15>] [--limit <0-500>] [--include-heuristic] [--no-caller-contexts] [--json | --pretty]

Returns grouped caller symbols and exact project-relative callsites from resolved calls edges. Also reports direct calls from module scope or anonymous bodies outside named callers; use --no-caller-contexts to omit them. --include-heuristic is accepted for forward compatibility, but current results remain limited to proven semantic edges.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const CALLEES_HELP_TEXT = `codegraph callees - Find proven semantic callees

Usage: codegraph callees <symbol-target> [--root <path>] [--depth <1-15>] [--limit <0-500>] [--include-heuristic] [--json | --pretty]

Returns grouped callee symbols and exact project-relative callsites from resolved calls edges. --include-heuristic is accepted for forward compatibility, but current results remain limited to proven semantic edges.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const SUPERTYPES_HELP_TEXT = `codegraph supertypes - Find proven supertypes

Usage: codegraph supertypes <symbol-target> [--root <path>] [--depth <1-10>] [--limit <0-500>] [--json | --pretty]

Returns only currently extracted extends and implements relationships. Results include exact locations, relation depth, provenance, limits, and omissions.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const SUBTYPES_HELP_TEXT = `codegraph subtypes - Find proven subtypes

Usage: codegraph subtypes <symbol-target> [--root <path>] [--depth <1-10>] [--limit <0-500>] [--json | --pretty]

Returns only currently extracted extends and implements relationships. Results include exact locations, relation depth, provenance, limits, and omissions.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const IMPLEMENTATIONS_HELP_TEXT = `codegraph implementations - Find proven implementations

Usage: codegraph implementations <symbol-target> [--root <path>] [--limit <0-500>] [--json | --pretty]

Type lookup follows extracted hierarchy relationships. Member lookup is supported only for members owned by an interface or trait with proven implementers; unrelated same-name members are never inferred.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const RENAME_PREVIEW_HELP_TEXT = `codegraph rename-preview - Preview a semantic rename without changing files

Usage: codegraph rename-preview <symbol-target> <new-name> [--include-comments] [--include-strings] [--include-filenames] [--max-edits N] [--json | --pretty]

Returns exact project-relative edits, conflicts, unsafe sites, candidate tests, provenance, limits, and omissions. Comment and string matches are low-confidence opt-in edits; --max-edits accepts integers from 1 to 10000.

--include-filenames requests suggestions for eligible exported class, interface, or type filenames only. Rename preview is read-only and no apply command exists.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const REFACTOR_PLAN_HELP_TEXT = `codegraph refactor-plan - Build a read-only refactor evidence packet

Usage: codegraph refactor-plan <symbol-target> [--rename <new-name>] [--max-references <0-500>] [--max-callers <0-500>] [--max-hierarchy <0-500>] [--include-source] [--json | --pretty]

Returns a target definition, references, callers, callees, type hierarchy, implementations, candidate tests, omissions, and copyable follow-ups from one semantic snapshot. Each max option accepts an independent integer from 0 to 500; --include-source opts reference context into the response.

--rename adds the authoritative read-only rename preview. Nested rename.safe is the safety decision; Codegraph does not expose an apply command and never changes source files.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const ORIENT_HELP_TEXT = `codegraph orient - Build a compact first-turn packet for agent repo context

Usage: codegraph orient [roots...] [--root <path>] [--budget small|medium|large] [--health skip|summary|full] [--report [--report-file <path>]] [--json | --pretty]

Output:
  Orientation includes summary bullets, ranked focus targets with follow-up commands, a bounded project tree, budgeted health counts, and omission counts.
  Model-readable triage is the default; --pretty remains accepted explicitly. Use --json when tooling needs exact focus reasons, limits, or omissions. Small budget defaults to --health skip. Medium and large default to --health summary, which counts cycles and unresolved imports without duplicate detection.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const PACKET_HELP_TEXT = `codegraph packet - Retrieve bounded evidence packets by file path or stable target

Usage: codegraph packet [get] <target> [--root <path>] [--json | --pretty] [--max-symbols <n>] [--max-snippets <n>] [--max-duplicates <n>]

Targets:
  Accepts file paths, symbol names, SQL object names, file:/symbol:/chunk:/sql:/graph: handles from search or explain output, and quoted review packet targets like 'review:base=<encoded-ref>;head=<encoded-ref>'.

Portable handle grammar:
  file:<url-encoded project-relative path>
  symbol:<url-encoded path>:<url-encoded local-name>:<line>:<column>
  chunk:<url-encoded path>:<line>
  sql:<url-encoded object-name>:<url-encoded path>:<line>
  graph:<url-encoded project-relative path>
  Positions use 1-based lines and columns. Columns count UTF-16 code units.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const EXPLAIN_HELP_TEXT = `codegraph explain - Explain a file, symbol, SQL object, or search handle

Usage: codegraph explain <file|symbol|sql-object|handle> [--root <path>] [--max-symbols <n>] [--max-dependencies <n>] [--max-snippets <n>] [--max-duplicates <n>] [--changed-context --base <rev> --head <rev>] [--json | --pretty]

Targets:
  File paths, symbol names, SQL object names, and handles returned by search are accepted. Portable handles use the same grammar documented under \`codegraph packet\`. Stale-handle recovery for humans is \`codegraph symbols "<query>"\` / \`codegraph search "<query>"\`; MCP callers should use \`workspace_symbols\` / \`search\`.

Output:
  Explanations include bounded symbols, dependencies, reverse dependencies, references, snippets, duplicate context, SQL facts, follow-up commands, limits, and omission counts.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const ARTIFACT_HELP_TEXT = `codegraph artifact - Build an agent-ready handoff bundle

Usage: codegraph artifact [build] [--root <path>] [--out <dir>] [--sqlite] [--graph-json] [--report] [--questions] [--force] [--json | --pretty]

Artifacts:
  codegraph.sqlite       Read-only SQLite graph artifact
  graph.json             Portable graph JSON with stable project-relative handles
  CODEGRAPH_REPORT.md    Concise report for humans and agents
  questions.json         Suggested follow-up questions with runnable commands
  manifest.json          Bundle manifest

Defaults:
  With no artifact selector flags, all artifacts are written.
  --force removes recognizable stale artifact files while preserving unrelated operator files.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const SERVER_HELP_TEXT = `codegraph server - Manage a shared project-local MCP HTTP server

Usage:
  codegraph server start [--root <path>] [--host <host>] [--port <1-65535>] [--startup-timeout-ms <1-86400000>] [--index-wait-ms <ms>] [--json] [--replace] [--warmup | --warmup-symbols | --no-warmup] [--no-watch]
  codegraph server status [--root <path>] [--json | --pretty]
  codegraph server stop [--root <path>]

Behavior:
  start runs codegraph mcp serve in a separate process, waits for a challenged /health proof, then writes .codegraph/server.json. --json emits the started registry with status and update fields; startup diagnostics go to .codegraph/server.log.
  The default server listens on 127.0.0.1:7331. A public bind requires an explicit --host. --startup-timeout-ms defaults to 15000 and covers starting the process; the warmup builds in the background and does not count against it. By default the server warms the base session cache and the search index; --no-warmup starts lazily instead, and --warmup-symbols also warms the detailed symbol graph.
  status retries proven health checks and reports a verification remedy for an unreachable or mismatched server. stop removes only confirmed stale registries or signals a Codegraph server whose root, process, and startup time match the registry.

Forwarded startup options:
  --cache, --cache-dir, --cache-strict, --cache-verify, --threads, --workers,
  --include-glob, --ignore-glob, --no-gitignore, --no-watch, --index-wait-ms, and --resolution-hint pass to mcp serve.

Safety:
  The registry stores process metadata and a non-secret credential ID. Its credential remains in the per-user Codegraph state directory, outside the project and separate from compiler cache data. An installed-version change requires an explicit server restart; Codegraph does not replace mapped native files or terminate clients automatically.
`;

export const MCP_HELP_TEXT = `codegraph mcp - Serve MCP tools for agent graph navigation

Usage: codegraph mcp [serve] [--root <path>] [--workspace <config> | --allow-parent-root] [--artifact <path>] [--stdio | --port <number>] [--host <host>] [--idle-timeout-ms <ms>] [--index-wait-ms <ms>] [--allow-build] [--warmup | --warmup-symbols | --no-warmup] [--no-watch]

Transports:
  --stdio          Bridge stdio to one compatible project owner (default); clients share its index, workers and watcher
  --port <number> Serve Streamable HTTP at /mcp
  --warmup        Build the base session cache and the search index in the background after startup (HTTP default)
  --warmup-symbols Also build the detailed symbol graph in the background
  --no-warmup     Wait for a tool call before starting the owner and building an index
  --no-watch      Do not watch project files; rely on the freshness check of each tool call
  --workspace <config> Route selected repositories from a root-confined JSON config through their own owners (stdio only)
  --allow-parent-root Intentionally index a broad non-Git root instead of requiring project selection
  --index-wait-ms <ms> Longest wait of search, explore, orient, get_file with includeGraphContext, review, packet_get, workspace_symbols, and impact for a running index build before they answer index_building (default 15000; 0 waits without limit)

Ownership:
  Automatic owners listen on loopback with an available port and reuse the verified .codegraph/server.json lifecycle.
  Stdio warms projects without a saved search index at launch. Otherwise the first tool starts the owner.
  It exits after one quiet minute, or 30 minutes for memory-only indexes or SQLite paths not set by --artifact.
  --idle-timeout-ms controls the stdio bridge separately (default 30 minutes; 0 disables).
  Different configuration, security options or runtime code require explicit server stop and reconnect, not duplicate indexes.
  Non-Git roots containing multiple independent repositories require --workspace or a selected --root before analysis starts.
  If root preflight rejects scope, mcp serve stays connected and lists its tools, but tool calls return the scope error.
  Workspace search/workspace_symbols fan out to at most two projects per call; other tools require project or qualified handles.
  Preflight bounds discovery, not project index size; scope-unknown errors never mean a complete partial index.

Index Options:
  --cache <mode>     Session cache mode: disk, memory, off
  --cache-strict     Force strict content-hash cache validation
  --cache-verify     Recheck disk-cache file signatures before reuse
  --progress         Force progress output when stderr is redirected
  --no-progress      Suppress automatic index progress feedback
  --threads N        Number of worker threads (default: auto)
  --workers          Force Piscina native-extraction workers (auto above 250 files)
  --include-glob <glob> Restrict discovered files to extra glob(s), relative to each scan root
  --ignore-glob <glob>  Exclude extra discovered files by glob, relative to each scan root
  --no-gitignore        Do not apply .gitignore files during discovery

Tools are read-only unless --allow-build is passed.
`;

export const MCP_SERVE_HELP_TEXT = `codegraph mcp serve - MCP server for agent graph navigation

Usage: codegraph mcp [serve] [--root <path>] [--artifact <path>] [--stdio | --port <number>] [--host <host>] [--idle-timeout-ms <ms>] [--index-wait-ms <ms>] [--allow-build] [--warmup | --warmup-symbols | --no-warmup] [--no-watch]

Tools:
  orient          Build a compact first-turn repo packet
  packet_get      Retrieve bounded evidence by file path or stable target
  search          Deterministic ranked search with stable handles
  get_file        Bounded project file reads inside the root
  get_symbol      Resolve a search/explain handle
  goto            Go to definition by handle, qualified symbol path, or file position
  refs            Find references by handle, qualified symbol path, or file position
  deps            List file dependencies by file, qualified symbol path, or handle
  rdeps           List reverse file dependencies by file, qualified symbol path, or handle
  path            Find shortest dependency path
  impact          Build compact impact context for a git range
  review          Build review context for a git range
  query_sqlite    Read-only row- and byte-bounded SQLite artifact query
  refresh_index   Invalidate and optionally rebuild the MCP session snapshot
  artifact_build  Build artifacts only with --allow-build

Index Options:
  --cache <mode>     Session cache mode: disk, memory, off
  --cache-strict     Force strict content-hash cache validation
  --cache-verify     Recheck disk-cache file signatures before reuse
  --progress         Force progress output when stderr is redirected
  --no-progress      Suppress automatic index progress feedback
  --threads N        Number of worker threads (default: auto)
  --workers          Force Piscina native-extraction workers (auto above 250 files)
  --include-glob <glob> Restrict discovered files to extra glob(s), relative to each scan root
  --ignore-glob <glob>  Exclude extra discovered files by glob, relative to each scan root
  --no-gitignore        Do not apply .gitignore files during discovery

Defaults:
  Transport defaults to stdio.
  HTTP transport binds to 127.0.0.1 unless --host is passed and serves /mcp.
  Stdio warms projects without a saved search index at launch. Otherwise the first tool starts the owner.
  It exits after one quiet minute, or 30 minutes for memory-only indexes or SQLite paths not set by --artifact. --idle-timeout-ms controls the bridge.
  HTTP defaults to --warmup (base session cache and search index); --warmup-symbols also warms the detailed symbol graph. --no-warmup builds only what the tool needs.
  search, explore, orient, get_file with includeGraphContext, review, packet_get, workspace_symbols, and impact wait for a running build for at most --index-wait-ms (default 15000, well below the 30 seconds that clients commonly allow). Past that they answer { "status": "index_building" } with progress and a retry hint; the build continues, and the same call succeeds once it ends. Every other tool waits for the index without a limit.
  Warmup uses the configured session cache and shared index flags.
  The server watches project files and refreshes the index in the background: 500 ms after the last change, at most once every 5 seconds. HTTP watches pause after 30 minutes without a tool call. --no-watch relies on the freshness check of each tool call instead.
  Tools are read-only unless --allow-build is passed.
`;

export const DUPLICATES_HELP_TEXT = `codegraph duplicates - Detect duplicate and near-duplicate code units

Usage: codegraph duplicates [path ...] [--root <path>] [--json | --pretty] [--profile cleanup|refactor-roi] [--sort similarity|actionability|reduced-lines] [--min-confidence high|medium|low] [--limit <n>] [--include-same-file] [--include-small] [--raw-pairs] [--no-summary]

Path behavior:
  A single positional directory becomes the project root when --root is omitted.
  Use --root . ./src to scan a subtree while keeping repository-relative paths.
  Positional paths are scan roots, not glob patterns.

Discovery filters:
  --include-glob and --ignore-glob are relative to each active scan root.
  --include-root-glob and --ignore-root-glob are project-root-relative.
  --no-gitignore disables .gitignore filtering for the current command.
  Repeat each glob flag once per pattern:
    codegraph duplicates --root . ./src --ignore-glob "tests/**" --ignore-glob "docs/**"
    codegraph duplicates --root . ./tests --ignore-root-glob "tests/languages/**"

Options:
  --pretty            Emit one-line duplicate summaries for human triage. This is the default output.
  --json              Emit grouped duplicate findings as JSON for programmatic consumers.
  --profile <name>    Apply cleanup-oriented defaults. cleanup and refactor-roi are aliases.
  --sort <mode>       Order output by similarity, actionability, or reduced-lines.
                      Pretty output defaults to actionability. Cleanup profile defaults to reduced-lines.
                      JSON defaults to similarity unless --sort is explicit.
  --min-confidence    Minimum confidence to report. Defaults to medium.
  --limit             Maximum duplicate groups to return. Defaults to 50.
  --include-same-file Report non-overlapping clones in the same file.
  --include-small     Include units below the default token floor.
  --raw-pairs         Include low-level scored unit-pair suggestions in JSON output.
  --no-summary        Suppress the pretty summary footer.
  --min-tokens        Minimum unit tokens. Defaults to 40, or 80 under cleanup profile.
  --max-tokens        Maximum fallback chunk tokens. Defaults to 800.
  --max-bucket-size   Skip candidate buckets larger than this value. Defaults to 200.
  --max-candidate-pairs
                      Keep at most this many candidate pairs for scoring, strongest evidence first. Defaults to 2000000; maximum 16000000.

Output:
  Pretty output is the default and emits one line per group with file spans, symbol or chunk labels, confidence, clone type, score, reduced lines, estimated reducible lines, token counts, heuristic family annotations, and cleanup labels.
  Pretty output also emits a compact summary footer unless --no-summary is passed.
  JSON output reports grouped duplicate findings, confidence, clone type, metrics, reduced-line fields, cleanup labels, clustered locations, omission counts including skipped candidate pairs, and pair stats.
  When --max-candidate-pairs drops pairs, stats.candidatePairBudget names the limit and the skipped count, and pretty output says the results are partial.
  Progress for unit collection, candidate pairs, scoring, and grouping, and the total elapsed time, goes to stderr; use --progress or --no-progress.
  Grouped duplicate JSON uses schemaVersion 3.
  --raw-pairs is only supported with similarity-ranked JSON output and cannot be combined with the cleanup profile.
`;

export const DRIFT_HELP_TEXT = `codegraph drift - Compare architecture drift between graph states

Usage: codegraph drift [roots...] [--root <path>] (--base <ref> | --base-artifact <dir>) [--head <ref>] [--json | --pretty] [--fail-on <kind[,kind...]>] [--hotspot-jump-threshold <n>] [--limit <n>] [--graph-edges <full|summary|off>] [--public-api <all|removals|off>]

Signals:
  Compares dependency cycles, hotspots, unresolved imports, public API symbols, duplicate group counts, and graph edges.
  Drift is structural architecture comparison, not runtime validation, compiler diagnostics, or a style linter.
  Git revisions use temporary checkouts. Drift does not accept cache flags.

Options:
  --head <ref>                    Git ref for the head snapshot. Defaults to the current checkout; with --base-artifact, only the current checkout is supported (., WORKTREE).
  --fail-on <kind[,kind...]>      Exit 1 only when one of the selected finding kinds is present.
  --hotspot-jump-threshold <n>    Minimum absolute hotspot score delta to report.
  --limit <n>                     Maximum findings to emit in the report output.
  --graph-edges <mode>            Graph edge detail mode: full, summary, or off.
  --public-api <mode>             Public API finding mode: all, removals, or off.
`;

export const VIEWER_HELP_TEXT = `codegraph viewer - Serve the bundled graph visualization viewer

Usage: codegraph viewer [--root <path>] [--graph <root-confined-json>] [--host <host>] [--port <0-65535>] [--open] [--print-url]

Without --graph, the viewer builds a fresh graph projection from the current project and its automatically validated disk cache whenever the UI loads or reloads /graph.json.
With --graph, it serves the root-confined exported snapshot at the same route instead.
Graph paths must stay inside the selected root (the current directory by default) both lexically and after symlink resolution.

Options:
  --graph <path>    Root-confined exported graph JSON to inspect instead of the current project.
  --host <host>     Listener host. Defaults to 127.0.0.1.
  --port <port>     Listener port. Defaults to 4173; 0 selects an available port.
  --open            Open the server URL in the platform browser.
  --print-url       Print the deterministic URL and exit without starting a server. Cannot use --open or --port 0.
`;

export const INDEX_HELP_TEXT = `codegraph index - Build the project symbol index

Usage: codegraph index [roots...] [--root <path>] [--json | --pretty | --full] [--verbose] [--cache <mode>] [--cache-strict] [--cache-verify] [--threads N] [--workers]

Output:
  Builds or refreshes the project symbol index and graph. Default output is a compact file/edge count; --json/--full includes module details.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const GRAPH_HELP_TEXT = `codegraph graph - Build a dependency graph

Usage: codegraph graph [roots...] [--root <path>] [--json | --pretty | --mermaid | --dot] [--sqlite <path>] [--output <path> | --stdout] [--sql-artifacts] [--resolve-node-modules] [--dynamic-import-heuristics]

Output:
  Emits a file dependency graph for the selected roots. Use --json/--pretty/--mermaid/--dot/--sqlite for machine-readable or explicit human formats.

Plain graph does not use a cache. Cache flags require --symbols, --symbols-only, --symbols-detailed, --sqlite, or --cache-verify.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const REVIEW_HELP_TEXT = `codegraph review - Generate a code review report for a git range

Usage: codegraph review [project-root] [--root <path>] [--base <ref>] [--head <ref>] [--changed-since <ref>] [--json | --pretty] [--max-tests <n>] [--max-callsites <n>]

Defaults:
  Git-backed review defaults to HEAD..WORKTREE when --base/--head/--changed-since are omitted.

Options:
  --base <ref>         Base revision. Defaults to HEAD unless --changed-since is used.
  --head <ref>         Head revision or WORKTREE for local changes. Defaults to WORKTREE unless --changed-since is used.
  --changed-since <ref>  Compare the current worktree against a single revision without inventing a head ref.
  --max-tests <n>      Cap candidate tests included in the report.
  --max-callsites <n>  Cap call sites included in the report.
  --json               Structured review report for automation.
  --pretty             Human-readable review summary (default when --json is absent).

${SHARED_INDEX_OPTIONS_HELP}
`;

export const IMPACT_HELP_TEXT = `codegraph impact - Analyze PR impact between two revisions

Usage: codegraph impact [project-root] [--provider git|github|raw] [--base <ref>] [--head <ref>] [--json | --pretty] [--duplicates <mode>]

Defaults:
  Git provider defaults to HEAD..WORKTREE when --base/--head are omitted.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const INSPECT_HELP_TEXT = `codegraph inspect - Summarize repo structure and recommend next commands

Usage: codegraph inspect [roots...] [--root <path>] [--limit <n>] [--duplicates] [--json | --pretty]

${SHARED_INDEX_OPTIONS_HELP}
`;

export const DEPS_HELP_TEXT = `codegraph deps - List file dependencies

Usage: codegraph deps <file|file::symbol|symbol:...> [--root <path>] [--depth <n> | --all] [--json | --pretty]

By default, outputs dependencies through depth 1. Use --depth for another finite output depth, or --all to include every depth.

A qualified symbol path or portable symbol handle uses its declaring file for file-graph traversal. Use callees for symbol-level call relationships.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const RDEPS_HELP_TEXT = `codegraph rdeps - List reverse file dependencies

Usage: codegraph rdeps <file|file::symbol|symbol:...> [--root <path>] [--depth <n> | --all] [--json | --pretty]

By default, outputs reverse dependencies through depth 1. Use --depth for another finite output depth, or --all to include every depth.

A qualified symbol path or portable symbol handle uses its declaring file for file-graph traversal. Use callers for symbol-level call relationships.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const PATH_HELP_TEXT = `codegraph path - Find the shortest dependency path between files

Usage: codegraph path <from-file> <to-file> [--root <path>] [--json | --pretty]

${SHARED_INDEX_OPTIONS_HELP}
`;

export const CYCLES_HELP_TEXT = `codegraph cycles - Detect dependency cycles

Usage: codegraph cycles [roots...] [--root <path>] [--sort priority|size|fanin] [--json | --pretty]

Cache flags apply to whole-project cycles only. Positional scan roots do not use a cache.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const HOTSPOTS_HELP_TEXT = `codegraph hotspots - Rank files by fan-in and fan-out connectivity

Usage: codegraph hotspots [roots...] [--root <path>] [--limit <n>] [--json | --pretty]

${SHARED_INDEX_OPTIONS_HELP}
`;

export const UNRESOLVED_HELP_TEXT = `codegraph unresolved - List unresolved project imports

Usage: codegraph unresolved [project-root] [--root <path>] [--json | --pretty]

${SHARED_INDEX_OPTIONS_HELP}
`;

export const LINKS_HELP_TEXT = `codegraph links - Check local Markdown links

Usage: codegraph links [project-root] [--root <path>] [--json | --pretty] [--verbose]

Checks local Markdown file, reference, fragment, and root-boundary targets. External links are skipped.

Discovery options:
  --include-glob <glob> Restrict discovered files to extra glob(s), relative to each scan root
  --ignore-glob <glob>  Exclude extra discovered files by glob, relative to each scan root
  --no-gitignore        Do not honor .gitignore during discovery

Config discovery.ignoreGlobs / discovery.includeGlobs from codegraph.config.json also apply.
`;

export const APISURFACE_HELP_TEXT = `codegraph apisurface - Summarize exported API symbols

Usage: codegraph apisurface [project-root] [--root <path>] [--undocumented] [--json | --pretty]

--undocumented lists checkable local exports without a captured docstring; partial coverage names unchecked files. Re-exports are omitted.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const GRAPH_DELTA_HELP_TEXT = `codegraph graph-delta - Report file-level graph changes

Usage: codegraph graph-delta [project-root] [--root <path>] [--git-base <ref> | --changed-since <ref>] [--json | --pretty]

By default, graph-delta reads the last recorded edges but does not update the disk cache. --cache-verify requires --cache disk.

${SHARED_INDEX_OPTIONS_HELP}
`;

export const DOCTOR_HELP_TEXT = `codegraph doctor - Inspect backend/runtime state and local graph artifacts

Usage: codegraph doctor [artifact-path] [--root <path>] [--json | --pretty]

Output:
  Reports installed version, available updates, required native addon status, and local artifact presence.
  Checks the MCP server registry in --root (default: the current directory) for version drift.
  Exits non-zero when the native addon cannot load.
`;

export const CHUNK_HELP_TEXT = `codegraph chunk - Chunk a file for embeddings

Usage: codegraph chunk <file-path> [--root <path>] [--layout partition|nested] [--language <id>] [--min-tokens <n>] [--max-tokens <n>] [--max-chars <n>] [--text] [--json | --pretty]

The file must be under --root (default: the current directory); a file outside it exits with status 2.
filePath and chunk IDs are relative to --root, so every checkout of a project gets the same IDs.
--layout nested also returns each declaration inside a chunk as an overlapping chunk.
`;

export const SKILL_HELP_TEXT = `codegraph skill - Install or inspect the bundled agent skill

Usage:
  codegraph skill install [--agent <name> | --target <dir>] [--force] [--json | --pretty]
  codegraph skill print-path [--agent <name> | --target <dir>] [--json | --pretty]
  codegraph skill doctor [--agent <name> | --target <dir>] [--json | --pretty]
`;

export const DUMPMOD_HELP_TEXT = `codegraph dumpmod - Dump one indexed module

Usage: codegraph dumpmod <file> [--root <path>] [--json | --pretty]

${SHARED_INDEX_OPTIONS_HELP}
`;

export const VERSION_HELP_TEXT = `codegraph version - Print the installed Codegraph version

Usage: codegraph version [--json | --pretty]
`;

export function helpTextForCommand(command: string, positionals: readonly string[]): string | undefined {
  if (command === "explore") return EXPLORE_HELP_TEXT;
  if (command === "file") return FILE_HELP_TEXT;
  if (command === "search") return SEARCH_HELP_TEXT;
  if (command === "goto") return GOTO_HELP_TEXT;
  if (command === "refs") return REFS_HELP_TEXT;
  if (command === "grep") return GREP_HELP_TEXT;
  if (command === "sql") return SQL_HELP_TEXT;
  if (command === "symbols") return SYMBOLS_HELP_TEXT;
  if (command === "callers") return CALLERS_HELP_TEXT;
  if (command === "callees") return CALLEES_HELP_TEXT;
  if (command === "supertypes") return SUPERTYPES_HELP_TEXT;
  if (command === "subtypes") return SUBTYPES_HELP_TEXT;
  if (command === "implementations") return IMPLEMENTATIONS_HELP_TEXT;
  if (command === "rename-preview") return RENAME_PREVIEW_HELP_TEXT;
  if (command === "refactor-plan") return REFACTOR_PLAN_HELP_TEXT;
  if (command === "orient") return ORIENT_HELP_TEXT;
  if (command === "packet") return PACKET_HELP_TEXT;
  if (command === "explain") return EXPLAIN_HELP_TEXT;
  if (command === "affected") return AFFECTED_HELP_TEXT;
  if (command === "install") return INSTALL_HELP_TEXT;
  if (command === "uninstall") return UNINSTALL_HELP_TEXT;
  if (command === "init" || command === "status" || command === "sync" || command === "uninit")
    return LIFECYCLE_HELP_TEXT;
  if (command === "drift") return DRIFT_HELP_TEXT;
  if (command === "duplicates") return DUPLICATES_HELP_TEXT;
  if (command === "artifact") return ARTIFACT_HELP_TEXT;
  if (command === "viewer") return VIEWER_HELP_TEXT;
  if (command === "index") return INDEX_HELP_TEXT;
  if (command === "graph") return GRAPH_HELP_TEXT;
  if (command === "review") return REVIEW_HELP_TEXT;
  if (command === "impact") return IMPACT_HELP_TEXT;
  if (command === "inspect") return INSPECT_HELP_TEXT;
  if (command === "deps") return DEPS_HELP_TEXT;
  if (command === "rdeps") return RDEPS_HELP_TEXT;
  if (command === "path") return PATH_HELP_TEXT;
  if (command === "cycles") return CYCLES_HELP_TEXT;
  if (command === "hotspots") return HOTSPOTS_HELP_TEXT;
  if (command === "unresolved") return UNRESOLVED_HELP_TEXT;
  if (command === "links") return LINKS_HELP_TEXT;
  if (command === "apisurface") return APISURFACE_HELP_TEXT;
  if (command === "graph-delta") return GRAPH_DELTA_HELP_TEXT;
  if (command === "doctor") return DOCTOR_HELP_TEXT;
  if (command === "chunk") return CHUNK_HELP_TEXT;
  if (command === "skill") return SKILL_HELP_TEXT;
  if (command === "dumpmod") return DUMPMOD_HELP_TEXT;
  if (command === "version") return VERSION_HELP_TEXT;
  if (command === "server") return SERVER_HELP_TEXT;
  if (command === "mcp") {
    return positionals[0] === undefined || positionals[0] === "serve" ? MCP_SERVE_HELP_TEXT : MCP_HELP_TEXT;
  }
  return undefined;
}
