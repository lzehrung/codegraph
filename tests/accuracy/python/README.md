# Independent Python answers

Python's own scope rules and the type checker mypy say what every name in these projects refers to. The scorer asks Codegraph the same questions and compares. Comparing one engine with another cannot show an answer that was always wrong; this can.

## What counts now

Every reported site, including in a partial reference list, must belong to the target. `wrongPartialSites` counts proven extras, while an unresolvable same-name site goes to `unknownSites`. A partial list need not include every use.

A safe preview must still compile and pass the checks below. Every identifier spelling either name must keep its binding in every file, even if no edit touched it. A new error or changed binding is `falseSafe`; `unknownReasons` counts undecidable cases. The checker retains receiver type evidence from the original program, so changed runtime dispatch is not proved equivalent.

As well as fresh names, the judge tries available names in the same or an intervening scope, free reads, sibling modules and star imports, a builtin and a keyword. Equal spellings are asked once. It challenges all small declarations and 24 hash-selected declarations in each pinned project. Flask, httpx and the fixtures get isolated checks. CPython groups disjoint previews and checks up to five hash-selected grouped requests again alone; the isolated verdict wins. Its audit measures misses in that sample, not in all groups.

In the CPython sample on the current engine, all five isolated controls agreed with the grouped checks: zero missed false-safe renames in five. Across the 585 checked previews, stale string exports, broken overrides and split bindings accounted for 39 false-safe renames.

## Historical main baseline

Engine revision `5a7a1325a9dfe44c95b6a1b7e0ec90b7a2ab0c5e`, judged by Python 3.13 and mypy 1.19.1.

### Go to definition

| Project                        | Identifiers |  Right | Wrong | Missing | Correct refusal | Project claim for no project target | Nobody can say |
| ------------------------------ | ----------: | -----: | ----: | ------: | --------------: | ----------------------------------: | -------------: |
| Flask                          |      10,821 |  6,221 |    92 |     425 |           3,733 |                                   0 |            350 |
| CPython selection              |      80,513 | 61,548 | 1,004 |   1,564 |          11,710 |                                   2 |          4,685 |
| 42 small projects of this repo |       2,286 |  1,734 |    44 |     173 |             289 |                                   2 |             44 |

