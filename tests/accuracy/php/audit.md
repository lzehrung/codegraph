# PHP source audit

The audit command in the [README](README.md) picks 25 written positions per public pin by a stable hash of path, line, column, and spelling. I checked the source line and the reported target or undecided reason. This sample found no contradictory decided answers; it does not prove every binding in the corpus.

| Pin                | Project | Outside | Undecided | Contradicted |
| ------------------ | ------: | ------: | --------: | -----------: |
| Guzzle             |      18 |       5 |         2 |            0 |
| Symfony Demo       |      14 |       7 |         4 |            0 |
| PsySH              |      19 |       6 |         0 |            0 |
| WP Password bcrypt |      11 |       8 |         6 |            0 |

- Guzzle: `self::invalidRequestOptionType` selects the private static method in `Client`. The `getMetadata` call through `getBody()` stays open rather than attaching to an unrelated method.
- Symfony Demo: `$this->mailer` selects the promoted parameter in `ListUsersCommand`. The framework attribute label `smaxage` is not inferred from its spelling or called outside.
- PsySH: `$this->clearCache()` selects the method in the suggestion engine; the `Assign` import names the installed PHP-Parser type, not a same-spelled project symbol.
- WP Password bcrypt: `Constants::PASSWORD` selects the exact class constant. The `global $wp_hasher` slot and the unproved `withArgs` call stay undecided.

Planted controls reject a wrong written owner, a lost named argument, an observed dispatch falsely treated as written, and an unobserved member called outside. The gate also catches a supposedly complete list with a known use omitted, and three applied rename failures: a missing edit, broken PSR-4 loading, and a lexical capture that still parses.
