# PHP answer checker

The checker asks what a written PHP name means, then compares the answers with Codegraph's go-to-definition, lists marked complete, and renames marked safe. For example, `Meter $value` followed by `$value->read()` can open the interface requirement. If an execution selects `Row::read()`, that written override is also a valid destination; it does not replace the interface as the statically known target.

## What decides a name

- The immutable Linux/amd64 PHP image in `scripts/accuracy/php/Dockerfile` supplies PHP 8.3.38. PHP-Parser 5.10.0 finds written positions and applies PHP namespace/import rules. Written class and member declarations and local slots are read from that tree. Offsets are UTF-16 columns. The image builds dependencies from Composer locks with plugins and scripts disabled; the application, plugin, library, and CLI are not built by their own recipes.
- The specified CLI commands and PHPUnit files run with a Composer PSR loader over the unchanged project paths. A second execution observes receivers at their written method/property sites through Reflection. It contributes evidence only when the first execution succeeded and all outputs and exits match. PHPStan 2.4.1 may corroborate the observed or written receiver in the exercised files; disagreement leaves the site undecided. Its inferred type alone is not an answer. Generated cases use the exact expected output and independent written markers rather than running PHPStan in every context.
- A lone observed project target without a written owner is accepted as a destination. A confident answer there is counted separately as **certain by luck**, and a different target is undecided, not wrong. The observed occurrence can still disprove a complete list that excludes it. A runtime subclass is not substituted for the written interface or parent, and unobserved runtime dispatch is not scored as a missed static binding.
- An explicit import alias may open its own spelling or the underlying declaration. Lists may include the alias's occurrences for the original, but those spellings belong to the alias's rename, not to the original's rename.
- Rename previews are applied as returned, including the actual edited spans. The checker lints edited PHP, compares written bindings and override relations, repeats the selected runs, and compares exit status and output. PHPUnit reporting the same no-assertions warning under a renamed test is not a changed result. A compiling rename can still change a binding. The loader is not rebuilt to accommodate renamed classes or files: in PSR-4, `App\Row` in `src/Row.php` can stop autoloading even if every source mention is edited. Unchanged output only covers exercised behavior.

**Not decided, by design:** computed member names and includes, unresolved globals/variable variables, late static dispatch, magic access lacking a written declaration, unobserved members without a written owner, and names in strings without an independently established binding. Duplicate conditional declarations, project-generated classes with no written anchor, and a PHPStan/Reflection disagreement stay undecided. Complex trait adaptations can be witnessed at runtime, but are not guessed by spelling. Paths use the selected working directory and ordinary `__DIR__` recipes, not arbitrary project `include_path` configuration. The oracle does not claim to cover executions the test recipes do not reach, extension behavior not available on this image, or all possible build configurations. Namespace statements represent their written declaration positions, not a synthetic whole-project namespace definition.

## Projects and coverage

`corpus.json` pins Guzzle (library), Symfony Demo (application), PsySH (CLI), and WP Password bcrypt (WordPress-style plugin). The pins retain their source paths and Composer mappings; the precise source selection and test commands are in that file. The public checked files contained no parser errors and all selected test/CLI runs exited successfully. Undecided or observed-only sites were 960 of 21,537 for Guzzle, 536 of 3,301 for Symfony Demo, 3,197 of 60,979 for PsySH, and 134 of 538 for WP Password bcrypt. The WordPress host is not installed; its selected upstream tests provide their own fixtures and mocks.

The suite includes the marked workspace, existing samples and edge corpus, and 200 programs crossing 20 receiver forms with ten places. Existing analysis fixtures that are intentionally unresolved remain in the census without pretending they are runnable programs. When files are hidden from Codegraph, they still exist for the referee: a missing file can leave a reference list partial, but existing uses in that file do not cease to exist.

## Published 3.19.1 baseline

Full view first; hidden view second where present. Right counts accepted destinations, including likely answers that match a runtime observation. Wrong includes claiming a project declaration for an outside name, but excludes later writes proven to name the same local variable slot (2,491 cases across the four full projects). Undecided sites and observed-only hits called certain are not counted as right or wrong. Complete and safe are Codegraph's claims; false complete and broken are demonstrated failures within those claims. Safe excludes previews stopped only by the test-count limit.

| Project               | Right         | Wrong | Missing     | Complete    | False complete | Safe    | Broken |
| --------------------- | ------------- | ----- | ----------- | ----------- | -------------- | ------- | ------ |
| Guzzle                | 11,276/11,242 | 14/14 | 2,175/2,170 | 2,250/2,245 | 193/192        | 728/725 | 10/8   |
| Symfony Demo          | 1,368/1,199   | 0/0   | 130/118     | 451/405     | 15/13          | 145/129 | 8/8    |
| PsySH                 | 31,696/31,590 | 62/62 | 5,091/5,073 | 4,447/4,438 | 547/545        | 342/339 | 15/14  |
| WP Password bcrypt    | 236/206       | 0/0   | 23/17       | 47/42       | 1/1            | 26/22   | 6/4    |
| Small fixtures (20)   | 495           | 4     | 84          | 254         | 30             | 145     | 0      |
| Generated forms (200) | 6,990         | 0     | 340         | 3,100       | 0              | 1,800   | 0      |

Among the four projects, 26/21 broken previews renamed a PSR-4 type without its autoload filename. One `JsonSerializable::jsonSerialize` implementation and one PHPUnit `setUp` override broke in both views. Two `@dataProvider` method renames left the old name in text in each view. Separately, PHPUnit could no longer discover six directly selected test classes in each view because their filenames stayed unchanged.

Of the 200 generated method questions, 60 had a written target and 140 had only an observed target. Codegraph opened 30 of the written targets. Across all questions in those programs, 40 hits depended on a runtime observation but were returned as certain.

## Replay

Fetch the pinned commits into `<pinned>/<id>` or `<pinned>/<id>.git`. Use scratch directories for `<answers>` and `<cache>`, and use `-` in place of `<pinned>` for small or generated projects. The sandbox has no network, no host mounts, a read-only root, a non-root user, and resource limits. Only the selected tests/generated programs run inside it.

```sh
docker build --platform linux/amd64 -t codegraph-php-judge:8.3.38 scripts/accuracy/php
docker build --platform linux/amd64 -t codegraph-php-release:3.19.1 - < scripts/accuracy/php/Dockerfile.release
node scripts/accuracy/php/generate.mjs <pinned> <answers> all --cache-dir <cache>
node scripts/accuracy/php/prove-gate.mjs --mutants <answers>
node scripts/accuracy/php/score.mjs <release-dist> <pinned> <report.json> all --released 3.19.1 --hidden --answers <answers> --cache-dir <cache>
node scripts/accuracy/php/audit.mjs <pinned> --answers <answers> --cache-dir <cache>
```

Git holds only the fixture consumed by the tests and a compact manifest. Other answers are regenerated in the sealed image on a cache miss and checked against their manifest digest. The mark failures exercise independent source expectations, not agreement with an earlier Codegraph answer.