- **Wrong** is an answer that the judge rejects. 1,118 of the 1,140 wrong answers are one choice: a module name opens the first class, function or variable of its file. `docs/language-parity.md` does not document that, so it counts as wrong, as it does for TypeScript.
- **Missing** is no answer where the judge has one. The kinds are listed [below](#what-codegraph-does-not-answer).
- **Nobody can say** is a name whose meaning the source does not settle. 4,049 of these 5,079 names are members of a value without a known type. They never count as right or wrong.

### References and renames

A reference list is **false complete** when Codegraph calls it complete and it differs from the judge's list. A rename preview is **false safe** when Codegraph calls it safe and applying it breaks the program or parts names that belong together.

| Project                        | Complete lists | False complete | Exact renames | Harmless differences | Refused | No preview | Nobody can say | False safe |
| ------------------------------ | -------------: | -------------: | ------------: | -------------------: | ------: | ---------: | -------------: | ---------: |
| Flask                          |          1,832 |             50 |           657 |                    0 |     433 |      1,061 |             71 |         77 |
| CPython selection              |         10,703 |            192 |         5,867 |                    6 |   6,797 |      8,531 |            166 |        512 |
| 42 small projects of this repo |            784 |             51 |           309 |                    5 |     170 |        318 |              3 |         83 |

Codegraph offers no rename preview for parameters and imported names.

### Rename partner checks

`score.mjs` against the post-#843 baseline (`aeb6e4a900`), with the same sample and a replay of the affected declarations on the final build. The reference lists were all checked.

| Project           | False safe: override | False safe: `__all__` | False safe: shared attribute | False safe: other | False complete: shared attribute | False complete: other |
| ----------------- | -------------------: | --------------------: | ---------------------------: | ----------------: | -------------------------------: | --------------------: |
| Flask             |               4 to 0 |                0 to 0 |                       3 to 0 |          45 to 45 |                           1 to 0 |              17 to 17 |
| CPython selection |              16 to 0 |               17 to 0 |                       6 to 0 |            0 to 0 |                          30 to 0 |              47 to 47 |
| 42 small projects |               2 to 0 |                1 to 0 |                       4 to 0 |          25 to 25 |                           2 to 0 |              34 to 34 |

The judge checked 725 to 718 safe previews in Flask, 579 to 540 in CPython, and 347 to 340 in the small projects. No correct checked rename became unsafe. Definitions, known reference sites, rename edits, and graph edges stayed unchanged. Reading 35 newly unsafe previews confirmed that each left behind a declaration or export string that needed the old name.

## Causes

Positions are counted once per project. The rows start with the most ordinary code. Each directory under `repros/` shows the failure on the baseline.

| Code                                                                                                               | Wrong or unsupported project claim | False complete | False safe | Minimal project                                           |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------: | -------------: | ---------: | --------------------------------------------------------- |
| `import shapes` or `from . import shapes`: the module name opens the first class, function or variable of its file |                              1,118 |             23 |          0 | [module-name](repros/module-name)                         |
| `draw(color="red")`: the list of the parameter `color` lacks the call                                              |                                  0 |            172 |          0 | [keyword-argument](repros/keyword-argument)               |
| A rename of `__init__`, `__all__`, `__slots__` or another name that Python looks for                               |                                  0 |              0 |        129 | [special-name](repros/special-name)                       |
| A function defined in an `if`, `try` or loop of another function is not found outside that block                   |                                  3 |             14 |         17 | [function-in-block](repros/function-in-block)             |
| A variable is set in both arms of an `if` or `try`: the list and the rename lack the other arm                     |                                  0 |             20 |          2 | [variable-in-both-arms](repros/variable-in-both-arms)     |
| `label = label()`: the name on the right opens the new variable instead of the old function                        |                                  5 |              7 |          7 | [rebound-name](repros/rebound-name)                       |
| `T = TypeVar("T")`: a rename leaves the string, which type checkers reject                                         |                                  0 |              0 |         41 | [type-variable-name](repros/type-variable-name)           |
| `child: "Node"`: the quoted name opens the function around it, or is left out                                      |                                  6 |              6 |          1 | [quoted-annotation](repros/quoted-annotation)             |
| `@overload`: the list of a signature lacks the calls, and a rename changes one signature only                      |                                  0 |              6 |          6 | [overloads](repros/overloads)                             |
| A variable that can also get its value from `import ... as`                                                        |                                  0 |              2 |          2 | [import-or-variable](repros/import-or-variable)           |
| `from prices import price as net_price`: `price` opens a function of the importing file                            |                                  3 |              3 |          0 | [name-before-as](repros/name-before-as)                   |
| A rename of a `Protocol` member leaves the classes that fit the protocol without naming it                         |                                  0 |              0 |          4 | [protocol-member](repros/protocol-member)                 |
| `case Point(x=0)`: the key `x` is left out                                                                         |                                  0 |              4 |          4 | [match-key](repros/match-key)                             |
| A base class that starts with `_` or is not in `__all__` is skipped, and a method of the next base class opens     |                                  4 |              0 |          0 | [base-class-not-exported](repros/base-class-not-exported) |
| A method defined in an `if` of the class is skipped, and the one of the base class opens                           |                                  2 |              0 |          0 | [method-in-block](repros/method-in-block)                 |
| A name exported as `total as cart_total`: the list of `total` lacks the uses of `cart_total`                       |                                  0 |              2 |          0 | [re-export-alias](repros/re-export-alias)                 |
| Two functions of one name: an import opens the first, which the second has replaced                                |                                  2 |              0 |          0 | [redefined-function](repros/redefined-function)           |
| `__limit` used as `_Account__limit` is left out                                                                    |                                  0 |              1 |          2 | [private-name](repros/private-name)                       |
| `class Stack[T]`: `T` opens a module variable of that name                                                         |                                  1 |              0 |          0 | [type-parameter](repros/type-parameter)                   |

The historical report also includes 184 unsafe renames that leave `__all__` strings, 200 that split method overrides, and 73 that split attributes of a base and subclass (also 33 false complete lists). The minimal projects for those forms are now regression tests in `tests/rename-preview.test.ts` and `tests/languages/python.test.ts`.

## What Codegraph does not answer

These names have a declaration in the project, and go-to-definition finds none. That is a gap, not an error.

| Name                                                                          | Count |
| ----------------------------------------------------------------------------- | ----: |
| The label of a keyword argument: `draw(color="red")`                          |   587 |
| The module of an import: `from shapes import Box`                             |   513 |
| A member of a variable, an attribute or a call result whose type mypy knows   |   405 |
| A module in other places: `from . import shapes`, `shapes.area()`             |   179 |
| A member of a module: `shapes._area()`, two thirds of them with a leading `_` |   154 |
| A member that `self` or `super()` inherits                                    |   114 |
| A name that is bound in an `if`, `try` or loop                                |    63 |
| The name before `as`: `from shapes import Box as Box`                         |    43 |
| A method in its class body: `@size.setter`                                    |    41 |
| Others, such as quoted annotations and type parameters                        |    63 |

## The judge

Two sources answer, each for what it knows for certain:

- **Names** follow Python's rules, read with `ast` and checked against `symtable`, the scope analysis of the Python compiler: locals, closures, `global` and `nonlocal`, comprehensions, class bodies, type parameters, imports, `__all__` and star imports. The judge follows the order in which statements run, so it knows which binding a use can see.
- **Members and keyword arguments** need a type. mypy names the class of the receiver, or the function that a call runs. Where that member is declared is read from the source again.

There is no answer where mypy says `Any`, where the two sources disagree, where a variable gets values of different types, where a base class cannot be seen, or where only a stub of mypy stands for a project file.

### Several bindings of one name

- **Any binding that can reach a use is right:** both arms of an `if`, the import and the fallback of `try`/`except ImportError`, the writes in a loop.
- **The plain writes of a variable are one variable,** as in Go and TypeScript, where `x = 2` is a use of `x`. Each write is a right answer, and a complete list has all of them.
- **A definition, class or import that a later binding replaces is wrong** for a use that can only run after that. Go and TypeScript do not allow such code.
- **Overloads with their implementation, and the getter, setter and deleter of a property, are one name in several places.** Each place is right, and a rename has to change all of them.
- **For an imported name the original declaration is right.** The import binding is accepted too. A module is declared at the start of its file.
- **An attribute is declared where the class body or a method of the class, or of a base class, assigns it.** If `__init__` always assigns it, the default in the class body is accepted for a read through an instance, but not required.

A name without a declaration in the project has a reason instead: `builtin`, `outside`, `outside-keyword` (a keyword argument of another package's function), `kwargs` (collected by `**kwargs`), `dynamic` (`__getattr__`) or `namespace-package`.

### What a rename must not break

A preview that Codegraph calls safe is applied by itself to a copy. For the tables above that was done with every one: 805 in Flask, 6,551 in CPython and 400 in the small projects. A preview is false safe if one of these is true:

- A file no longer compiles, or a name no longer means what it meant: nothing defines it, or another binding captures it. This includes attributes, keyword arguments and the keys of `match` patterns.
- A class keeps the old name of a member that overrides a renamed one, or that a renamed one overrides.
- Python or another package needs the old name, as with `__init__`.
- A string still has it: in `__all__`, `__slots__`, `__match_args__` or `getattr`.
- mypy reports an error that it did not report before. mypy takes seconds per rename, so it is not asked if something is broken already, or if only one function sees the name and every name kept its meaning.
- One of our own small programs in `cases/` ends with another result. No other project is ever run.

"Nobody can say" is a safe preview where a value of unknown type has a member of the same name.

### Is the judge right?

- **Read in the source:** 40 random names each of right, wrong, missing and "nobody can say", in two rounds, and 40 correct refusals. The first round found three doubtful verdicts. Their causes were fixed, and the second round had none. All 26 wrong answers and unsupported claims that are not about module names, 40 random false complete lists and 80 random false safe renames were read too, and hold.
- **Written by hand:** 369 comments in `cases/` say what a name means, and `renames.json` says what 17 renames break. The judge has to agree with all of them. It also agrees with the 200 comments of `tests/edge-corpus/python`, except for 7 where it has no answer and 3 where the comment records that Codegraph gives none.
- **Broken on purpose:** 18 changes to the judge, such as ignoring `__all__` or class scopes, each contradict at least one comment. 8 changes to the rename check each get at least one known rename wrong.

## Inputs and files

- `answers/`: the verdicts, 45 gzip files and `manifest.json`, 780 kB. Two generations are byte-identical. `manifest.json` records the commit and digest of each input, and the errors that mypy reports.
- `main-838.json.gz` (60 kB): the baseline report, with every failure under `reports` and the grouping by cause under `causes`.
- Projects: `src` of Flask, the package of httpx (typed code whose attributes get their class from parameters and calls; the tables above do not have it) and the CPython selection of `scripts/benchmarks/corpus.json` (`asyncio`, `concurrent`, `email`, `importlib`, `json`, `logging`, `unittest` and eight single modules), every Python scenario under `tests/edge-corpus/python` and `tests/samples`, and the 18 projects in `cases/`.

## Commands

The judge needs `python3` 3.13 with `mypy==1.19.1` on `PATH`. mypy only reads source: it runs without plugins, settings or installed packages of the machine. `<pinned-corpora>` holds clean checkouts of `flask`, `httpx` and `cpython` at the commits in `scripts/benchmarks/corpus.json`.

```sh
node scripts/accuracy/python/generate.mjs <pinned-corpora>
node scripts/accuracy/python/prove-gate.mjs
node scripts/accuracy/python/score.mjs <dist> <pinned-corpora> <report.json.gz> [project-id] [--all-renames]
node scripts/accuracy/shared/gate.mjs <base.json.gz> <report.json.gz> [reviewed.json]
```

Use `small` as the project ID for all fixtures. `prove-gate.mjs` checks the known renames, including silent capture and a star import in an untouched file. `scorer.test.ts` replays the small projects from the stored answers without Python. Keep a compressed run on the same inputs as the baseline for the [claim gate](../typescript/README.md#how-to-compare-runs); it fails on unreviewed losses and new wrong claims.

For CPython the default asks about one fresh rename in 11, chosen by a hash of file, line, column and name **before** asking the engine. It checks every safe preview it requests, including all challenges. `--all-renames` asks for all fresh renames as well. Definitions and reference lists are always scored in full; counts are never extrapolated. A release or a new engine needs `--all-renames`.

The old baseline used the following sample and timings:

| CPython         | Safe renames checked | False safe on the baseline |       Time |
| --------------- | -------------------: | -------------------------: | ---------: |
| Default         |         594 of 6,551 |                         47 |  7 minutes |
| `--all-renames` |       6,551 of 6,551 |                        512 | 60 minutes |

The scorer asks the Rust engine, and the TypeScript engine with `CODEGRAPH_ENGINE=typescript`. A name for a whole module is no declaration, so its other uses are accepted in a list and never required.

Each worker has a private mypy cache. The fixtures use at most ten workers with a 1 GiB limit each; the pinned projects use at most four with a 3 GiB limit. Workers restart after a bounded number of builds or when memory crosses half the limit. A worker above the limit stops the score.

## Limits

- Three modules of CPython (`codecs`, `os`, `typing`) have another name for mypy, because its own stubs build on them. What other files do with their classes is read from those stubs, and counts as "nobody can say" where the project has the source.
- Code for Linux and for Windows is judged. New mypy errors after a rename are looked for as on Linux only.
- A rename that breaks a program outside the project, or a name that is put together at run time, is not noticed.
