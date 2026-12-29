# Independent JVM answers

Java answers come from JDK 21 javac attribution and `DocTrees`. Kotlin answers come from the standalone K2 Analysis API, including its KDoc resolver. Neither frontend reads Codegraph answers. Positions are physical, 1-based UTF-16 source positions.

## Inputs

The small set contains the repository's Java and Kotlin samples, edge projects and mixed-language cases. The separate [application set](cases/applications/) has twelve Java and Kotlin source files with same-name decoys: injection, builders, repository dispatch, stream and collection chains, coroutines, sealed results, extensions and calls in both JVM directions.

The pinned views are source only, all Apache-2.0. Their exact commits and source digests are in the [answer manifest](answers/manifest.json). The selectors in [`projects.mjs`](../../../scripts/accuracy/jvm/projects.mjs) pick Commons CSV production files, Spring Petclinic production files, the Ktor Kweet application, Okio's JVM source set with its shared parents, and Moshi's production and test sources under `moshi/src`. No project build script, annotation processor, or source generator runs.

## Baseline

The [original JVM ledger](baseline.json.gz) records each project separately at TypeScript engine `e2d79842b73e303b9c63a8b567fe3874a9f98bcc`. Right and missing count project bindings only; wrong also counts project targets for compiler-attributed outside names. Unknown names do not enter these three counts.

| Project and language           | Files | Source bytes |  Right | Wrong | Missing | Unknown | False complete | Safe checked | False safe |
| ------------------------------ | ----: | -----------: | -----: | ----: | ------: | ------: | -------------: | -----------: | ---------: |
| Small Java samples and edges   |    87 |       20,112 |    667 |     7 |      15 |      22 |              2 |          294 |         59 |
| Small Kotlin samples and edges |    81 |       26,014 |    886 |     8 |      53 |      14 |             17 |          353 |          7 |
| Interop Java                   |     1 |          612 |     20 |     0 |      10 |       0 |              3 |           10 |          3 |
| Interop Kotlin                 |     3 |          561 |     19 |     0 |      10 |       0 |              4 |            6 |          3 |
| Applications Java              |     6 |        1,704 |     85 |     3 |       5 |       0 |              1 |           26 |          2 |
| Applications Kotlin            |     6 |        1,492 |     68 |     1 |       4 |       0 |              2 |           30 |          2 |
| Commons CSV Java               |    13 |      306,487 |  4,338 |    38 |   1,133 |     171 |            281 |           66 |         33 |
| Spring Petclinic Java          |    30 |       60,296 |    823 |     6 |      32 |     836 |             17 |          209 |         46 |
| Ktor Kweet Kotlin              |    15 |       35,128 |    727 |    58 |      90 |     671 |             28 |          111 |         50 |
| Okio Kotlin                    |    96 |      578,919 | 11,901 |   836 |   3,858 |      71 |             40 |           25 |         13 |

Commons CSV and Okio sampled rename questions before asking the engine. The other rows checked all offered safe previews. Scoring took 133 seconds for Commons CSV, 271 for Spring Petclinic, 273 for Kweet, 299 for Okio, 287 for applications, and 803 for the small and interop sets plus 32 to replay the corrected Java sample.

Wrong answers were 435 documentation anchors (often the enclosing declaration instead of the link target), 254 other name or member bindings, 181 synthetic receivers or parameters mapped to source anchors, 50 other outside names assigned project targets, 35 declaration tokens sent to a different declaration, and two imports. False-safe previews introduced compiler errors (161), changed an existing binding (52), or used the new spelling without binding it to the renamed declaration (five).

## Independent checks

Two final compiler runs produced the same 371,971 bytes across 45 files in 64 and 80 seconds. A stratified source audit checked 50 non-declaration answers from each frontend. We disagreed with one javac result (a try-with-resources local left unknown) and two K2 results (a Java EOFException link in common-source KDoc and an expect extension in the combined platform-edge fixture, both left unknown).

The [runtime ledger](runtime-baseline.json.gz) uses TypeScript engine `de229756a6a236fd0b7365e62fed2562bd790b42`. All 72 original programs ran. Java replayed 368 safe offers: 60 broke the public entry class's filename and 31 broke a local or record accessor involved in a method-reference expression. Kotlin replayed 388 safe offers: four operator renames broke `plus` calls. The sealed rename controls also reject silent rebinding even when the changed source still compiles.

## Mixed Moshi corpus

