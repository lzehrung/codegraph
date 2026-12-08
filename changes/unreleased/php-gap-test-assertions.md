---
section: Internal
---

PHP tests now pin `uses` edges and competing-declaration references for qualified names, competing base declarations for inherited and `parent::` calls, `autoload.files` import counts across `composer.json` edits, guarded declarations beside an unrelated Composer autoload set, a same-last-name import beside a namespace prefix, and the duplicate-declaration limit behind a prefixed name.
