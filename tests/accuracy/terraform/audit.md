# Source audit

The command in the [checker README](README.md) ranks names by SHA-256 of the file, line, column and spelling, and selects 25 per pinned project. A person read each of the 100 names with its declaration, and the code around it where that was not enough.

| Project             | Leads to a declaration | Is one | Outside | Undecided | Mistakes |
| ------------------- | ---------------------: | -----: | ------: | --------: | -------: |
| Analytical Platform |                     12 |      5 |       8 |         0 |        0 |
| COOL assessment     |                     11 |      2 |      12 |         0 |        0 |
| EKS module          |                     16 |      5 |       4 |         0 |        0 |
| Typhoon             |                     11 |      4 |      10 |         0 |        0 |

Two other checks showed more while the judge was written:

- Terraform's own check disagreed in 13 places: a data source that nothing declares, named in the configuration of a provider. Terraform does not look at a provider that no resource needs, so the checker does not compare such places.
- A comparison with 3.18.1 and a list of everyday forms showed that no program had `resource.` in front of an address, or an address in quotes. Both are places of the generator now.

`prove-gate.mjs --mutants` plants seven mistakes in the answers, such as the variable that a `for` hides or the output of another module. It also judges 14 renames whose effect is known. One of them breaks nothing that Terraform would report: the inner name of a `for` takes the name beside it.
