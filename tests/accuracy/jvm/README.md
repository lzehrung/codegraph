# Independent Java and Kotlin answers

The Java and Kotlin compilers tell us where names lead. The checker asks Codegraph the same questions and applies the edits from each rename preview called safe. For example, Java `price.getCost()` leads to Kotlin `val cost`. Renaming the property without updating the Java call is not safe.

## Run the checker

Use the pinned revisions listed in [corpus.json](../../../scripts/accuracy/jvm/corpus.json). Fetch each revision into `<corpora>/<id>.git` with `git init --bare` and `git fetch --depth 1 <url> <commit>`. Pull the Linux/amd64 `JVM_IMAGE` by digest from [compile-corpus.mjs](../../../scripts/maintainer/compile-corpus.mjs). The toolchain download checks pinned SHA-256 hashes; the sandbox never downloads anything, mounts the host, runs project build scripts or annotation processors, or executes corpus code.

```sh
node scripts/accuracy/jvm/judge.mjs fetch <toolchain>
node scripts/accuracy/jvm/generate.mjs <toolchain> <corpora> <manifest-directory>
node scripts/accuracy/jvm/prove-renames.mjs <toolchain>
CODEGRAPH_ENGINE=typescript node scripts/accuracy/jvm/score.mjs <dist> <toolchain> <corpora> <baseline.json.gz>
node scripts/accuracy/shared/gate.mjs <baseline.json.gz> <candidate.json.gz>
node scripts/accuracy/combos/combos.mjs <dist> <runtime.json.gz> --language jvm-mixed --engine typescript --jvm-toolchain <toolchain>
```

Only the five answer files read by CI are checked in. Everything else is stored by digest under `~/.cache/codegraph/accuracy-answers`; `--cache-dir <directory>` changes that location for generation and scoring. If a cached answer is absent, scoring generates it and verifies it against the [manifest](answers/manifest.json). Generation writes a candidate manifest to scratch. Keep reports and real-project answer files out of Git.

Generation and scoring accept a project ID or `small` after the output path. Set `CODEGRAPH_ENGINE=typescript` to ask the TypeScript implementation for the released baseline. `--rename-stride N` asks about roughly one declaration in N, independently of what Codegraph returns; every offered safe edit is still checked. Use the same project selection and stride for both runs going into the claim gate.

For the executable combinations, use `--language java`, `kotlin`, or `jvm-mixed`; only repository-generated programs are executed.

## Released 3.16.0 TypeScript baseline

Right and missing count project bindings; wrong includes project targets for names known to be outside the project. Unknown names do not count either way. False complete counts reference lists that were called complete but contained an extra use or omitted a required use.

| Input and language         |  Right | Wrong | Missing | Unknown | False complete | Safe checked | False safe |
| -------------------------- | -----: | ----: | ------: | ------: | -------------: | -----------: | ---------: |
| Small Java                 |    667 |     7 |      15 |      22 |              2 |            6 |          1 |
| Small Kotlin               |    886 |     8 |      53 |      14 |             17 |            8 |          0 |
| Interop Java               |     23 |     0 |      12 |       0 |              3 |            0 |          0 |
| Interop Kotlin             |     33 |     1 |      10 |       1 |              5 |            0 |          0 |
| Mixed applications, Java   |     85 |     3 |       5 |       0 |              1 |           26 |          2 |
| Mixed applications, Kotlin |     68 |     1 |       4 |       0 |              2 |           30 |          2 |
| Commons CSV, Java          |  4,338 |    38 |   1,133 |     171 |            281 |            6 |          2 |
| Spring Petclinic, Java     |    823 |     6 |      32 |     836 |             17 |            6 |          1 |
| RealWorld app, Java        |  3,284 |    29 |      47 |   3,414 |              4 |            6 |          3 |
| jsoup, Java                | 32,134 |   382 |   3,692 |     530 |            842 |            4 |          0 |
| Ktor Kweet, Kotlin         |    727 |    51 |      90 |     688 |             25 |            3 |          0 |
| Okio, Kotlin               | 11,902 |   914 |   3,908 |      71 |             52 |            1 |          1 |
| Moshi, Java                |  8,866 |    73 |   5,430 |       0 |             47 |            6 |          0 |
| Moshi, Kotlin              |  6,512 |   446 |   1,519 |       3 |             28 |            2 |          0 |

Rename strides were 37 for `small` (including interop) and Petclinic, 31 for Kweet, 97 for RealWorld, 251 for Commons CSV, Moshi, and Okio, and 503 for jsoup. The mixed application cases asked about every declaration. The stride does not change definition or reference questions.

Moshi's 27 Java and 37 Kotlin files include 5,441 Java-to-Kotlin sites; 118 were right and 5,323 were missing. There were no Kotlin-to-Java sites in that corpus, so the handwritten and executable controls cover that direction.

Two empty-cache generations produced byte-identical results for all 47 projects. The six sealed compiler controls caught silent capture and a missing edit in each language, while accepting fresh renames. The CI mutations also reject a wrong definition, an omitted use, an extra use, and a broken safe rename.

## What the compilers decide

- The checker uses JDK 21 javac attribution and `DocTrees`, and Kotlin 2.5.0's standalone K2 Analysis API, including KDoc. Answers use physical UTF-16 columns. Constructor uses can name both class and constructor, and static imports can name multiple overloads.
- Kotlin sees Java sources, including Java getters used as properties. Javac sees Kotlin class files emitted in the sandbox. Compiler light classes link callable JVM signatures back to Kotlin declarations, including arrays for varargs, `@JvmStatic`, `@JvmName`, and file facades. A generated facade owner has no written declaration.
- When the compiler links Kotlin `expect` and `actual`, go-to-definition keeps its chosen target; complete reference lists and safe renames must cover both sides. An implicit `return@visit` names the resolved function whose lambda is being passed, whereas an explicit label can be independent.
- Unresolved names are unknown, not wrong answers. Names proved to be outside the project are different: a project target at such a site is wrong. Missing dependencies do not invalidate resolved neighbors. The manifest records the unresolved names and compiler errors as counts.
- Normal views use checked-in sources only. For Moshi on JDK 21 the Java 16 record adapter replaces its fallback; only the fallback file is queried in a second view. `--hidden` removes whole packages and their dependencies, keeping at least 30 percent of the files and retaining the known bindings of the original view. It scores definitions and references, not renames.
- The checker compares the original and edited snapshots for compiler errors and changed bindings, including implicit operators whose names are not written. This catches silent capture. It does not model reflection, unselected build configurations, missing generated code, or every token inside a Javadoc signature.
