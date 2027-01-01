# Swift answer checker

The checker compares Codegraph with the Swift compiler. For example, `card.deliver(to:)` can name a concrete method while `deliver(to:)` through a protocol names the protocol requirement. A separate score checks which calls and uses Codegraph lists and whether a proposed rename preserves the program.

## Evidence

- Swift 6.4.4 comes from the official `swift:latest` Linux/x86-64 image, pinned to the manifest digest in `scripts/accuracy/swift/Dockerfile`. This is Ubuntu 26.04, not the older Swift 5.10.1 Ubuntu 22.04 image. Newer Swift checks Swift 6 language mode, including package access and strict concurrency, while the older sources use Swift 5 language mode with the same 6.4.4 compiler. Both use the Linux SDK, not Apple's SDKs.
- `swiftc -frontend -typecheck -index-include-locals -index-store-path` supplies the symbol identifiers, including local names, read/write relations, and the exact names and callers of direct calls. SwiftSyntax supplies positions of written tokens, not their meaning. The judge does not infer from spelling when the index is silent. Byte columns from Swift are converted to the UTF-16 columns used by Codegraph.
- Source files are read as blobs from pinned commits. Explicit source lists and module names replace `Package.swift`; `swift build`, build scripts, and project plugins are never invoked. Swift Numerics headers and source used by Swift Algorithms are downloaded by checksum at image build, then typechecked within the offline sandbox. The sandbox has no network, host mounts, writable root, credentials, or compiler plugin search paths and uses a limited temporary filesystem, memory, CPU and process count. Only the generated programs are run.
- Linux evaluates `#if os(...)` and `canImport(...)` with the selected compiler flags and SDK. Unselected names stay undecided. UIKit, AppKit and Objective-C are not supplied; neither `@objc` dispatch nor `#selector` in the Apple branch is judged. A macro expansion (`@Observable`, `#Predicate`, and others) is not evaluated. A failing target is left undecided, not treated as a recovered binding.
- In an extension, `extension Card` names the original `Card`. Methods declared in an extension are independent of the type declaration itself. Swift identifies a protocol requirement at a generic/existential call and a witness at a concrete call. Neither substitutes for the other in a complete reference list. For a rename, the edited program must keep the same witness and override connections, including those backed by a default implementation.
- An argument label is separate from the parameter's local name when both are written. A shorthand `func f(value: Int)` puts the label and parameter at the same token. At a call, the checker connects a written label only if Swift chose one callable and that callable has exactly one matching written label. Calls through function values, repeated labels, automatic memberwise initializer labels, and labels with no written declaration are undecided.
- Property wrapper uses such as `$name` and `_name` are joined to `name` only when Swift gives that declaration at the written position. Explicit `self.name`, key paths, operators, overloads and result-builder expressions are scored where Swift indexed them. Generated accessors and implicit builder calls do not count as written call sites. A constructor call may open the type or the explicit initializer when both are reported.
- Every offered safe edit is applied to a scratch copy and typechecked. Successful typechecking alone is not sufficient: the checker compares bindings and compiler-reported witness/override links after translating source positions through the edits. The generated programs also compare process outcomes. A failing edit batch is split; isolated controls sample batches that succeeded. A score excludes the engine's internal test-limit-only offers, and an undecided rename is not counted as safe or unsafe by the compiler.

## Inputs and coverage

The public corpus includes SwiftLog, the `math` CLI with its ArgumentParser modules, Swift Numerics (three modules), Swift Algorithms, and Kingfisher. Kingfisher is Apple-oriented. The Linux subset is storage policy code and five portable utilities: six of 71 non-documentation files and 403 of 26,604 written names decided (1.5%). Other files stay in the census but their names are undecided; no Apple imports are stubbed.

The marked workspace and the existing Swift edge, sample, call-form and rename fixtures are included. Some existing fixtures intentionally do not compile; they remain in the census with the failing target undecided. One hundred runnable programs cross ten ways of getting a receiver with ten places to call its method. Every program checks the chosen method at a written position and prints the expected number.

## Codegraph 3.19.0 baseline

The public projects had no safe offers for the fresh rename questions. Of 965 offers on small fixtures, 35 failed after applying the edits. The 100 generated programs had 120 unsafe offers of 1,270: 110 renamed an extension head without moving the type, and 10 renamed a result-builder entry point that Swift calls implicitly.

Of the 100 marked method calls, 50 opened the right definition. Written, directly constructed, aliased, stored-property and optional receivers worked at all ten positions. Factory results, array elements, dictionary elements, tuple bindings and casts did not open the method at any of the ten positions.

Full view first, hidden view second. Call scores count only direct compiler-proven edges with written project declarations at both ends, not implicit calls, top-level code without a written caller, outside callees, or dynamic dispatch.

| Project            |       Right | Wrong |     Missing | False complete | Correct calls | Wrong calls | Missing calls |
| ------------------ | ----------: | ----: | ----------: | -------------: | ------------: | ----------: | ------------: |
| SwiftLog           | 1,178/1,106 |   5/5 |     478/450 |            0/0 |         37/26 |         2/2 |         35/33 |
| ArgumentParser     | 7,425/7,292 | 90/84 | 3,928/3,828 |            0/0 |       210/210 |         2/2 |       684/671 |
| Numerics           | 1,526/1,378 | 45/44 |     418/349 |            0/0 |         34/33 |         1/0 |       178/121 |
| Algorithms         | 5,931/5,111 | 54/50 | 1,988/1,719 |            0/0 |       147/115 |         1/0 |       252/228 |
| Kingfisher         |     228/171 |   1/1 |       68/67 |            0/0 |           7/7 |         1/1 |           4/4 |
| Small fixtures     |       1,526 |    16 |          84 |             29 |           119 |           0 |            42 |
| Generated programs |       2,650 |     0 |         160 |              0 |            84 |           0 |           276 |

## Replay

Fetch the exact commits in `scripts/accuracy/swift/corpus.json` to `<pinned>/<id>` or `<pinned>/<id>.git`. Put answer data, the report and the answer cache in scratch. Use `-` for `<pinned>` to select only repository fixtures or generated programs.

```sh
docker build --platform linux/amd64 -t codegraph-swift-judge:6.4.4 scripts/accuracy/swift
docker build --platform linux/amd64 -t codegraph-swift-release:3.19.0 - < scripts/accuracy/swift/Dockerfile.release
node scripts/accuracy/swift/generate.mjs <pinned> <answers> all --cache-dir <cache>
node scripts/accuracy/swift/prove-gate.mjs --mutants <answers>
node scripts/accuracy/swift/score.mjs <release-dist> <pinned> <report.json> all --released 3.19.0 --hidden --answers <answers> --cache-dir <cache>
node scripts/accuracy/swift/audit.mjs <pinned> --answers <answers> --cache-dir <cache>
```

Only the handwritten answers used by tests and a manifest of source and answer digests and counts are stored in Git. Other answers are regenerated in the sealed image and checked against their digest on a cache miss. Hidden sources remain part of the compiler input so a reference list marked complete must still account for their known uses.
