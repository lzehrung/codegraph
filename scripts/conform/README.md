# Format of a conformance recording

[CONTRIBUTING.md](../../CONTRIBUTING.md#engine-conformance-cases) explains what a recording is for and how to make, replay and read one. This page describes every field, for someone who replays the cases in another language.

A recording is a directory. Every `.json.gz` file is one JSON document.

| File                                            | Content                                                                                                                                                                                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`                                 | Format version, engine commit, platform, parser limits, and one row for each test file: its counts, in total and for each language family, and the SHA-256 of the text of its two files. `skipped` says why each other test file is not recorded. |
| `sources.json.gz`                               | The bytes of every fixture file, as base64, by their SHA-256.                                                                                                                                                                                     |
| `<SHA-256 of the test file path>.json.gz`       | The questions that the tests of this file asked.                                                                                                                                                                                                  |
| `<SHA-256 of the test file path>.sites.json.gz` | The questions about every name in the same projects.                                                                                                                                                                                              |

## Recorded questions

A test file has `tests` (`id`, `title`, and `fails` for an `it.fails` test), `excluded` (tests that cannot be replayed, with the reason) and `cases`.

A case starts with an empty directory. Apply its `steps` in order. Paths are relative to that directory and use `/`. A file that no step names does not exist.

| Step                                                  | Meaning                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mkdir`, `write`, `restore`, `link`, `move`, `delete` | Change the files. `blob` is a key of `sources.json.gz`. `restore` writes bytes that this file had before. Two versions of a file with the same `stamp` have the same modification time.                                                                                                                 |
| `git`                                                 | The files in the index (`staged`) and in the last commit (`head`), the exclude file, and the settings that decide which files Git lists.                                                                                                                                                                |
| `build`                                               | Call the builder named by `kind` with `input`, and keep the index as `generation`. `effective` lists the selected files in order, the settings that applied, and the resolver configuration files that were read or missed. An `observed` answer replaces them when the build failed or found no index. |
| `update`                                              | The same for a build that starts from the cache of `parent`.                                                                                                                                                                                                                                            |
| `close`, `reopen`                                     | Drop the memory cache or close the disk cache, and open it again. Older generations can still be asked.                                                                                                                                                                                                 |
| `ask`                                                 | A question about one `generation`.                                                                                                                                                                                                                                                                      |

- `input.caseInsensitive` overrides how file names are compared. `input.prime` builds the disk cache first, because the fixture came with one.
- An `ask` of kind `modules` is every module with its imports, exports and declarations. `fileGraph` is the file graph with unresolved imports. Every other `kind` is an API function, and `input` its arguments.
- `observed` is the answer: `return` with a `value`, or `throw` with an `error`. When a person has corrected it, `judged` holds the full `answer` and the `reason`, and replaces `observed`. Never accept both.
- `asserted` lists what the test itself checked. It can be a part of the answer.
- `gaps` maps `path:line` to the name of a known wrong answer, and `correct.question` is the question that has the right one.
- `contract` is the number of questions and a digest of all inputs, so that a corrected answer cannot also change its question.

### Values

- Lines and columns start at 1, and `index` at 0. Columns and indices count UTF-16 units. An end is exclusive.
- `{ "$path": "a/b.go" }` is a file of the fixture. `separator`, `prefix` and `suffix` keep how the engine spelled it, for example in the ID of a symbol. `$diagnostic` is a message, cut where the path of the fixture was.
- `$set`, `$map` and `$undefined` stand for those JavaScript values.

### Compare answers

- Compare every field, and every list in order: sites, edits, reasons and affected files. Never sort two answers to make them match.
- Only the wording of messages and the `confidence` can differ. Report such a difference as a note.
- Two questions are the same only if the order and spelling of files, the options, the graph of the snapshot and the origin of a definition (from the index or written by the caller) are the same. Each of these changed an answer in our tests.

## Questions about every name

`families` lists the language families of each recorded case. `states` maps the ID of each project to its questions and answers. Builds share a project when they have the same files, Git state, selection, language extensions, discovery and graph settings. Caches and threads must not change an answer.

| Field          | Meaning                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `asked`        | Each `case generation` that must give these answers. For `g2-fresh`, build the files of `g2` again without a cache. When `g2` was only a file graph, index its whole project. The others are updates and reopened caches. After an update (`g1 after g2`), ask the replaced index again, for definitions only: it gives its own answer, or it refuses with `StaleQuerySourceError` because the file changed. |
| `positions`    | A digest of everything that is asked. `counts` in each file repeats the number of rows. A replay asks at these places, and never takes them from the engine that it checks.                                                                                                                                                                                                                                  |
| `identifiers`  | Every name: the definition there. `inside` is the answer at the last letter, when it differs from the first.                                                                                                                                                                                                                                                                                                 |
| `mentions`     | A comment, string or keyword that spells the name of a declaration. `definition` is missing when nothing is found. `gap` marks an answer about the code around that word, which is known to be wrong.                                                                                                                                                                                                        |
| `declarations` | The `references`, the same asked at the last `use` (`fromUse`, when they differ), and a `rename` to an unused `newName`. When the recorded engine does not allow that name (`refused`), compare only the edits and doubts. `taken` lists the doubts and conflicts of a rename to `takenName`, a name in the same file.                                                                                       |
| `graph`        | The detailed symbol graph: nodes, edges, then calls outside any symbol. Each line starts with the place and name it is about.                                                                                                                                                                                                                                                                                |
| `gaps`         | Lines where the recorded answer is known to be wrong, from `@known-gap` comments and `it.fails` tests.                                                                                                                                                                                                                                                                                                       |
| `stale`        | By entry of `asked`, what the recorded engine itself answered instead. An engine can repeat that, and an engine that gives the right answer is reported for judgment.                                                                                                                                                                                                                                        |

`throws <class>` is an error of the recorded engine, and never the right answer. Other answers are text, one line for each fact: `<file>:<start>-<end>@<start index>:<end index>`, then the details. Their order matters.
