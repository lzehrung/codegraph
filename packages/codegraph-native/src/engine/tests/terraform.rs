//! Terraform in the engine.

use super::support::{ask, declared_in, describe, everything, file_id, uses_of, Fixture};
use crate::engine::answers::{rename_references, DoubtKind, Purpose};
use crate::engine::facts::terraform::{ANY_VARIABLE, ROOTS};
use crate::engine::facts::{lower, words_of, FileFacts, Language, Use, UseId};

/// One name for a thing of every kind.
const KINDS: &str = r#"variable "size" {}
locals {
  size = 1
}
output "size" {
  value = 1
}
module "size" {
  source = "./box"
  size   = 2
}
resource "box_thing" "size" {}
resource "box_other" "size" {}
data "box_thing" "size" {}
check "size" {}
"#;

const BOX: &str = r#"variable "size" {}
output "size" {
  value = var.size
}
output "far" {
  value = 1
}
"#;

/// What the names behind `|` mean in a file beside [`KINDS`], which calls the module [`BOX`].
fn check(main: &str, expected: &[(&str, &str)]) {
    let now = Fixture::new(&[("kinds.tf", KINDS), ("box/box.tf", BOX), ("main.tf", main)]).now();
    for (quote, meant) in expected {
        assert_eq!(ask(&now, "main.tf", main, quote).join(" and "), *meant, "{quote}");
    }
}

#[test]
fn the_word_before_a_name_says_of_which_kind_it_is() {
    let main = "locals {
  all = [var.size, local.size, module.size, box_thing.size.id, box_other.size, data.box_thing.size.id]
  far = [resource.box_thing.size.id, module.size.size, module.size.far, module.size.none, var.none, box_none.size]
  own = [path.module, terraform.workspace, max(1, 2), \"box_thing.size\"]
}
";
    check(
        main,
        &[
            ("[var.|size", "kinds.tf:1:11 size"),
            (" local.|size", "kinds.tf:3:3 size"),
            ("module.|size, box", "kinds.tf:8:9 size"),
            ("[var.size, local.size, module.size, box_thing.|size", "kinds.tf:12:23 size"),
            ("box_other.|size", "kinds.tf:13:23 size"),
            ("data.box_thing.|size", "kinds.tf:14:19 size"),
            ("resource.box_thing.|size", "kinds.tf:12:23 size"),
            ("module.size.|size", "box/box.tf:2:9 size"),
            ("module.size.|far", "box/box.tf:5:9 far"),
            ("module.size.|none", "External"),
            ("var.|none", "Unresolved(UnknownName)"),
            ("box_none.|size", "Unresolved(UnknownName)"),
            ("|box_thing.size.id, box", "NotAReference"),
            ("size.|id, box", "NotAReference"),
            ("path.|module", "NotAReference"),
            ("|max(", "NotAReference"),
            ("\"box_thing.|size", ""),
        ],
    );
}

#[test]
fn a_path_goes_on_behind_an_index_and_behind_an_operation() {
    let main = "locals {
  a = module.many[0].far
  b = module.size[*].far
  c = module.size.*.far
  d = module.many[var.size].far
  e = box_thing.size[local.size].id
  f = var.far && var.size
  g = !local.size
  h = var.far == 1 && module.size.far
  i = var.far ? var.size : -local.size
  j = \"${module.size.far}-${var.size}%{ if local.size }x%{ endif }\"
  k = <<-EOT
    ${module.size.far}
  EOT
  l = module.many[local.far].far.one[var.size]
}
module \"many\" {
  source = \"./box\"
  count  = 2
}
";
    let (far, var, local) = ("box/box.tf:5:9 far", "kinds.tf:1:11 size", "kinds.tf:3:3 size");
    check(
        main,
        &[
            ("many[0].|far", far),
            ("size[*].|far", far),
            ("size.*.|far", far),
            ("[var.|size].far", var),
            ("[var.size].|far", far),
            ("[local.|size].id", local),
            ("&& var.|size", var),
            ("!local.|size", local),
            ("&& module.size.|far", far),
            ("? var.|size", var),
            ("-local.|size", local),
            ("${module.size.|far}-", far),
            ("}-${var.|size}", var),
            ("if local.|size", local),
            ("    ${module.size.|far}", far),
            ("[local.far].|far", far),
            ("one[var.|size]", var),
        ],
    );
}

#[test]
fn an_argument_of_a_call_is_a_variable_of_the_module() {
    let main = "module \"near\" {
  source   = \"./box\"
  for_each = var.size
  size     = local.size
  none     = 1
}
module \"away\" {
  source = \"box/box/any\"
  size   = var.size
}
module \"lost\" {
  source = \"./gone\"
  size   = 1
}
module \"unsaid\" {
  source = var.source
  size   = 2
}
output \"all\" {
  value = [module.away.size, module.lost.size, module.unsaid.size]
}
";
    check(
        main,
        &[
            ("  |size     =", "box/box.tf:1:11 size"),
            ("  |none ", "External"),
            ("|for_each", "NotAReference"),
            ("  |size   = var", "External"),
            ("= var.|size\n}", "kinds.tf:1:11 size"),
            ("  |size   = 1", "External"),
            ("  |size   = 2", "Unresolved(UnknownReceiver)"),
            ("module.away.|size", "External"),
            ("module.lost.|size", "External"),
            ("module.unsaid.|size", "Unresolved(UnknownReceiver)"),
        ],
    );
}

