# Source audit

The command in the [checker README](README.md) ranks names by SHA-256 of the file, line, column and spelling, and selects 25 per pinned project. A person read each sampled name with its declaration and the code around it.

| Project  | Project declaration | Outside | Proven by a run | Undecided | Disagreed |
| -------- | ------------------: | ------: | --------------: | --------: | --------: |
| Kamal    |                  11 |      11 |               3 |         0 |         0 |
| Lobsters |                   6 |      12 |               3 |         4 |         0 |
| Rack     |                   9 |      14 |               2 |         0 |         0 |
| RuboCop  |                  17 |       7 |               0 |         1 |         0 |
| Total    |                  43 |      44 |               8 |         5 |         0 |

The first reading found one blind spot: calls of methods that a library makes for the project, such as `author` after `let(:author)`, stayed undecided, although the tests had run them. The run now follows those methods to the symbol that names them. The three affected names of the sample, all in Lobsters, are now proven.

Reading the disagreements with Codegraph on the small projects found four more: a definition that a later one in the same file replaces, equal method names in separate scripts, private methods of `Kernel` counted as overridden, and the two arms of a condition that define one method. Each has a case in the marked workspace or in the call-form scenarios.

`prove-gate.mjs --mutants` plants six mistakes in the answers and judges twelve renames whose effect is known. It must reject a use that was left out, a captured variable, a lost `super`, a reader without its variable, and a class whose file promises the old name.
