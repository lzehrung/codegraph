---
section: Fixed
---

Renaming a PHP class such as `Row` to `Fresh` is no longer shown as safe when Composer loads it by filename. The preview still lists the code edits and tells you to rename `Row.php` to `Fresh.php` too. It also warns about member names an outside base may require, such as PHPUnit's `setUp`, and method names used by PHPDoc tags such as `@dataProvider`.