#[test]
fn an_address_can_lead_through_modules_and_stand_between_quotes() {
    let inner = "resource \"box_thing\" \"deep\" {}\n";
    let middle = "module \"inner\" {\n  source = \"./inner\"\n}\ndata \"box_thing\" \"deep\" {}\n";
    let main = "module \"middle\" {\n  source = \"./middle\"\n}
resource \"box_thing\" \"top\" {
  depends_on = [\"module.middle\", \"box_thing.other\", box_thing.other, \"not an address.other\"]
}
resource \"box_thing\" \"other\" {}
moved {
  from = module.middle.box_thing.gone
  to   = module.middle[\"a\"].module.inner.box_thing.deep
}
import {
  to = module.middle.data.box_thing.deep
  id = module.middle.box_thing.deep
}
";
    let files = [("main.tf", main), ("middle/main.tf", middle), ("middle/inner/main.tf", inner)];
    let now = Fixture::new(&files).now();
    for (quote, meant) in [
        ("\"module.|middle", "main.tf:1:9 middle"),
        ("\"box_thing.|other", "main.tf:7:23 other"),
        ("address.|other", ""),
        ("middle.box_thing.|gone", "External"),
        ("= module.|middle[", "main.tf:1:9 middle"),
        ("].module.|inner", "middle/main.tf:1:9 inner"),
        ("inner.box_thing.|deep", "middle/inner/main.tf:1:23 deep"),
        ("data.box_thing.|deep", "middle/main.tf:4:19 deep"),
        // Behind a module stands an output everywhere else.
        ("id = module.middle.|box_thing", "External"),
    ] {
        assert_eq!(ask(&now, "main.tf", main, quote).join(" and "), meant, "{quote}");
    }
}

#[test]
fn a_removed_address_cannot_reach_another_modules_names_through_a_gone_call() {
    let app = "module \"logs\" { source = \"./logs\" }\n";
    let main = "module \"app\" { source = \"./app\" }\n\
                removed { from = module.old.module.logs.box_thing.gone }\n\
                removed { from = module.app.module.logs.box_thing.gone }\n";
    let now = Fixture::new(&[("main.tf", main), ("app/main.tf", app)]).now();
    assert_eq!(ask(&now, "main.tf", main, "old.module.|logs"), ["External"]);
    assert_eq!(ask(&now, "main.tf", main, "app.module.|logs"), ["app/main.tf:1:9 logs"]);
    let logs = declared_in(&now, "app/main.tf", app, "|logs");
    assert!(rename_references(&now, logs, "history", 1).is_complete());
}

#[test]
fn a_variable_of_a_loop_comes_before_everything_else() {
    let main = "locals {
  a = [for var in local.size : var.size if var.far]
  b = { for local, module in var.size : local => module.size.far }
  c = [for size in module.size : [for size in size.all : size.id]]
  d = \"%{ for local in local.size }${local.size}%{ endfor }${local.size}\"
  e = { for size in var.size : size.id => { size = size.id } }
}
resource \"box_thing\" \"all\" {
  dynamic \"var\" {
    for_each = var.size
    content {
      size = var.value
      dynamic \"rule\" {
        for_each = var.value.all
        iterator = local
        content {
          size = [local.value, rule.value, module.size.far]
        }
      }
    }
  }
}
";
    check(
        main,
        &[
            ("in local.|size : var", "kinds.tf:3:3 size"),
            (": |var.size", "main.tf:2:12 var"),
            ("var.|size if", "NotAReference"),
            ("if |var.far", "main.tf:2:12 var"),
            ("in var.|size : local", "kinds.tf:1:11 size"),
            (": |local =>", "main.tf:3:13 local"),
            ("=> |module.size.far", "main.tf:3:20 module"),
            ("in |size.all", "main.tf:4:12 size"),
            (": |size.id]]", "main.tf:4:39 size"),
            ("in local.|size }$", "kinds.tf:3:3 size"),
            ("}${|local.size}%", "main.tf:5:15 local"),
            ("endfor }${local.|size", "kinds.tf:3:3 size"),
            ("{ |size = size", "NotAReference"),
            ("size = |size.id }", "main.tf:6:13 size"),
            ("= var.|size\n    content", "kinds.tf:1:11 size"),
            ("size = |var.value", "main.tf:9:12 var"),
            ("for_each = |var.value.all", "main.tf:9:12 var"),
            ("[|local.value", "main.tf:15:20 local"),
            // The iterator took the place of the label.
            ("rule.|value", "Unresolved(UnknownName)"),
            ("module.size.|far]", "box/box.tf:5:9 far"),
        ],
    );
}

#[test]
fn only_a_check_sees_the_data_sources_in_it() {
    let main = "check \"near\" {
  data \"box_thing\" \"inner\" {}
  data \"box_thing\" \"size\" {}
  assert {
    condition = data.box_thing.inner.ok && data.box_thing.size.ok
  }
}
output \"far\" {
  value = [data.box_thing.inner.ok, data.box_thing.size.ok]
}
";
    check(
        main,
        &[
            ("= data.box_thing.|inner", "main.tf:2:21 inner"),
            ("&& data.box_thing.|size", "main.tf:3:21 size"),
            ("[data.box_thing.|inner", "Unresolved(UnknownName)"),
            (", data.box_thing.|size", "kinds.tf:14:19 size"),
        ],
    );
}

#[test]
fn what_nobody_knows_stays_open() {
    let main = "output \"all\" {\n  value = [each.value, count.index, self.id, var.twice, var.gone]\n}\n";
    let (one, other) = ("variable \"twice\" {}\n", "variable \"twice\" {\n  type = string\n}\n");
    let files = [("a.tf", one), ("b.tf", other), ("main.tf", main)];
    let mut project = Fixture::new(&files);
    let now = project.now();
    let found = |quote| ask(&now, "main.tf", main, quote).join(" and ");
    // Two files cannot declare one variable. Only one of them would be an answer.
    assert_eq!(found("var.|twice"), "one of a.tf:1:11 twice + b.tf:1:11 twice");
    assert_eq!(found("var.|gone"), "Unresolved(UnknownName)");
    for root in ["|each", "|count", "|self"] {
        assert_eq!(found(root), "NotAReference", "{root}");
    }
    // A file that nobody can read can declare whatever the others lack.
    let deep = format!("locals {{\n  a = {}{}\n}}\n", "[".repeat(540), "]".repeat(540));
    for text in ["variable \"gone\" {\n  default = \"${\n", &deep] {
        let now = project.edit("c.tf", Some(text));
        assert_eq!(ask(&now, "main.tf", main, "var.|gone"), ["Unresolved(IncompleteUnit)"]);
        assert_eq!(everything(&now), everything(&project.fresh()));
    }
}

/// The tables know a longer name than the text has. A text that nobody can read has no more than the short one.
#[test]
fn a_word_in_a_text_that_nobody_can_read_is_a_doubt_for_each_kind_of_its_name() {
    let deep = |inside: &str| format!("locals {{\n  a = {}{inside}{}\n}}\n", "[".repeat(540), "]".repeat(540));
    let doubts = |other: &str, quote: &str| {
        let now = Fixture::new(&[("kinds.tf", KINDS), ("box/box.tf", BOX), ("other.tf", other)]).now();
        let used = uses_of(&now, "kinds.tf", KINDS, quote, Purpose::Read);
        used.into_iter().filter(|line| line.contains("other.tf")).collect::<Vec<_>>()
    };
    let quotes = ["variable \"|size", "  |size = 1", "output \"|size", "box_thing\" \"|size", "check \"|size"];
    for quote in quotes {
        let found = doubts(&deep("var.size"), quote);
        assert!(matches!(&found[..], [only] if only.starts_with("UnreadableFile other.tf")), "{quote}: {found:?}");
        let found = doubts("locals {\n  a = \"${size size.size\n}\n", quote);
        assert!(!found.is_empty(), "{quote}");
        // An argument with the name says nothing, and neither does a file that spells another one.
        assert_eq!(doubts("resource \"box_far\" \"far\" {\n  size = 1\n}\n", quote), [""; 0], "{quote}");
        assert_eq!(doubts("locals {\n  a = \"${sizes far.sizes\n}\n", quote), [""; 0], "{quote}");
    }
}

