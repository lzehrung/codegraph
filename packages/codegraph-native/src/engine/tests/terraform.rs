//! Terraform in the engine.

use super::support::{ask, declared_in, describe, everything, file_id, uses_of, Fixture};
use crate::engine::answers::{rename_references, DoubtKind, Purpose};
use crate::engine::facts::terraform::ANY_VARIABLE;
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
            ("  |size   = 1", "Unresolved(UnknownReceiver)"),
            ("  |size   = 2", "Unresolved(UnknownReceiver)"),
            ("module.away.|size", "External"),
            ("module.lost.|size", "Unresolved(UnknownReceiver)"),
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
        assert_eq!(found(root), "Unresolved(Unsupported)", "{root}");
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
        ("box/more.tf", None, "Unresolved(UnknownReceiver)"),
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
