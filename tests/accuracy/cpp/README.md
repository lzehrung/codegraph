# C and C++ answer checker

This checker asks Clang what a written C or C++ name means, then compares the result with Codegraph. It measures definitions, reference lists marked complete, and rename previews marked safe. It does not change how Codegraph answers.

## Reproduce

Build the judge once, from the repository root. Its Linux/amd64 image is `silkeh/clang:19-bookworm` pinned to `sha256:f1d693e7af5ee954370e1f3605830d8cabc05f9731226fc99aa5e26127797c11`. That image gives both languages the same Clang 19.1.7 frontend and fixed system headers. The Dockerfile also checks the digests of the matching LibTooling headers and the Leptonica headers used by Tesseract.

```sh
docker build --platform linux/amd64 --network none -t codegraph-cpp-judge:19.1.7 - < scripts/accuracy/cpp/Dockerfile
docker build --platform linux/amd64 -t codegraph-cpp-release:3.17.0 - < scripts/accuracy/cpp/Dockerfile.release
```

The second image installs the frozen Codegraph release once, without lifecycle scripts. It uses the Linux build of the same published native parser. The scoring command checks the installed JavaScript against the requested release before indexing any third-party files. Both runs have no network, no host mounts, a read-only root, and bounded process, memory, and temporary storage limits.

Fetch each URL and commit from [`corpus.json`](../../../scripts/accuracy/cpp/corpus.json) into `<pinned>/<id>.git` (bare) or `<pinned>/<id>` before running the judge. No project-provided build, package installer, or program is run. Only the repository's own generated programs are linked and executed.

```sh
node scripts/accuracy/cpp/generate.mjs <pinned> <scratch>/answers all --cache-dir <scratch>/cache
node scripts/accuracy/cpp/prove-gate.mjs --mutants <scratch>/answers
node scripts/accuracy/cpp/score.mjs <release-dist> <pinned> <scratch>/score.json all --released 3.17.0 --hidden --answers <scratch>/answers --cache-dir <scratch>/cache
node scripts/accuracy/cpp/audit.mjs <pinned> --answers <scratch>/answers --cache-dir <scratch>/cache
```

To score a build of a checkout, name its `dist` and leave out `--released 3.17.0`. The container has only the release, so Codegraph then reads the projects outside of it. The judge and its renames stay inside.

Use `-` for the pinned directory to work on the checked-in small projects or generated programs alone. The manifest keeps source and answer digests and counts, not the real-corpus answers. The only bundled answers are for the independently marked workspace, which the unit tests use without Docker. Canonical paths, source order and byte offsets come from the sealed Linux view; stored columns are UTF-16 to match Codegraph.

## Build views

These are generated Linux translation units, not an attempt to run every upstream build target. The flags in `corpus.json` are added to `-I.` and GNU C17 or GNU C++20. Clang's Linux predefines apply; neither Windows nor optional feature switches are inferred from source. Includes that are not in the selected project or the pinned system headers are missing rather than guessed.

| Project   | What it exercises                                                                     | Files |      Names with a verdict |
| --------- | ------------------------------------------------------------------------------------- | ----: | ------------------------: |
| cJSON     | C library, utilities, and test sources                                                |    99 |   20,211 / 29,440 (68.7%) |
| MD4C      | C Markdown library and `md2html` command                                              |    10 |   12,338 / 13,514 (91.3%) |
| fmt       | Header-heavy C++ library, including test sources                                      |    70 |  79,177 / 104,802 (75.5%) |
| ugrep     | C++ command and its in-tree matcher, without Windows or optional compression backends |    64 |   63,992 / 93,877 (68.2%) |
| Tesseract | C++ OCR application and library classes, without training tools or graphics           |   432 | 204,122 / 229,991 (88.8%) |

A verdict here includes a proven binding outside the project, but not an undecided name. Tests and files belonging to a different configuration remain in the census even when this view cannot judge them. For Tesseract the script supplies the release version header, not a stub for any missing type.

## What counts

- LibTooling supplies the compiler's occurrence index, typed AST, and preprocessing callbacks. Using only a declaration cursor or the text of an AST dump would lose macro arguments, include occurrences, and some of the relations between declarations. The raw Clang lexer supplies the census, including unresolved and inactive names, without treating comments or strings as identifiers.
- A declaration and its separate definition are the same target. A complete list and a rename account for both. Override, overload, constructor, specialization, and `using` relations are recorded separately; a related declaration is not a substitute for the target.
- Each translation unit gets its own view of a header. A name with different proven targets accepts their union and records which unit picked each. An external symbol is not an unresolved name. A dependent spelling, an inactive branch, and text not bound by Clang are all undecided.
- A name that only the expansion of a macro declares is undecided too, because no written name is its place: 2,400 names in fmt, nearly all of them the namespace `fmt`, and 1,151 in Tesseract. What a system header or a macro declares first and the project declares once more, such as `struct Box;`, belongs to the project.
- `Row(1, 2)` and `new Row(1, 2)` name both the class and its constructor. A constructor that only turns a value into another one on its way is written nowhere, so it is no answer for that place.
- Clang reports the constructor of `Row row(1);` at `row`. That name is the one of the variable, so only the variable counts there. `using kit::size;` names what stands in `kit` and has no list of its own.
- A member belongs to its class. Two programs of a project can each have a class of one name, and those are two classes with members of their own.
- A call in a template can mean any of the functions that Clang still considers, without those that do not take as many arguments.
- A failed translation unit gives no recovered AST bindings, even away from the diagnostic. The compiler can still establish preprocessing facts, and a header may be judged in another clean unit. The checker intentionally does not follow expansion-only tokens, unselected configurations, implicit template instantiations, or an upstream module build.
- Applying a safe preview must preserve bindings of edited and unedited names, not just pass a syntax check. Generated programs are also linked and run before and after. Large projects group disjoint edits, split failed groups and compare five independently checked controls; an already failing build cannot prove a rename safe.
- For hidden views, excluded files are on disk but not in the index. A complete answer that omits a compiler-proven caller in that hidden set is counted separately from a partial list.

The small projects come from the edge corpus, samples, call-form matrix, and the marked workspace. The generated matrix crosses 33 ways to acquire a receiver with 10 expression positions, and separately checks C struct and function-pointer forms. The audit records what a person checked after the compiler answered.