#[test]
fn a_new_name_is_only_taken_by_something_of_its_kind() {
    let main = "variable \"near\" {}
locals {
  near  = 1
  other = var.near
}
resource \"box_thing\" \"near\" {}
resource \"box_other\" \"far\" {}
resource \"box_thing\" \"far\" {}
data \"box_thing\" \"free\" {}
variable \"far\" {}
";
    let now = Fixture::new(&[("main.tf", main), ("kinds.tf", KINDS), ("box/box.tf", BOX)]).now();
    let taken = |quote: &str, name: &str| {
        let found = rename_references(&now, declared_in(&now, "main.tf", main, quote), name, 1);
        assert!(found.is_complete(), "{quote}");
        found.obstacles.iter().any(|doubt| doubt.kind == DoubtKind::Taken)
    };
    assert_eq!(["far", "other", "size", "free"].map(|name| taken("variable \"|near", name)), [true, false, true, false]);
    assert_eq!(["far", "other", "size", "free"].map(|name| taken("  |near", name)), [false, true, true, false]);
    assert_eq!(["far", "other", "size", "free"].map(|name| taken("\"box_thing\" \"|near", name)), [true, false, true, false]);
    assert_eq!(["near", "far", "size"].map(|name| taken("\"box_other\" \"|far", name)), [false, true, true]);
}

#[test]
fn the_text_of_a_name_says_nothing_of_its_kind() {
    let now = Fixture::new(&[("kinds.tf", KINDS), ("box/box.tf", BOX)]).now();
    let texts = |facts: &FileFacts| facts.decls.iter().map(|(_, decl)| facts.text(decl.name).to_string()).collect::<Vec<_>>();
    let found: Vec<_> = now.listed().iter().filter_map(|file| now.facts(*file)).flat_map(texts).collect();
    assert_eq!(found, ["size", "size", "far", "size", "size", "size", "size", "size", "size", "size", "size"]);
}

#[test]
fn an_edit_asks_again_what_it_touches() {
    let main = "module \"box\" {\n  source = \"./box\"\n  size   = var.size\n}\noutput \"far\" {\n  value = module.box.far\n}\n";
    let mut project = Fixture::new(&[("main.tf", main), ("kinds.tf", KINDS), ("box/box.tf", BOX)]);
    let far = |project: &Fixture| ask(&project.now(), "main.tf", main, "box.|far").join(" and ");
    assert_eq!(far(&project), "box/box.tf:5:9 far");
    let edits = [
        ("box/box.tf", Some("variable \"size\" {}\n"), "External"),
        ("box/more.tf", Some("\noutput \"far\" {}\n"), "box/more.tf:2:9 far"),
        ("box/box.tf", None, "box/more.tf:2:9 far"),
        ("box/more.tf", None, "External"),
        ("box/again.tf", Some("output \"far\" {}\n"), "box/again.tf:1:9 far"),
        ("kinds.tf", None, "box/again.tf:1:9 far"),
    ];
    for (path, text, meant) in edits {
        let now = project.edit(path, text);
        assert_eq!(far(&project), meant, "{path}");
        assert_eq!(everything(&now), everything(&project.fresh()), "{path}");
    }
}

/// `count` makes a list of a call and `for_each` a map. So a word behind the name of the call is an output, or a key.
#[test]
fn only_an_instance_of_a_call_has_outputs() {
    let calls = "module \"one\" {
  source = \"./box\"
}
module \"list\" {
  source = \"./box\"
  count  = 2
}
module \"map\" {
  source   = \"./box\"
  for_each = var.sizes
}
";
    let forms = [
        ("module.one.|size", true),
        ("module.one[*].|size", true),
        ("module.one.*.|size", true),
        // A field of the output with this key.
        ("module.one[\"far\"].|size", false),
        ("module.list.|size", false),
        ("module.list[0].|size", true),
        ("module.list.0.|size", true),
        ("module.list[*].|size", true),
        ("module.list[0][1].|size", false),
        ("module.map.|size", false),
        ("module.map[\"a\"].|size", true),
        ("module.map[each.key].|size", true),
        // The star makes a list of the whole map.
        ("module.map[*].|size", false),
        // A key needs no brackets.
        ("module.map.a.|size", true),
        ("module.map[*].a.|size", true),
        ("module.map.a[0].|size", false),
        ("module.map.a.b.|size", false),
        ("module.list.a.|size", false),
        ("module.one.far.|size", false),
    ];
    for (form, is_output) in forms {
        let main = format!("resource \"box_thing\" \"a\" {{\n  size = {}\n}}\n", form.replace('|', ""));
        let now = Fixture::new(&[("calls.tf", calls), ("box/box.tf", BOX), ("main.tf", &main)]).now();
        let found = ask(&now, "main.tf", &main, form).join(" and ");
        assert_eq!(found == "box/box.tf:2:9 size", is_output, "{form} {found}");
        assert!(is_output || !found.contains(".tf"), "{form} {found}");
        let moved = format!("moved {{\n  from = {}\n  to = box_thing.b\n}}\n", form.replace("|size", "box_thing.size"));
        let inside = "resource \"box_thing\" \"size\" {}\n";
        let now = Fixture::new(&[("calls.tf", calls), ("box/box.tf", inside), ("main.tf", &moved)]).now();
        // An address has no star and no second key.
        if !form.contains('*') && !form.contains("][") && !form.contains(".a") && !form.contains("far") {
            assert_eq!(ask(&now, "main.tf", &moved, "box_thing.|size"), ["box/box.tf:1:23 size"], "{moved}");
        }
    }
}

#[test]
fn a_directory_supplies_only_files_of_the_importers_family() {
    let main = "module \"net\" {\n  source = \"./net\"\n  size = 1\n}\noutput \"endpoint\" { value = module.net.size }\n";
    let go = "package main\nimport \"example.com/net\"\nfunc run() { net.Endpoint() }\n";
    let values = "size = 2\n";
    let now = Fixture::new(&[
        ("go.mod", "module example.com\n"),
        ("main.tf", main),
        ("main.go", go),
        ("net/client.go", "package net\nfunc Endpoint() {}\n"),
        ("net/outputs.tf", BOX),
        ("net/extra.tf", "locals { extra = 1 }\n"),
        ("net/dev.tfvars", values),
        ("net/client.py", "def Endpoint(): pass\n"),
        ("net/client.rb", "def Endpoint; end\n"),
        ("net/schema.sql", "CREATE TABLE endpoint (id integer);\n"),
        ("net/client.cpp", "void Endpoint() {}\n"),
        ("net/client.zig", "pub fn Endpoint() void {}\n"),
    ]).now();
    assert_eq!(ask(&now, "main.tf", main, "  |size ="), ["net/outputs.tf:1:11 size"]);
    assert_eq!(ask(&now, "main.tf", main, "module.net.|size"), ["net/outputs.tf:2:9 size"]);
    assert_eq!(ask(&now, "main.go", go, "net.|Endpoint"), ["net/client.go:2:6 Endpoint"]);
    assert_eq!(keys("net/dev.tfvars", values, &[("net/client.go", "package net\n"), ("net/outputs.tf", BOX)]),
        ["1:1 size = one of net/outputs.tf:1:11 size"]);
    let targets = |path: &str| {
        use crate::engine::resolve::ImportTarget;
        let file = file_id(&now, path);
        let import = now.facts(file).unwrap().imports.ids().next().unwrap();
        let imports = now.imports(file).unwrap();
        let mut paths: Vec<_> = imports.targets_of(import).map(|target| match target {
            ImportTarget::File(file) => now.file(file).path.as_ref(),
            other => panic!("unexpected import target {other:?}"),
        }).collect();
        paths.sort_unstable();
        paths
    };
    assert_eq!(targets("main.go"), ["/p/net/client.go"]);
    assert_eq!(targets("main.tf"), ["/p/net/extra.tf", "/p/net/outputs.tf"]);
}

