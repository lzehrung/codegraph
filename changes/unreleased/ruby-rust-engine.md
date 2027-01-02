---
section: Changed
---

Ruby now uses the Rust reader by default, which follows methods through classes, mixins, and values. For example, in `report = Report.new(rows)` and `report.total`, `codegraph goto` opens `Report#total` in another file, and `codegraph refs` lists the call. Instance variables, `attr_accessor`, `delegate`, and `Rakefile` are read as well. The rename of a method in a class below a gem's class, such as a Rails model, is refused, because the gem can call the method by its name. Files that use each other now show up as cycles: in RuboCop, `OrderedGemNode` and `OrderedGemCorrector` name each other, and so do the checks `ColonMethodCall` and `RedundantSelf`. Set `CODEGRAPH_ENGINE=typescript` to compare with the older reader.