Moshi is pinned at [`fda59acd68a0fc884c16f659fcaa899d67d3e7ec`](https://github.com/square/moshi/tree/fda59acd68a0fc884c16f659fcaa899d67d3e7ec) (Apache-2.0, 27 Java and 37 Kotlin files, 682,526 source bytes). The sandbox sees the locked hashes of its dependency JARs, not Gradle. The JDK 21 view selects the record adapter compiled for Java 16; only the replaced source is queried in its fallback view. Both sources appear in the answers, but neither compiler sees two definitions at once. The Kotlin module name is `moshi`, which javac needs for the internal `getFactories$moshi` accessor.

Of 5,400 Java-to-Kotlin identifier sites, 268 use property getters, 91 setters, two default `FileKt` facade methods, 68 methods reached through `@file:JvmName` facades, and 76 `@JvmStatic` methods. One uses the object field `INSTANCE`; none spells the `Companion` bridge. There are no Kotlin-to-Java source bindings in this slice, including getter-as-property and SAM conversion to a Java interface. The other sites bind ordinary classes, methods, fields or enum constants. Facade qualifiers with no source name are not counted as crossings.

Fifty stratified Java-to-Kotlin answers were read against source, including overloads and the uncommon projections; none disagreed. Both compilers reported zero errors. Three Kotlin KDoc names were unresolved (`JsonValueReader`, `stack`, `setLenient`) and are excluded, not treated as engine errors. The isolated and full generations produced identical Moshi answer bytes; every earlier answer archive was unchanged.

The [`jvm-mixed` runtime ledger](moshi-mixed-runtime.json.gz) fills the gaps with 16 programs, including Kotlin property syntax over Java getters and setters, a Java SAM lambda, and explicit `Companion` use from Java. All originals printed `7`. The released engine called 74 edits safe; six edited programs no longer ran successfully. They cover Java bean getters and setters and a Kotlin property used through its Java getter.

The [Moshi claim ledger](moshi-baseline.json.gz) was measured on released TypeScript engine `ded20f71b140f1e1531620c3d4854c6ea2d02603` in 552 seconds:

| Language | Right | Wrong | Missing | Unknown | False complete | Safe checked | False safe |
| -------- | ----: | ----: | ------: | ------: | -------------: | -----------: | ---------: |
| Java     | 8,864 |    75 |   5,391 |       0 |             47 |            6 |          0 |
| Kotlin   | 6,512 |   446 |   1,519 |       3 |             28 |            2 |          0 |

Of actual Java-to-Kotlin sites, 116 are right and 5,284 missing. Across all names, there are 266 incorrect name bindings, 171 incorrect KDoc answers, 25 declaration tokens sent to another declaration, and 59 other outside names assigned project targets. Only rename questions were sampled (stride 251); all eight safe offers were replayed.

## What counts

- A project name points at a source declaration. An explicit Java constructor call also has its type binding. Static imports can bind more than one overload. Javadoc parameter tags and link selectors and Kotlin KDoc names are use sites, not declarations.
- For Kotlin multiplatform sources, K2 chooses the definition visible in the caller's source set. A unique compiler match between `expect` and `actual` shares a reference list: a complete answer from either side needs the uses of both. A rename must change both declarations and keep them linked. Ambiguous matches do not form a group.
- For an implicit `return@visit` or `this@visit`, K2 identifies the lambda. The judge follows the lambda argument to its resolved call, because the label changes with the function name. A written `other@` on the lambda is independent.
- K2 sees Java source directly, including synthetic property reads. Javac sees Kotlin class files emitted in the sandbox. Exact erased member signatures from Kotlin compiler light classes connect bytecode getters, static bridges, renamed members and facade methods back to their source declarations. A generated facade owner itself has no source declaration.
- `Outside` means the compiler found no project declaration for an attributed name. `Unknown` means a name did not bind, including when a package or generated API is absent. Unknown names count neither way; attributed neighbors remain in the score. The manifest records unresolved names and compiler diagnostics separately.
- Reference lists are checked for extra uses and, when claimed complete, omitted uses. The same query positions and stable rename challenges are used for both engines. Every safe preview is applied in isolation with its actual edit ranges. The judge compares new compiler diagnostics and rebinding at both spellings, not just whether attribution completed.
- Source-only scoring does not prove downstream API compatibility, dynamic dispatch under reflection, or another build configuration. It does not attribute every token inside a Javadoc signature, implicit operator calls with no name token, or compiler-generated declarations with no source identifier. A mixed input that cannot emit Kotlin classes may leave Java-to-Kotlin names unknown.

## Commands

Pull the Linux/amd64 image by the `JVM_IMAGE` digest in [`compile-corpus.mjs`](../../../scripts/maintainer/compile-corpus.mjs). Obtain the pinned Git objects in `<corpora>/<id>` or `<corpora>/<id>.git`; a bare `git fetch --depth 1 <url> <commit>` suffices. Obtain compiler artifacts separately; their hashes are verified before the tar stream goes to the sandbox. The sandbox has no network, host mounts or package restore.

```sh
node scripts/accuracy/jvm/judge.mjs fetch <toolchain>
node scripts/accuracy/jvm/generate.mjs <toolchain> <corpora>
node scripts/accuracy/jvm/prove-renames.mjs <toolchain>
CODEGRAPH_ENGINE=typescript node scripts/accuracy/jvm/score.mjs <dist> <toolchain> <corpora> <moshi.json.gz> moshi --sample-renames=251
node scripts/accuracy/shared/gate.mjs tests/accuracy/jvm/moshi-baseline.json.gz <moshi.json.gz>
node scripts/accuracy/combos/combos.mjs <dist> <java.json.gz> --language java --engine typescript --jvm-toolchain <toolchain>
node scripts/accuracy/combos/combos.mjs <dist> <kotlin.json.gz> --language kotlin --engine typescript --jvm-toolchain <toolchain>
node scripts/accuracy/combos/combos.mjs <dist> <mixed.json.gz> --language jvm-mixed --engine typescript --jvm-toolchain <toolchain>
node node_modules/vitest/vitest.mjs run tests/accuracy --maxWorkers=2
```

Generation and scoring accept a single project ID or `small`. `--sample-renames` selects a fixed subset of rename questions in large pinned projects before querying the engine; `--sample-renames=<stride>` selects about one in that many. Every safe offer is still checked. Use the same projects and rename-question selections on both sides of the claim gate. Compare Moshi to its own ledger, not the original JVM ledger.

`--hidden` scores definitions and reference lists with whole packages removed, including the packages they depend on. It keeps at least 30 percent of the files. A missing dependency can provide a package, but removing just one file of a project package would turn a same-package call into a different program with a star-imported target. Java and Kotlin share a package even when their files are in different folders. The ordinary run still includes both package-over-wildcard controls. Hidden views do not offer rename checks because they are not complete programs.

The runtime generator uses the live JDK and Kotlin node-kind inventories and rejects kinds without a program form or an explicit reason. It compiles and runs each original and every safe preview against the same expected output. Only repository-generated programs run. Heavy jobs use the shared maintainer lock.