#[test]
fn an_index_can_name_an_output_after_selecting_an_instance() {
    let calls = "module \"list\" {\n  source = \"./box\"\n  count = 1\n}\n\
                 module \"map\" {\n  source = \"./box\"\n  for_each = { prod = 1 }\n}\n";
    let box_tf = "output \"size\" { value = { inside = 1 } }\noutput \"far\" { value = 2 }\n";
    let main = "output \"all\" {\n  value = [module.list[*][\"size\"], module.map.prod[\"size\"], module.list[0].size[\"inside\"]]\n}\n";
    let project = Fixture::new(&[("calls.tf", calls), ("box/main.tf", box_tf), ("main.tf", main)]);
    let now = project.now();
    for quote in ["[*][\"|size", ".prod[\"|size"] {
        assert_eq!(ask(&now, "main.tf", main, quote), ["box/main.tf:1:9 size"]);
    }
    assert_eq!(ask(&now, "main.tf", main, "size[\"|inside"), ["External"]);
    let target = declared_in(&now, "box/main.tf", box_tf, "\"|size");
    let rename = rename_references(&now, target, "width", 1);
    assert!(rename.is_complete() && rename.obstacles.is_empty());
    assert_eq!(rename.sites.len(), 3);

    let computed = "locals { key = \"size\" }\noutput \"all\" { value = module.list[0][local.key] }\n";
    let now = Fixture::new(&[("calls.tf", calls), ("box/main.tf", box_tf), ("main.tf", computed)]).now();
    let target = declared_in(&now, "box/main.tf", box_tf, "\"|size");
    assert!(!rename_references(&now, target, "width", 1).is_complete());
}

#[test]
fn depends_on_is_an_address_list_only_as_a_meta_argument() {
    let main = "variable \"region\" { default = \"west\" }\n\
                module \"box\" {\n  source = \"./box\"\n  size = 1\n}\n\
                locals {\n  depends_on = module.box.far\n  key = { depends_on = \"var.region\" }\n}\n\
                output \"part\" {\n  value = [var.region, local.key]\n  depends_on = [\"module.box\"]\n}\n";
    let order = "output \"order\" {\n  value = 1\n  depends_on = [\"module.box.far\"]\n}\n";
    let now = Fixture::new(&[("main.tf", main), ("order.tf", order), ("box/main.tf", BOX)]).now();
    assert_eq!(ask(&now, "order.tf", order, "module.box.|far"), ["box/main.tf:5:9 far"]);
    assert_eq!(ask(&now, "main.tf", main, "depends_on = module.box.|far"), ["box/main.tf:5:9 far"]);
    assert!(ask(&now, "main.tf", main, "depends_on = \"var.|region").iter().all(|answer| !answer.contains(".tf")));
    assert_eq!(ask(&now, "main.tf", main, "depends_on = [\"module.|box"), ["main.tf:2:9 box"]);
}

#[test]
fn dotfiles_and_editor_backups_cannot_replace_a_module_source() {
    let main = "module \"box\" { source = \"./box\" }\noutput \"all\" { value = module.box.size }\n";
    let override_source = "module \"box\" { source = \"./other\" }\n";
    let mut project = Fixture::new(&[
        ("main.tf", main),
        ("box/main.tf", BOX),
        ("other/main.tf", BOX),
        (".dev_override.tf", override_source),
    ]);
    assert_eq!(ask(&project.now(), "main.tf", main, "module.box.|size"), ["box/main.tf:2:9 size"]);
    let now = project.edit("dev_override.tf", Some(override_source));
    assert_eq!(ask(&now, "main.tf", main, "module.box.|size"), ["other/main.tf:2:9 size"]);
}

#[test]
fn a_literal_module_source_can_be_parenthesized_or_escaped() {
    for source in [r#"("./box")"#, r#""./b\u006fx""#, r#""./b\U0000006fx""#] {
        let main = format!("module \"box\" {{ source = {source} }}\nlocals {{ whole = module.box }}\n\
                            output \"one\" {{ value = [module.box.size, local.whole.far] }}\n");
        let now = Fixture::new(&[("main.tf", &main), ("box/main.tf", BOX), ("other/main.tf", BOX)]).now();
        assert_eq!(ask(&now, "main.tf", &main, "module.box.|size"), ["box/main.tf:2:9 size"]);
        let child = declared_in(&now, "box/main.tf", BOX, "\"|far");
        assert!(!rename_references(&now, child, "away", 1).is_complete(), "{source}");
        let decoy = declared_in(&now, "other/main.tf", BOX, "\"|far");
        let rename = rename_references(&now, decoy, "away", 1);
        assert!(rename.is_complete() && rename.obstacles.is_empty(), "{source}");
    }
}

#[test]
fn a_rename_cannot_pick_up_an_existing_assignment() {
    let main = "variable \"region\" { default = \"eu\" }\noutput \"where\" { value = var.region }\n";
    let now = Fixture::new(&[
        ("main.tf", main),
        ("terraform.tfvars", "location = \"us\"\n"),
        ("other/main.tf", main),
        ("other/terraform.tfvars", "place = \"ap\"\n"),
    ]).now();
    let target = declared_in(&now, "main.tf", main, "\"|region");
    let taken = rename_references(&now, target, "location", 1);
    assert!(taken.is_complete());
    assert!(taken.obstacles.iter().any(|doubt| {
        doubt.kind == DoubtKind::Captured && doubt.file == file_id(&now, "terraform.tfvars")
    }), "{:?}", taken.obstacles);
    let free = rename_references(&now, target, "place", 1);
    assert!(free.is_complete() && free.obstacles.is_empty());
}

/// The keys that give a variable a value, as the place of each and what it means.
fn keys(path: &str, text: &str, files: &[(&str, &str)]) -> Vec<String> {
    let files: Vec<_> = files.iter().copied().chain([(path, text)]).collect();
    let now = Fixture::new(&files).now();
    let file = file_id(&now, path);
    let (facts, results) = (now.facts(file).unwrap(), now.results(file).unwrap());
    let shown = |(id, each): (UseId, &Use)| {
        let (line, column) = facts.lines.line_and_column(each.span.start);
        format!("{line}:{column} {} = {}", facts.text(each.name), describe(&now, file, results.of(id)))
    };
    facts.uses.iter().map(shown).collect()
}

