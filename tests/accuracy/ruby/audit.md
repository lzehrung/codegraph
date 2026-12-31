# Source audit

The command in the [checker README](README.md) ranks names by SHA-256 of the file, line, column and spelling, and selects 25 per pinned project. A person read each sampled name with its declaration and the code around it.

| Project  | Project declaration | Outside | Proven by a run | Undecided | Disagreed |
| -------- | ------------------: | ------: | --------------: | --------: | --------: |
| Kamal    |                  11 |      11 |               3 |         0 |         0 |
| Lobsters |                   6 |      11 |               3 |         5 |         0 |
| Rack     |                   9 |      14 |               2 |         0 |         0 |
| RuboCop  |                  17 |       6 |               0 |         2 |         0 |
| Total    |                  43 |      42 |               8 |         7 |         0 |

The first reading found one blind spot: calls of methods that a library makes for the project, such as `author` after `let(:author)`, stayed undecided, although the tests had run them. The run now follows those methods to the symbol that names them. The three affected names of the sample, all in Lobsters, are now proven.

Reading the disagreements with Codegraph on the small projects found four more: a definition that a later one in the same file replaces, equal method names in separate scripts, private methods of `Kernel` counted as overridden, and the two arms of a condition that define one method.

A prototype of better rules then found 305 right answers that the checker called wrong. It took a name for one from outside the project when only code that had not run gives it a meaning: a variable written in a stored block, or a method that `let` defines. Such names are undecided now, two of this sample among them. `cases/undecided.rb` and `cases/structs.rb` hold each of these forms.

`prove-gate.mjs --mutants` plants six mistakes in the answers and judges twelve renames whose effect is known. It must reject a use that was left out, a captured variable, a lost `super`, a reader without its variable, and a class whose file promises the old name.
