# Zig answer checker

Ask what a written Zig name means, then compare that with Codegraph's go-to-definition, reference lists marked complete, and renames marked safe. For example, the marked workspace distinguishes a struct's `measure` method from another type's method of the same name; a call through an unconstrained `anytype` parameter is undecided.

## Evidence

- Zig's tokenizer provides the census, and its AST and AstGen identify malformed files, erroneous names and `anytype` contexts. `zig ast-check` locates compiler errors; an error is not evidence that a name is outside the project. Ordinary strings and comments are not identifiers. The argument to `@import` is an exception: it refers to a module.
- Zig does not export its resolved bindings. ZLS's `textDocument/declaration` supplies written binding positions. For `const Alias = @import("row.zig").Row`, navigation can open either `Alias` or the original `Row`; a whole-file import may open the imported file. These alternate destinations are scored apart (`conventions.alias`). Lists must cover uses of the name asked for. Renaming `Alias` edits its spelling and its uses, not the original `Row` or the selector that names it; renaming `Row` does not rename `Alias` and its uses.
- The checker accepts a binding only at a written identifier of the same name in a clean part of the target file. The compiler's syntax distinguishes primitive expressions such as `u8` from fields, tags, and quoted names with the same spelling. Primitive expressions, builtins, and actual targets in another unscored file count as outside. A name with no reliable target remains undecided, with a reason.
- The 21 generated programs acquire a value with `init`, a literal, a pointer, an optional, `try`, array and slice elements, loop and switch captures, a field, a factory, `@This`, `self`, and a generic `List(T)`, among other forms. Each asks for the same method in 10 positions. In these programs the checker hides the method declaration and checks which written uses Zig rejects. A disagreement is undecided; a compiler witness can settle a name that ZLS misses.
- Third-party build files, build scripts and binaries are never run. The declared root files and import flags are used directly with `zig test -fno-emit-bin`; only the generated programs' tests are executed. `std.testing.refAllDecls` asks for the root's declarations, but Zig still analyzes lazily and a generic function may have no checked instantiation. A passing check cannot prove all such bindings.
- Every offered rename is applied to a copy. The checker checks known uses and extra edits, checks the changed program where possible, and compares targets again when a rename uses an existing spelling. If the original project cannot type-check, changed files still get `ast-check`; a lack of new errors is not a safe verdict. Reflection strings and unresolved names of the same spelling are also grounds for doubt.

ZLS establishes most real-project bindings, not the Zig compiler. In particular, a plausible member answer need not be correct in every compilation. Missing package dependencies, generated modules, target-specific branches, and `comptime` type construction limit the evidence. A hidden view leaves the sources on disk but takes those files out of Codegraph's index. A complete list still has to account for proven uses in the hidden files.

## Coverage of the reference

| Pinned project | Role                        | Written names | Decided |      Unknown |
| -------------- | --------------------------- | ------------: | ------: | -----------: |
| clap           | Argument parser library     |         4,693 |   4,394 |   299 (6.4%) |
| Zigup          | Command-line installer      |         5,469 |   5,212 |   257 (4.7%) |
| ZLS            | Language server application |        86,346 |  81,613 | 4,733 (5.5%) |

The [source audit](audit.md) describes a check of 102 sampled names. The marker gate also rejects wrong owners, missing definitions, external names that become local, omitted references in a complete list, and an incomplete rename.

## Codegraph 3.19.0

The table gives the full view first and the hidden-file view second. A false-safe count includes only demonstrated failures, not previews whose effects could not be decided.

| Project |         Right |       Wrong |       Missing | False complete |        False safe / offered |
| ------- | ------------: | ----------: | ------------: | -------------: | --------------------------: |
| clap    |   1,908/1,870 |     238/237 |   1,275/1,220 |          38/38 |       95 of 462 / 94 of 457 |
| Zigup   |   2,038/2,006 |     255/251 |   1,122/1,110 |          49/45 |       81 of 587 / 77 of 578 |
| ZLS     | 35,853/30,807 | 2,683/2,038 | 23,428/22,081 |        302/276 | 471 of 2,951 / 445 of 2,924 |

The scorer accepted 2,281 alias destinations across all full and hidden views, including generated and small projects. ZLS still had 2,480 undecided safe previews in the full view because the compiler cannot check the complete project without its dependencies. All 40 sampled ZLS unsafe findings were confirmed independently; see [the audit](audit.md#rename-audit).

## Reproduce

The Linux/amd64 toolchain is downloaded only when the images are built. The Dockerfile pins the Node base and every compiler and server archive by digest. The checker uses Zig 0.14.1 / ZLS 0.14.0 for older sources and Zig 0.17.1 / ZLS 0.17.1 for the library and small programs. The development Zig compiler and ZLS binary match the application pin; the binary runs the same language-server queries as the other versions, not the project's build or tests.

```sh
docker build --platform linux/amd64 --network none -t codegraph-zig-judge:0.17.1-r2 scripts/accuracy/zig
docker build --platform linux/amd64 -t codegraph-zig-release:3.19.0-r2 - < scripts/accuracy/zig/Dockerfile.release
```

Fetch the commits in [`corpus.json`](../../../scripts/accuracy/zig/corpus.json) into `<pinned>/<id>.git` or `<pinned>/<id>`. The source comes from Git blobs at those commits, not working-tree text. Both the compiler and the published release read third-party inputs in containers with no mounts or network, a read-only root, and process, memory and time limits. The release's JavaScript is checked against the supplied installed distribution.

```sh
node scripts/accuracy/zig/generate.mjs <pinned> <scratch>/answers all --cache-dir <scratch>/cache
node scripts/accuracy/zig/prove-gate.mjs --mutants <scratch>/answers
node scripts/accuracy/zig/audit.mjs <pinned> --answers <scratch>/answers --cache-dir <scratch>/cache
node scripts/accuracy/zig/score.mjs <release-dist> <pinned> <scratch>/score.json all --released 3.19.0 --hidden --answers <scratch>/answers --cache-dir <scratch>/cache
```

Use `-` instead of `<pinned>` for the checked-in fixtures, or `ZIG_CORPUS=<file>` for another list in the format of `corpus.json`. Only the marked workspace answers are bundled for tests; the manifest contains source and answer digests and counts. The remaining answers are rebuilt and checked against those digests in the answer cache.