#[test]
fn a_file_with_values_names_variables_by_its_keys() {
    let size = ("main.tf", "variable \"size\" {}\nlocals {\n  zone = 1\n}\n");
    let forms = [
        ("a.tfvars", "size = 1\nzone = 2\n", vec!["1:1 size = one of main.tf:1:11 size", "2:1 zone = External"]),
        ("a.tfvars", "other = { size = 1 }\n", vec!["1:1 other = External"]),
        ("a.tfvars", "other = <<-EOT\n  size = 1\nEOT\n# size = 1\n", vec!["1:1 other = External"]),
        ("a.tfvars", "other = \"size\"\n", vec!["1:1 other = External"]),
        ("env/a.tfvars", "\n  size = 1\n", vec!["2:3 size = one of main.tf:1:11 size"]),
        ("a.tfvars.json", "{ \"size\": { \"size\": 1 } }", vec!["1:4 size = one of main.tf:1:11 size"]),
        ("a.tfvars.json", "[{ \"size\": 1 }]", vec![]),
        ("terragrunt.hcl", "size = 1\n", vec![]),
        ("terragrunt.hcl", "inputs = { size = { size = 1 } }\n", vec!["1:12 size = one of main.tf:1:11 size"]),
        ("terragrunt.hcl", "inputs = { \"size\" = 1, \"a.b\" = 2, 3 = 4 }\n", vec!["1:13 size = one of main.tf:1:11 size"]),
        ("terragrunt.hcl", "inputs = {}\nlocals {\n  inputs = { size = 1 }\n}\n", vec![]),
        // Terragrunt says in its own way which module it means.
        ("live/terragrunt.hcl", "inputs = {\n  size = 1\n}\n", vec!["2:3 size = Unresolved(UnknownReceiver)"]),
    ];
    for (path, text, expected) in forms {
        assert_eq!(keys(path, text, &[size]), expected, "{path}: {text}");
    }
    // The next module above counts, whether it has the variable or not.
    let near = ("env/main.tf", "variable \"zone\" {}\n");
    assert_eq!(keys("env/dev/a.tfvars", "size = 1\n", &[size, near]), ["1:1 size = External"]);
    assert_eq!(keys("a.tfvars", "size = 1\n", &[]), ["1:1 size = Unresolved(UnknownReceiver)"]);
}

#[test]
fn a_file_with_values_opens_the_list_of_what_it_sets() {
    let main = "variable \"size\" {}\nvariable \"zone\" {}\noutput \"size\" {\n  value = var.size\n}\n";
    let mut project = Fixture::new(&[("main.tf", main)]);
    let doubts = |project: &Fixture, quote: &str| {
        let used = uses_of(&project.now(), "main.tf", main, quote, Purpose::Read);
        used.into_iter().filter(|line| !line.contains("main.tf")).collect::<Vec<_>>()
    };
    let edits = [
        ("a.tfvars", Some("size = 1\n"), 1, 0),
        ("a.tfvars", Some("sizes = 1\n"), 0, 0),
        ("a.tfvars", Some("sizes = 1\nzone = \"size\"\n"), 0, 1),
        ("box/a.tfvars", Some("size = 1\n"), 1, 1),
        ("box/main.tf", Some("variable \"size\" {}\n"), 0, 1),
        ("a.tfvars", None, 0, 0),
        ("box/main.tf", None, 1, 0),
        // With a mistake in it, a file can set any variable of its module.
        ("box/a.tfvars", Some("sizes = \"1\n"), 1, 1),
        ("box/main.tf", Some("variable \"size\" {}\n"), 0, 0),
        ("a.tfvars.json", Some("{ \"sizes\": "), 1, 1),
        ("a.tfvars.json", Some("{ \"sizes\": 1 }"), 0, 0),
        ("live/terragrunt.hcl", Some("inputs = {"), 1, 1),
        // Not every key is written down there.
        ("live/terragrunt.hcl", Some("locals {\n  all = { size = 1 }\n}\ninputs = merge(local.all, { far = 1 })\n"), 1, 1),
        ("live/terragrunt.hcl", Some("inputs = local.all\n"), 1, 1),
        ("live/terragrunt.hcl", Some("inputs = { (local.key) = 1 }\n"), 1, 1),
        ("live/terragrunt.hcl", Some("inputs = { \"${local.key}\" = 1 }\n"), 1, 1),
        ("live/terragrunt.hcl", Some("inputs = { for key, value in local.all : key => value }\n"), 1, 1),
        ("live/terragrunt.hcl", Some("inputs = { far = merge(local.all, {}) }\n"), 0, 0),
        ("live/terragrunt.hcl", Some("generate \"provider\" { contents = local.text }\n"), 1, 1),
        ("live/terragrunt.hcl", Some("terraform {\n extra_arguments \"vars\" { arguments = local.flags }\n}\n"), 1, 1),
        ("live/terragrunt.hcl", Some("terraform {\n extra_arguments \"vars\" { commands = [\"plan\"] }\n}\n"), 0, 0),
        // Behind an escape can be any letter.
        ("live/terragrunt.hcl", Some("inputs = { \"\\u0073ize\" = 1 }\n"), 1, 1),
        ("live/terragrunt.hcl", Some("inputs = { far = \"\\u0073ize\" }\n"), 0, 0),
        ("a.tfvars.json", Some("{ \"\\u0073ize\": 1 }"), 1, 1),
        ("a.tfvars.json", Some("{ \"far\": \"\\u0073ize\", \"all\": { \"\\u0073ize\": 1 } }"), 0, 0),
    ];
    for (path, text, size, zone) in edits {
        let now = project.edit(path, text);
        let found = ["variable \"|size", "variable \"|zone", "output \"|size"].map(|quote| doubts(&project, quote).len());
        assert_eq!(found, [size, zone, 0], "{path} {text:?}");
        assert_eq!(everything(&now), everything(&project.fresh()), "{path} {text:?}");
    }
}

