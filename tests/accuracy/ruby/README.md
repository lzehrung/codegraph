# Ruby answer checker

This checker says what a written name in a Ruby project means, then compares that with Codegraph. It measures go-to-definition, reference lists marked complete, and rename previews marked safe. It does not change how Codegraph answers.

## Who says what is right

Ruby has no compiler that binds names, so each kind of name goes to the strongest referee for it.

- **Prism**, Ruby's own parser, decides local variables, parameters and blocks. It also gives the census of names.
- **Ruby itself** loads the project and answers for constants, classes and methods. The checker records which module each `class` opened and which written name each method came from. `attr_reader :size`, `delegate :size`, `scope :recent` and `let(:user)` count as definitions, because Ruby shows which call made the method.
- **A run** of the project's own tests shows which method a call reached. That proves a target, never that there is no other. Such a name stays undecided, but it has known targets: an answer that names one is right, and a complete list without that call is wrong.
- Everything else is `unknown`. So is a name on which two referees disagree.

Code that has not run can still give a name a meaning, so "outside" needs more than silence. A variable is undecided if a block whose `self` nobody knows can write it. A name is undecided if a block that somebody keeps, as in `let(:size) { 1 }`, can define it.

The receiver of a call counts as known only if it is `self`, a constant, a literal, `Name.new`, or a local variable that is written once with one of these. `self` in a block counts as known only if every method that could take the block runs it with the same `self`. A call is outside the project if no declaration in the project has its name.

### Static analyzers

Three analyzers were asked about 3,141 names of Kamal that Ruby had decided or a run had proven. None of them gives a verdict here: each one is silent on many names, and two of them send library names to the project.

| Analyzer         |         Constants of the project |         Calls that Ruby decides | Calls that only a run decides | Library names sent to the project |
| ---------------- | -------------------------------: | ------------------------------: | ----------------------------: | --------------------------------: |
| Sorbet 0.6.13820 |               668 of 669 correct | 502 correct, 18 near, 47 silent |       258 correct, 311 silent |                      248 of 1,336 |
| rubydex 0.4.4    | 538 correct, 21 near, 110 silent |                 answers no call |               answers no call |                       10 of 1,336 |
| TypeProf 0.30.1  |                          crashed |                         crashed |                       crashed |                           crashed |

"Near" means another line than the written name, such as the first line of a long `delegate`. Steep was not tried: it needs type signatures, and none of the projects has them.

## Reproduce

Build the two images once. The first unpacks 143 libraries, each by version and digest. None of them runs or builds anything, and a library with a build script is refused. The second adds the published Codegraph release.

```sh
docker build --platform linux/amd64 -t codegraph-ruby-judge:3.4.13 scripts/accuracy/ruby
docker build --platform linux/amd64 -t codegraph-ruby-release:3.18.0 - < scripts/accuracy/ruby/Dockerfile.release
```

Fetch each URL and commit of [`corpus.json`](../../../scripts/accuracy/ruby/corpus.json) into `<pinned>/<id>.git`. Projects are read, loaded and tested only in the container: no network, no mounts, a read-only root, and limits on memory, processes and time.

```sh
node scripts/accuracy/ruby/generate.mjs <pinned> <scratch>/answers all --cache-dir <scratch>/cache
node scripts/accuracy/ruby/prove-gate.mjs --mutants <scratch>/answers
node scripts/accuracy/ruby/score.mjs <release-dist> <pinned> <scratch>/score.json all --released 3.18.0 --hidden --answers <scratch>/answers --cache-dir <scratch>/cache
node scripts/accuracy/ruby/audit.mjs <pinned> --answers <scratch>/answers --cache-dir <scratch>/cache
```

To score a build of a checkout, name its `dist` and leave out `--released 3.18.0`. The container has only the release, so Codegraph then reads the projects outside of it. The judge and its renames stay inside.

Use `-` for the pinned directory to work on the small projects and generated programs alone. `RUBY_CORPUS=<file>` names another list of projects in the format of `corpus.json`. Git holds the answers of the marked workspace only; for the others the manifest has digests and counts.

## What the referees decide

Shares of all written names of a kind. The second number is what only a run has proven; the rest is undecided. Ruby had decided 10,006 calls that the tests also ran, and no run disagreed.

| Kind                  |         Kamal |          Rack |      RuboCop |      Lobsters |
| --------------------- | ------------: | ------------: | -----------: | ------------: |
| Files / names         |  170 / 31,378 |   98 / 35,957 | 394 / 51,291 |  348 / 53,853 |
| Locals and parameters |          100% |          100% |         100% |          100% |
| Constants             |          100% |         99.8% |        99.5% |         98.7% |
| Calls                 | 75.7% + 19.9% | 75.0% + 17.9% | 70.5% + 3.1% | 73.6% + 10.6% |
| Instance variables    | 31.3% + 68.4% | 57.0% + 42.4% | 98.2% + 0.1% | 77.6% + 16.7% |
| Keywords of a call    | 68.6% + 24.9% |  97.6% + 0.5% | 96.4% + 0.8% |  86.4% + 0.3% |
| Symbols               |  52.6% + 1.7% |  41.4% + 1.0% | 78.0% + 0.4% |  39.1% + 0.4% |

Nobody can decide in general which method a call on an untyped value runs, what `self` is in a block that somebody stores and runs later, or whether a symbol such as `:title` names a method. RuboCop is judged without its `style`, `lint` and `layout` folders; they are loaded, but Codegraph does not get them.

## Codegraph 3.18.0

| Input                 |  Right | Wrong | Missing | Complete lists | False complete | Safe renames | False safe |
| --------------------- | -----: | ----: | ------: | -------------: | -------------: | -----------: | ---------: |
| Kamal (command line)  | 11,552 |     9 |   6,552 |          2,423 |             55 |          988 |         36 |
| Rack (library)        | 19,286 |    12 |   4,614 |          3,025 |             33 |        1,377 |         35 |
| RuboCop (tool)        | 29,157 |     7 |   5,734 |          8,949 |             55 |        4,498 |        139 |
| Lobsters (Rails)      | 13,248 |     0 |   6,209 |          2,702 |             54 |            0 |          0 |
| 83 small projects     |  1,260 |     5 |     124 |            675 |             10 |          563 |         22 |
| 38 generated programs |  2,238 |     0 |     612 |            681 |              0 |          442 |          0 |

- **Wrong** includes answers that lead into the project for a library name. **Missing** is no answer where the project has one.
- In Lobsters each preview is unsafe because the scan of its tests reaches a limit. Without that limit 2,149 renames would be called safe, and 170 of them break something.
- 112 calls on undecided receivers in Lobsters, Kamal, Rack and RuboCop got an answer that a type could justify, and 4 got a method that the run never reached. Neither counts as right or wrong. `likely` in the report holds these numbers.
- With some files hidden from Codegraph, the same shares stay: at most 14 wrong answers and 55 false complete lists per project.

The generated programs get an object in 38 ordinary ways and call a method on it in 10 places. Five ways work today: `Row.new.measure`, a local variable, a default argument, `row&.measure` and `self.measure`. One argument, as in `Row.new(7)`, is enough to lose the call.
