---
section: Changed
---

`search` and `explore` give an overloaded TypeScript function one result instead of one for each signature, so a small
`--limit` leaves room for other matches. The result is the declaration with the body, and it matches the words of every
signature's docstring.