/// A value can be a password. Whatever is written on the disk may hold the names of variables, and nothing else.
#[test]
fn nothing_of_a_value_is_kept() {
    let deep = format!("size = {}\"zebra\"{}\n", "[".repeat(540), "]".repeat(540));
    let large = format!("size = \"zebra\"\n#{}\n", " ".repeat(8 << 20));
    let texts = [
        ("a.tfvars", "size = \"zebra\"\n# zebra\n", true),
        ("a.tfvars", "size = <<-EOT\n  zebra = 1\n  ${zebra}\nEOT\n", true),
        ("a.tfvars", "size = { zebra = { zebra = \"zebra\" } }\n", true),
        ("a.tfvars", "size = \"zebra\nzebra = 1\n", false),
        ("a.tfvars", "zebra {\n  zebra = 1\n}\n", true),
        ("a.tfvars", &deep, true),
        ("a.tfvars", &large, false),
        ("a.tfvars.json", "{ \"size\": \"zebra\", \"zebra-crossing!\": { \"zebra\": 1 } }", true),
        ("a.tfvars.json", "{ \"size\": \"zebra\", ", false),
        ("terragrunt.hcl", "zebra = 1\nlocals {\n  zebra = 1\n}\ninputs = { size = \"zebra\" }\n", true),
    ];
    for (path, text, is_read) in texts {
        let (facts, _) = lower(Language::TerraformValues, path, text, None);
        let is_open = facts.uses.iter().any(|(_, each)| facts.text(each.name) == ANY_VARIABLE);
        let shown = &text[..text.len().min(80)];
        assert_eq!(is_open, !is_read, "{path}: {shown}");
        for (facts, how) in [(&facts, "read"), (&words_of(Language::TerraformValues, text, None), "failed")] {
            let kept = facts.to_rest();
            let is_there = |word: &str| kept.as_slice().windows(word.len()).any(|at| at == word.as_bytes());
            assert!(!is_there("zebra"), "{how} {path}: {shown}");
            assert!(!format!("{facts:?}").contains("zebra"), "{how} {path}: {shown}");
        }
    }
}

/// The label of a provider is no name of anything else. Of a block that nobody knows, that is not certain.
#[test]
fn a_provider_has_the_name_of_no_resource() {
    let main = "resource \"box_thing\" \"size\" {}\n";
    for (block, is_open) in [("provider", false), ("unheard", true)] {
        let text = format!("{block} \"size\" {{\n  size = 1\n}}\n");
        let now = Fixture::new(&[("main.tf", main), ("other.tf", &text)]).now();
        assert_eq!(!uses_of(&now, "main.tf", main, "\"|size", Purpose::Rename).is_empty(), is_open, "{block}");
    }
}

#[test]
fn a_string_in_brackets_names_an_output_of_a_single_module() {
    let calls = "module \"one\" {\n  source = \"./box\"\n}\nmodule \"map\" {\n  source   = \"./box\"\n  for_each = var.all\n}\n";
    let main = "output \"all\" {\n  value = [module.one[\"far\"].size, module.map[\"size\"].far]\n}\n";
    let now = Fixture::new(&[("calls.tf", calls), ("box/box.tf", BOX), ("main.tf", main)]).now();
    assert_eq!(ask(&now, "main.tf", main, "one[\"|far"), ["box/box.tf:5:9 far"]);
    assert_eq!(ask(&now, "main.tf", main, "].|size"), ["External"]);
    assert_eq!(ask(&now, "main.tf", main, "map[\"|size"), ["External"]);
    assert_eq!(uses_of(&now, "box/box.tf", BOX, "output \"|far", Purpose::Read), ["main.tf:2:24 far", "main.tf:2:55 far"]);
    assert!(uses_of(&now, "box/box.tf", BOX, "output \"|size", Purpose::Read).is_empty());
}

/// `value = module.net` takes every output of the module. A list of them is only complete if nothing does that.
#[test]
fn a_whole_module_opens_the_lists_of_its_outputs() {
    let calls = "module \"one\" {\n  source = \"./box\"\n}\nmodule \"map\" {\n  source   = \"./box\"\n  for_each = var.all\n}\n";
    let forms = [
        ("value = module.one", true),
        ("value = module.one.far", false),
        ("value = module.map", true),
        ("value = module.map[\"a\"]", true),
        ("value = module.map[*]", true),
        ("value = values(module.map)", true),
        ("value = { depends_on = module.one }", true),
        ("value = \"${module.one}\"", true),
        ("depends_on = [module.one]", false),
        ("depends_on = [\"module.one\"]", false),
        // The word behind the name of a map is a key.
        ("value = module.map.a", true),
        ("value = module.map.a.far", false),
        ("value = module.map.a.size", false),
        ("value = module.one[var.key]", true),
        ("value = module.one[\"far\"]", false),
        ("value = module.map[var.key].far", false),
        ("value = module.one[\"${var.key}\"]", true),
    ];
    for (form, is_whole) in forms {
        let main = format!("output \"all\" {{\n  {form}\n}}\n");
        let more = "output \"near\" {}\n";
        let files = [("calls.tf", calls), ("box/box.tf", BOX), ("box/more.tf", more), ("main.tf", main.as_str())];
        let now = Fixture::new(&files).now();
        for (path, text, quote) in [("box/more.tf", more, "\"|near"), ("box/box.tf", BOX, "output \"|size")] {
            let used = uses_of(&now, path, text, quote, Purpose::Read);
            let doubts: Vec<_> = used.iter().filter(|line| line.starts_with(char::is_uppercase)).collect();
            assert_eq!(!doubts.is_empty(), is_whole, "{form} {path}: {used:?}");
        }
    }
}

/// Terraform reads override files last. What they say about a call counts, and the rest stays as it was.
#[test]
fn an_override_file_changes_what_a_call_loads() {
    let call = |body: &str| format!("module \"net\" {{\n{body}}}\n");
    let (size, far) = ("output \"size\" {}\nvariable \"zone\" {}\n", "output \"far\" {}\n");
    let base = "  source = \"./child\"\n  zone = 1\n";
    let found = |base: &str, overrides: &[(&str, &str)], form: &str| {
        let main = format!("{}output \"x\" {{\n  value = {}\n}}\n", call(base), form.replace('|', ""));
        let calls: Vec<_> = overrides.iter().map(|(path, body)| (*path, call(body))).collect();
        let files = [("main.tf", &main[..]), ("child/a.tf", size), ("other/a.tf", size), ("other/b.tf", far)];
        let files: Vec<_> = files.into_iter().chain(calls.iter().map(|(path, text)| (*path, &text[..]))).collect();
        let now = Fixture::new(&files).now();
        let lists = ["child/a.tf", "other/a.tf"].map(|file| {
            let used = uses_of(&now, file, size, "\"|size", Purpose::Read);
            used.iter().filter(|each| !each.starts_with("main.tf")).count() == 0
        });
        (ask(&now, "main.tf", &main, form).join(" and "), ask(&now, "main.tf", &main, "  |zone").join(" and "), lists)
    };
    const UNKNOWN: &str = "Unresolved(UnknownReceiver)";
    let (child, other) = ("child/a.tf:1:9 size", "other/a.tf:1:9 size");
    let (in_child, in_other) = ("child/a.tf:2:11 zone", "other/a.tf:2:11 zone");
    let to_other = "  source = \"./other\"\n";
    let cases: [(&[(&str, &str)], &str, &str, &str); 9] = [
        (&[], "module.net.|size", child, in_child),
        (&[("override.tf", to_other)], "module.net.|size", other, in_other),
        (&[("x_override.tf", to_other)], "module.net.|size", other, in_other),
        // The order of the names decides, and not that of the files in a list.
        (&[("b_override.tf", "  source = \"./child\"\n"), ("a_override.tf", to_other)], "module.net.|size", child, in_child),
        (&[("override.tf", "  version = 1\n")], "module.net.|size", child, in_child),
        (&[("override.tf", "  count = 1\n")], "module.net[0].|size", child, in_child),
        (&[("override.tf", "  for_each = {}\n")], "module.net[\"a\"].|size", child, in_child),
        (&[("override.tf", "  source = var.a\n")], "module.net.|size", UNKNOWN, UNKNOWN),
        // Not a name that Terraform reads last.
        (&[("overrides.tf", to_other)], "module.net.|size", UNKNOWN, UNKNOWN),
    ];
    for (overrides, form, size, zone) in cases {
        let (found, set, is_closed) = found(base, overrides, form);
        assert_eq!((&found[..], &set[..]), (size, zone), "{overrides:?}");
        assert_eq!(is_closed, [size != UNKNOWN; 2], "{overrides:?}");
    }
    // Without `count`, an index leads into an output.
    assert_eq!(found(base, &[("override.tf", to_other)], "module.net[0].|size").0, "External");
}

