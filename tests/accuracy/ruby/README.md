# Ruby answer checker

This checker says what a written name in a Ruby project means, then compares that with Codegraph. It measures go-to-definition, reference lists marked complete, and rename previews marked safe. It does not change how Codegraph answers.

## Who says what is right

Ruby has no compiler that binds names, so each kind of name goes to the strongest referee for it.

- **Prism**, Ruby's own parser, decides local variables, parameters and blocks. It also gives the census of names.
- **Ruby itself** loads the project and answers for constants, classes and methods. The checker records which module each `class` opened and which written name each method came from. `attr_reader :size`, `delegate :size`, `scope :recent` and `let(:user)` count as definitions, because Ruby shows which call made the method.
- **A run** of the project's own tests shows which method a call reached. That proves a target, never that there is no other. Such a name stays undecided, but it has known targets: an answer that names one is right, and a complete list without that call is wrong.
- Everything else is `unknown`. So is a name on which two referees disagree.

The receiver of a call counts as known only if it is `self`, a constant, a literal, `Name.new`, or a local variable that is written once with one of these. `self` in a block counts as known only if every method that could take the block runs it with the same `self`. A call is outside the project if no declaration in the project has its name.

### Static analyzers

Three analyzers were asked about 3,141 names of Kamal that Ruby had decided or a run had proven. None of them gives a verdict here.

| Analyzer         | Constants of the project | Calls that Ruby decides | Calls that only a run decides | Names outside the project |
| ---------------- | -----------------------: | ----------------------: | ----------------------------: | ------------------------: |
| Sorbet 0.6.13820 |     668 of 669 right     |    502 right, 47 silent |         258 right, 311 silent |    248 sent to the project |
| rubydex 0.4.4    |    538 right, 110 silent |         answers no call |               answers no call |     10 sent to the project |
| TypeProf 0.30.1  |                  crashed |                 crashed |                       crashed |                   crashed |

Another 18 calls got the right statement from Sorbet, but the first line of it instead of the name. Steep was left out: it needs type signatures, and none of the projects has them.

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

Use `-` for the pinned directory to work on the small projects and generated programs alone. `RUBY_CORPUS=<file>` names another list of projects in the format of `corpus.json`. Git holds the answers of the marked workspace only; for the others the manifest has digests and counts.
