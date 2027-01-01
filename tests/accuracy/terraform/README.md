# Terraform answer checker

Codegraph is a tool that answers questions about source code: where a name is defined, where it is used, and what a rename would change. This checker asks Terraform itself what each written name in a configuration means, and compares that with Codegraph. It does not change how Codegraph answers.

It measures three things: go-to-definition, reference lists that Codegraph marks "complete", and rename previews that it marks "safe".

## Who says what is right

**Terraform 1.17.3**, built from its source with a small program inside ([`judge.go`](../../../scripts/accuracy/terraform/judge.go)). Only a program in there may use Terraform's own packages.

- Terraform's loader reads each folder and says what the module declares. The parser of HCL, its language, says which words of an expression are references and which are variables of a `for`. `addrs.ParseRef` says what a reference such as `module.network[0].subnet_id` refers to. The judge adds the place in the file where that thing got its name.
- Then the checker runs what `terraform validate` runs, for every module that no other module calls. No provider is there. A stand-in accepts every argument that the project writes and every attribute that it reads; a module from the registry gets a stand-in as well. Terraform reports each reference that it cannot follow, and the judge must have said the same. In four real projects with 32,586 names they never disagreed.
- A name that Terraform refuses is `unknown`, such as a variable that nothing declares. It counts neither as right nor as wrong. A name that a provider, a module from elsewhere or Terraform itself declares is `outside`: no answer is right.

What some names mean needs a rule, because Terraform has none:

| Name                                             | Rule                                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `region = "x"` in a `.tfvars` file               | the variable of the module in the same folder; `corpus.json` can name another folder, as `-var-file` would |
| `each`, `count`, `self`                          | the `for_each` or `count` of the block around it, or its resource; no answer is accepted too               |
| the label of `dynamic "ingress"`                 | it declares the variable `ingress` inside the block                                                        |
| `aws` in `provider = aws.west`                   | the entry in `required_providers`, else the first `provider "aws"` block                                   |
| a key in `templatefile("x.tftpl", { name = 1 })` | it declares `name` for the template                                                                        |
| `from` in a `moved` block                        | the thing, if something still has this address; else outside                                               |
| a declaration in `*_override.tf`                 | the first declaration is meant, and this one is accepted                                                   |
| keys of objects, attributes of a variable        | not asked: nobody declares them by name                                                                    |

## Reproduce

Build the two images once. The first downloads Terraform's source by commit and builds the judge. The second adds the published Codegraph release. The judge knows the text that it was built from, so an old image is refused.

```sh
docker build --platform linux/amd64 -t codegraph-terraform-judge:1.17.3 scripts/accuracy/terraform
docker build --platform linux/amd64 -t codegraph-terraform-release:3.18.1 - < scripts/accuracy/terraform/Dockerfile.release
```

Fetch each URL and commit of [`corpus.json`](../../../scripts/accuracy/terraform/corpus.json) into `<pinned>/<id>.git`. Projects are only read, in the container: no network, no mounts, a read-only root, and limits on memory, processes and time. No provider and no module is downloaded, and nothing is planned or applied.

```sh
node scripts/accuracy/terraform/generate.mjs <pinned> <scratch>/answers all --cache-dir <scratch>/cache
node scripts/accuracy/terraform/prove-gate.mjs --mutants <scratch>/answers <scratch>/cache
node scripts/accuracy/terraform/score.mjs <release-dist> <pinned> <scratch>/score.json all --released 3.18.1 --hidden --answers <scratch>/answers --cache-dir <scratch>/cache
node scripts/accuracy/terraform/audit.mjs <pinned> --answers <scratch>/answers --cache-dir <scratch>/cache
```

To score a build of a checkout, name its `dist` and leave out `--released 3.18.1`. The container has only the release, so Codegraph then reads the projects outside of it. The judge and its renames stay inside.

Use `-` for the pinned directory to work on the small projects alone. `TERRAFORM_CORPUS=<file>` names another list of projects in the format of `corpus.json`. Git holds the answers of the marked workspace only; for the others the manifest has digests and counts.

Terraform is under the Business Source License 1.1. The image is for this test only, and Git holds nothing of Terraform.

## Projects

| Project                                                                     | What it is                                               | Licence    | Files |  Names | In the project | Outside | Decided |
| --------------------------------------------------------------------------- | -------------------------------------------------------- | ---------- | ----: | -----: | -------------: | ------: | ------: |
| EKS module                                                                  | module library with its tests and examples               | Apache-2.0 |    95 |  7,183 |          5,958 |   1,225 |    100% |
| Analytical Platform                                                         | infrastructure of an application, a folder per stage     | MIT        |   581 | 13,307 |          8,184 |   5,110 |   99.9% |
| COOL assessment                                                             | one flat module of 112 files                             | CC0-1.0    |   143 |  5,818 |          3,615 |   2,203 |    100% |
| Typhoon                                                                     | Kubernetes on four clouds and bare metal, many templates | MIT        |   216 |  6,278 |          4,279 |   1,999 |    100% |
| [Marked workspace](cases/workspace)                                         | written by hand, each kind of name with a decoy          |            |    12 |        |                |         |         |
| [Generated programs](../../../scripts/accuracy/combos/terraform-places.mjs) | 158 programs that put each kind of name in each place    |            |       |        |                |         |         |

A rename that Codegraph calls safe is applied, and everything is loaded again. Terraform must report the same problems as before, every other name must keep its meaning, and no other word may change. `prove-gate.mjs` plants seven mistakes in the answers and judges 14 renames whose effect is known. A person read [100 sampled names](audit.md).

The checker does not see names in `*.tftest.hcl`, in `terragrunt.hcl` and in scripts. It also does not count that Terraform deletes and creates a resource again when its name changes, unless a `moved` block names the old address.

## Codegraph 3.18.1

| Input                  | Right | Wrong | Missing | Complete lists | False complete | Safe renames | False safe |
| ---------------------- | ----: | ----: | ------: | -------------: | -------------: | -----------: | ---------: |
| EKS module             | 4,440 |     0 |   1,127 |          1,189 |              0 |        1,189 |          0 |
| Analytical Platform    | 5,642 |     0 |   2,325 |          1,792 |            248 |        1,792 |        248 |
| COOL assessment        | 2,118 |     0 |   1,214 |            586 |              0 |          586 |          0 |
| Typhoon                | 3,533 |     0 |     433 |          1,087 |              0 |        1,087 |          0 |
| 3 small projects       |   184 |     0 |      48 |             83 |              2 |           83 |          2 |
| 158 generated programs | 2,102 |     0 |      64 |          1,576 |             11 |        1,576 |         11 |

- **Right** counts names whose declaration was found. **Missing** is no answer where the project has one. Nearly all of it is documented: variables of `for` and `dynamic` (2,285), providers and aliases (1,874), templates (634), and `.tfvars` files (247).
- **No answer is wrong.**
- **False complete and false safe have one cause** in 247 of 248 cases: a `.tfvars` file sets the variable. Codegraph does not read these files and does not say so. After the rename, Terraform ignores the old name with a warning and uses the default. The other case is `depends_on = ["aws_kms_key.name"]` with quotes. In the generated programs, `resource.` in front of an address does the same.
- With some files hidden from Codegraph, the numbers stay. Only the EKS module gets 38 more false lists: its outputs are used in an example whose call of the module is hidden.