/// An argument in an override file is one of the module that another file names.
#[test]
fn an_override_file_can_leave_out_what_it_keeps() {
    let (main, more) = ("module \"net\" {\n  source = \"./child\"\n}\n", "module \"net\" {\n  zone = 2\n}\n");
    let child = "variable \"zone\" {}\n";
    let files = [("main.tf", main), ("override.tf", more), ("child/a.tf", child)];
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "override.tf", more, "|zone"), ["child/a.tf:1:11 zone"]);
    assert_eq!(uses_of(&now, "child/a.tf", child, "|zone", Purpose::Rename), ["override.tf:2:3 zone"]);
}

/// Both blocks take the new name.
#[test]
fn an_override_file_declares_the_same_thing_again() {
    for (block, path) in [
        ("locals {\n  |size = 1\n}\n", "local.size"),
        ("variable \"|size\" {}\n", "var.size"),
        ("module \"|size\" {}\n", "module.size"),
        ("resource \"box_thing\" \"|size\" {}\n", "box_thing.size"),
        ("data \"box_thing\" \"|size\" {}\n", "data.box_thing.size"),
        ("output \"|size\" {}\n", "1"),
    ] {
        let (text, used) = (block.replace('|', ""), format!("output \"all\" {{\n  value = {path}\n}}\n"));
        let files = ["a_override.tf", "b_override.tf", "main.tf"].map(|file| (file, &text[..]));
        let now = Fixture::new(&[files[0], files[1], files[2], ("used.tf", &used)]).now();
        for (file, _) in files {
            let target = declared_in(&now, file, &text, block);
            let found = rename_references(&now, target, "fresh", 1);
            let all = files.map(|(file, _)| declared_in(&now, file, &text, block));
            assert!(all.iter().all(|each| *each == target || found.twins.contains(each)), "{path} in {file}: {:?}", found.twins);
            assert!(found.is_complete() && found.obstacles.is_empty(), "{path} in {file}");
        }
    }
}

/// A variable of `for` or `dynamic` stands without a word in front of it, so its new name can hide such a word.
#[test]
fn a_variable_of_a_loop_hides_the_first_word_of_a_path() {
    let obstacles = |text: &str, quote: &str, name: &str| {
        let now = Fixture::new(&[("main.tf", text)]).now();
        let found = rename_references(&now, declared_in(&now, "main.tf", text, quote), name, 1);
        assert!(found.is_complete(), "{text}");
        found.obstacles.iter().map(|doubt| format!("{:?}", doubt.kind)).collect::<Vec<_>>()
    };
    let local = |value: &str| format!("locals {{\n  size = {value}\n}}\n");
    let hidden = ["Captured"];
    let none: [&str; 0] = [];
    for root in ROOTS {
        assert_eq!(obstacles(&local("[for v in [1] : v]"), "for |v", root), ["Reserved"], "{root}");
    }
    let uses = "{ for v in box_near.all : v => [box_thing.main.id, v.box_part, box_name(v), { box_key = 1 }, box_far[0].id] }";
    let forms = ["box_thing", "box_far", "box_near", "box_part", "box_name", "box_key", "main", "w"];
    let expected = [&hidden[..], &hidden, &none, &none, &none, &none, &none, &none];
    assert_eq!(forms.map(|name| obstacles(&local(uses), "for |v", name)), expected);
    // Only the inside of the loop counts, with what stands in another one there.
    let two = local("[[for v in [1] : [for w in [v] : box_thing.main.id]], [for x in [2] : x], box_far.main.id]");
    assert_eq!(["|v in", "|w in", "|x in"].map(|quote| obstacles(&two, quote, "box_thing")), [&hidden[..], &hidden, &none]);
    assert_eq!(["|v in", "|w in", "|x in"].map(|quote| obstacles(&two, quote, "box_far")), [none; 3]);
    let text = local("\"%{ for v in [1] }${v}${box_thing.main.id}%{ endfor }${box_far.main.id}\"");
    assert_eq!(["box_thing", "box_far"].map(|name| obstacles(&text, "for |v", name)), [&hidden[..], &none]);
    let body = "    for_each = box_far.all\n    iterator = each_one\n    content {\n      a = [each_one.value, box_thing.main.id]\n    }\n";
    let block = format!("resource \"box\" \"a\" {{\n  dynamic \"part\" {{\n{body}  }}\n}}\n");
    let found = ["box_thing", "box_far", "var", "for", "one"].map(|name| obstacles(&block, "= |each_one", name));
    assert_eq!(found, [&hidden[..], &none, &["Reserved"], &["Reserved"], &none]);
    let input = "variable \"size\" { default = 1 }\noutput \"all\" { value = var.size }\n";
    assert_eq!(obstacles(input, "\"|size", "locals"), ["Reserved"]);
    assert!(obstacles(input, "\"|size", "width").is_empty());
}

/// The list of a `dynamic` block is worked out outside of it, and its labels inside.
#[test]
fn a_dynamic_block_sees_its_variable_in_its_labels() {
    let block = |iterator: &str| {
        format!("resource \"box\" \"key\" {{}}\nresource \"far\" \"a\" {{\n  dynamic \"box\" {{\n    for_each = [box.key]\n{iterator}    \
                 labels = [box.key, box.value]\n    content {{\n      size = box.key\n    }}\n  }}\n}}\n")
    };
    let late = block("").replace("    }\n  }\n", "    }\n    iterator = box\n  }\n");
    for (text, declared) in [
        (block(""), "main.tf:3:12 box"),
        (block("    iterator = box\n"), "main.tf:5:16 box"),
        (late, "main.tf:9:16 box"),
    ] {
        let now = Fixture::new(&[("main.tf", &text)]).now();
        assert_eq!(ask(&now, "main.tf", &text, "= [box.|key]"), ["main.tf:1:17 key"]);
        for quote in ["labels = [|box.key", "size = |box.key"] {
            assert_eq!(ask(&now, "main.tf", &text, quote), [declared], "{quote}");
        }
        for quote in ["labels = [box.|key", "size = box.|key"] {
            assert_eq!(ask(&now, "main.tf", &text, quote), ["NotAReference"], "{quote}");
        }
    }
}

