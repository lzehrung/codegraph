---
section: Changed
---

PHP now uses the Rust reader by default, which follows methods through written types, `use` clauses, traits, interfaces and base classes. For example, `codegraph goto` on `read` in `$row->next->read()` opens the method of the class that the property `next` is declared with, and `codegraph refs` lists the call. Variables, labels of a call (`go(size: 1)`) and scripts without a file ending (`#!/usr/bin/env php`) are read as well. A value that only an assignment gives, or a member that a trait takes from its class, opens with low confidence, and the partial list shows the use. Reference lists stay partial where code works out a name (`$row->$name()`), where a string spells it, and for variables that an `include` shares. A rename changes all methods together that stand in for each other, and is refused for a name that PHP itself has. Set `CODEGRAPH_ENGINE=typescript` to compare with the older reader.
