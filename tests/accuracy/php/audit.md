# PHP source audit

The audit command in the [README](README.md) picks 25 written positions per public pin by a stable hash of path, line, column, and spelling. Before enabling native inference, I checked the source line and the reported target or undecided reason. This sample found no contradictory decided answers; it does not prove every binding in the corpus.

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

## Native receiver inference audit

I compared 20 newly decided project member sites per pin with their source, including setups, guards, and factory signatures rather than just the call lines. I ranked the newly decided positions by a stable hash of file, line, column, and spelling and limited the sample to two per file. None of the 40 targets contradicted those sources.

- Guzzle (88 eligible sites): `CurlFactoryInterface::create` returns `EasyHandle`; this reaches `handle` in both handlers and `deferredSettled` after capture. `extractCookies` follows a `CookieJarInterface` guard into a closure. `SetCookie::fromString` supplies `getSecure`; `DigestChallenge` fields come from a constructor or a nullable factory with a guard. No `@var` beside these sites was needed. `clone $this` still reaches the private property on its lexical owner.
- PsySH (453 eligible sites): `ConsoleInput::getStream` returns `StreamIn`, which inherits the `IStream::getStream` requirement. `BufferAnalyzer::analyze` returns `BufferAnalysis`; a different factory returns `ShellOutputAdapter`. `new self`, `new ClosureKeyBindings`, inherited interfaces after `instanceof`, and a typed `Configuration` captured by getters account for the other sampled patterns.

Planted controls reject a wrong written owner, a wrong inferred owner (including when offered as an alternative), a lost named argument, two forms of unsupported certainty, and refusals scored as correct at a proved project member. They also catch a supposedly complete list with a known use omitted, and three applied rename failures: a missing edit, broken PSR-4 loading, and a lexical capture that still parses.