/// Everything else stands behind a word that says its kind, so its new name never meets the variable of a loop.
#[test]
fn a_loop_hides_nothing_that_gets_its_name() {
    let blocks = "variable \"a\" {}\nlocals {\n  b = 1\n}\nmodule \"c\" {\n  source = \"./box\"\n}\n\
                  resource \"box\" \"d\" {}\ndata \"box\" \"e\" {}\n";
    let paths = "[for v in [1] : [v, var.a, local.b, module.c.size, box.d.id, data.box.e.id]]";
    let text = format!("{blocks}output \"all\" {{\n  value = {paths}\n}}\n");
    let now = Fixture::new(&[("main.tf", &text), ("box/box.tf", BOX)]).now();
    for (quote, path) in [("\"|a\"", "var.|v"), ("|b = ", "local.|v"), ("\"|c\"", "module.|v"), ("\"|d\"", "box.|v"), ("\"|e\"", "data.box.|v")] {
        let found = rename_references(&now, declared_in(&now, "main.tf", &text, quote), "v", 1);
        assert!(found.is_complete() && found.obstacles.is_empty(), "{quote}");
        let old = quote.replace(['|', '"', '=', ' '], "");
        let renamed = text.replacen(&quote.replace('|', ""), &quote.replace('|', "").replacen(&old, "v", 1), 1);
        let renamed = renamed.replace(&path.replace("|v", &old), &path.replace('|', ""));
        let now = Fixture::new(&[("main.tf", &renamed), ("box/box.tf", BOX)]).now();
        let declared = ask(&now, "main.tf", &renamed, &quote.replacen(&format!("|{old}"), "|v", 1));
        assert_eq!(ask(&now, "main.tf", &renamed, path), declared, "{path}");
    }
}

/// Some paths look like a resource and are none: the alias of a provider, and an attribute of the resource around them.
#[test]
fn a_path_to_something_else_is_no_resource() {
    let blocks = "resource \"box\" \"west\" {}\nvariable \"west\" {}\n";
    let inside = |body: &str| format!("resource \"box_thing\" \"a\" {{\n  {body}\n}}\n");
    let call = |body: &str| format!("module \"net\" {{\n  {body}\n}}\n");
    let found = |text: String| {
        let text = text + blocks;
        let now = Fixture::new(&[("main.tf", &text.replace('|', ""))]).now();
        let used = uses_of(&now, "main.tf", &text.replace('|', ""), "\"box\" \"|west", Purpose::Read);
        (ask(&now, "main.tf", &text.replace('|', ""), text.lines().find(|line| line.contains('|')).unwrap()).join(""), used)
    };
    let others = [
        inside("provider = box.|west"),
        call("providers = { box = box.|west }"),
        call("providers = { box.|west = box }"),
        "import {\n  to = box_thing.b\n  id = 1\n  provider = box.|west\n}\n".to_string(),
        "check \"c\" {\n  data \"box_thing\" \"d\" {\n    provider = box.|west\n  }\n}\n".to_string(),
        "terraform {\n  required_providers {\n    box = { configuration_aliases = [box.|west] }\n  }\n}\n".to_string(),
        inside("lifecycle {\n    ignore_changes = [box.|west]\n  }"),
    ];
    for text in others {
        assert_eq!(found(text.clone()), ("NotAReference".to_string(), Vec::new()), "{text}");
    }
    let uses = [
        inside("input = box.|west"),
        // A block that the provider declares can have an argument with such a name.
        inside("part {\n    provider = box.|west\n  }"),
        inside("part {\n    ignore_changes = [box.|west]\n  }"),
        inside("lifecycle {\n    replace_triggered_by = [box.|west.id]\n  }"),
        inside("lifecycle {\n    precondition {\n      condition = box.|west.id\n    }\n  }"),
        call("provider = box.|west"),
        inside("depends_on = [\"box.|west\"]"),
        inside("depends_on = [\"box.|west[0]\"]"),
        inside("depends_on = [\"box.|west[\\\"a.b\\\"]\"]"),
        inside("depends_on = [\"resource.box.|west[0]\"]"),
    ];
    for text in uses {
        let (meant, used) = found(text.clone());
        assert!(meant.ends_with(" west") && used.len() == 1, "{text} {meant} {used:?}");
    }
    let (_, used) = found(inside("provider = box.|by[var.west]"));
    assert_eq!(used, [""; 0]);
}

/// Only a `check` sees the data sources in it, and no two of a module can have one name.
#[test]
fn a_data_source_in_a_check_takes_its_name_from_the_module() {
    let check = |name: &str, data: &str| format!("check \"{name}\" {{\n  data \"box_thing\" \"{data}\" {{}}\n}}\n");
    let main = format!("data \"box_thing\" \"far\" {{}}\ndata \"box_other\" \"other\" {{}}\n{}", check("one", "near"));
    let more = check("two", "third");
    let files = [("main.tf", &main[..]), ("more.tf", &more), ("box/box.tf", "data \"box_thing\" \"away\" {}\n")];
    let now = Fixture::new(&files).now();
    for (quote, taken) in [("\"|far", ["near", "third"]), ("\"|near", ["far", "third"])] {
        let kinds = |name: &str| {
            let found = rename_references(&now, declared_in(&now, "main.tf", &main, quote), name, 1);
            found.obstacles.iter().map(|doubt| doubt.kind).collect::<Vec<_>>()
        };
        assert!(taken.iter().all(|name| kinds(name).contains(&DoubtKind::Taken)), "{quote}");
        assert!(["other", "away", "free"].iter().all(|name| kinds(name).is_empty()), "{quote}");
    }
}

#[test]
fn a_comment_above_a_block_says_what_it_is() {
    let text = "# The license.\n\nlocals {\n  one = 1\n  # Two\n  # lines.\n  two = 2 # behind it\n  three = 3\n}\n/* A box. */\n\
                resource \"box\" \"a\" {}\n// Where.\nvariable \"zone\" {}\noutput \"none\" {}\n";
    let (facts, _) = lower(Language::Terraform, "main.tf", text, None);
    let docs = facts.decls.iter().filter_map(|(_, decl)| Some((facts.text(decl.name), decl.doc.as_deref()?)));
    assert_eq!(docs.collect::<Vec<_>>(), [("two", "Two\nlines."), ("a", "A box."), ("zone", "Where.")]);
}
