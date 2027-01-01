# PHP answer checker

The checker asks what a written PHP name means, then compares the answers with Codegraph's go-to-definition, lists marked complete, and renames marked safe. For example, `Meter $value` followed by `$value->read()` can open the interface requirement. If an execution selects `Row::read()`, that written override is also a valid destination; it does not replace the interface as the statically known target.

## What decides a name

- The immutable Linux/amd64 PHP image in `scripts/accuracy/php/Dockerfile` supplies PHP 8.3.38. PHP-Parser 5.10.0 finds written positions and applies PHP namespace/import rules. Written class and member declarations and local slots are read from that tree. Offsets are UTF-16 columns. The image builds dependencies from Composer locks with plugins and scripts disabled; the application, plugin, library, and CLI are not built by their own recipes.
- The specified CLI commands and PHPUnit files run with a Composer PSR loader over unchanged project paths. A second execution uses Reflection to observe receiver classes and written method or property targets. It contributes evidence only when the first execution succeeded and all outputs and exits match.
- **Inferred:** PHPStan 2.4.1 analyzes the unchanged source, including unexecuted code, with `treatPhpDocTypesAsCertain: false`. The checker reads `Scope::getNativeType`, not PHPStan's PHPDoc-enriched `getType`. A native receiver type must identify one class or interface and an accessible native member; a null branch is removed only for a written nullsafe access. The class and member must match written project declarations or known external ones. An observed receiver must have that class or interface in its ancestry; an unrelated class leaves the answer undecided.
- An inferred definition is right even without a run, and a refusal at its project member is missing. An observed override is an additional destination, not a replacement for a written or inferred target. A lone observation without either kind of source proof is **certain by luck** if returned as certain; an otherwise plausible different target is undecided. An observed project occurrence can still disprove a supposedly complete list.
- An explicit import alias may open its own spelling or the underlying declaration. Lists may include the alias's occurrences for the original, but those spellings belong to the alias's rename, not to the original's rename.
- Rename previews are applied as returned, including the actual edited spans. The checker lints edited PHP, compares written bindings and override relations, repeats the selected runs, and compares exit status and output. PHPStan is not rerun on every edited copy: if the replay cannot confirm an inferred binding, a rename without a demonstrated failure stays undecided. PHPUnit reporting the same no-assertions warning under a renamed test is not a changed result.
- The loader is not rebuilt to accommodate renamed classes or files: in PSR-4, `App\Row` in `src/Row.php` can stop autoloading even if every source mention is edited. A compiling rename can still change a binding; unchanged output only covers exercised behavior.

**Not decided, by design:** computed member names and includes, unresolved globals/variable variables, late static dispatch, magic access lacking a written declaration, unobserved members without a written or inferred owner, and names in strings without an independently established binding. Duplicate conditional declarations, project-generated classes with no written anchor, and a PHPStan/Reflection disagreement stay undecided. Complex trait adaptations can be witnessed at runtime, but are not guessed by spelling. Paths use the selected working directory and ordinary `__DIR__` recipes, not arbitrary project `include_path` configuration. The oracle does not claim to cover executions the test recipes do not reach, extension behavior not available on this image, or all possible build configurations. Namespace statements represent their written declaration positions, not a synthetic whole-project namespace definition.

## Projects and coverage

`corpus.json` pins Guzzle (library), Symfony Demo (application), PsySH (CLI), and WP Password bcrypt (WordPress-style plugin). The pins retain their source paths and Composer mappings; the precise source selection and test commands are in that file. The checked files contained no parser errors and all selected runs exited successfully. The WordPress host is not installed; its upstream tests supply fixtures and mocks.

| Project            |  Sites | Inferred | Undecided or observed-only |
| ------------------ | -----: | -------: | -------------------------: |
| Guzzle             | 21,537 |      439 |                        521 |
| Symfony Demo       |  3,301 |       97 |                        469 |
| PsySH              | 60,979 |    1,312 |                      1,891 |
| WP Password bcrypt |    538 |        0 |                        134 |

The suite includes the marked workspace, existing samples and edge corpus, and 200 programs crossing 20 receiver forms with ten places. Existing analysis fixtures that are intentionally unresolved remain in the census without pretending they are runnable programs. When files are hidden from Codegraph, they still exist for the referee: a missing file can leave a reference list partial, but existing uses in that file do not cease to exist.

## Published 3.19.1 baseline

Full view first; hidden view second where present. Right counts accepted destinations, including likely answers that match a runtime observation. Wrong includes claiming a project declaration for an outside name, but excludes later writes proven to name the same local variable slot (2,491 cases across the four full projects). Undecided sites and observed-only hits called certain are not counted as right or wrong. Complete and safe are Codegraph's claims; false complete and broken are demonstrated failures within those claims. Safe excludes previews stopped only by the test-count limit.

| Project               | Right         | Wrong | Missing     | Complete    | False complete | Safe    | Broken |
| --------------------- | ------------- | ----- | ----------- | ----------- | -------------- | ------- | ------ |
| Guzzle                | 11,295/11,261 | 14/14 | 2,244/2,238 | 2,250/2,245 | 185/184        | 728/725 | 10/8   |
| Symfony Demo          | 1,394/1,212   | 0/0   | 134/122     | 451/405     | 15/13          | 145/129 | 8/8    |
| PsySH                 | 31,776/31,670 | 62/62 | 5,464/5,446 | 4,447/4,438 | 547/545        | -       | -      |
| WP Password bcrypt    | 236/206       | 0/0   | 23/17       | 47/42       | 1/1            | 26/22   | 6/4    |
| Small fixtures (20)   | 537           | 4     | 90          | 268         | 30             | 150     | 0      |
| Generated forms (200) | 7,030         | 0     | 430         | 3,100       | 0              | 1,800   | 0      |

The PsySH rename replay timed out after inference was added. Its earlier replay, using written and observed bindings, found 15/14 broken previews among 342/339 marked safe.

Across the four projects in that earlier replay, 26/21 broken previews renamed a PSR-4 type without its autoload filename. A `JsonSerializable::jsonSerialize` implementation and a PHPUnit `setUp` override broke in both views. Two `@dataProvider` renames left the old name in text in each view. PHPUnit also lost six directly selected test classes in each view because their filenames stayed unchanged.

Of the 200 generated method questions, 60 had a written target, 120 had an inferred target, and 20 had only an observed target. Codegraph opened 30 written and 30 inferred targets. The `match` form still has two receiver classes in PHPStan, and the untyped `identity` call still gives no native receiver type. Neither was counted as a missed static binding.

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
