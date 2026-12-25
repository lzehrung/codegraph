use super::support::{ask, everything, uses_of, Fixture};
use crate::engine::answers::Purpose;

const MODULE: &str = "module example.com/app\n\ngo 1.22\n";

/// A use has one result. Where the language builds a project in several ways, it is what the name means in each.
#[test]
fn a_name_means_one_declaration_in_each_build() {
    let one = "//go:build fast\n\npackage kit\n\ntype Coder interface{ Code() int }\n\nvar Main Coder = nil\n\nfunc Open() *File { return nil }\n\ntype File struct{ Name string }\n";
    let other = "//go:build !fast\n\npackage kit\n\ntype plain struct{}\n\nfunc (plain) Code() int { return 1 }\n\nvar Main = plain{}\n\nfunc Open() *File { return nil }\n\ntype File struct{ Name string }\n";
    let user = "package kit\n\nfunc use() {\n\tMain.Code()\n\tOpen().Name = File{Name: \"\"}.Name\n}\n";
    let now = Fixture::new(&[("fast.go", one), ("plain.go", other), ("use.go", user)]).now();
    let at = |quote: &str| ask(&now, "use.go", user, quote);
    assert_eq!(at("|Main"), ["fast.go:7:5 Main + plain.go:9:5 Main"]);
    assert_eq!(at("Main.|Code"), ["fast.go:5:23 Code + plain.go:7:14 Code"]);
    assert_eq!(at("Open().|Name"), ["fast.go:11:19 Name + plain.go:13:19 Name"]);
    assert_eq!(at("|Name: "), ["fast.go:11:19 Name + plain.go:13:19 Name"]);
    // Every use belongs to both, so asking for one name lists the uses in all builds.
    for (path, text) in [("fast.go", one), ("plain.go", other)] {
        let uses = uses_of(&now, path, text, "|Name string", Purpose::Rename);
        assert_eq!(uses, ["use.go:5:9 Name", "use.go:5:21 Name", "use.go:5:31 Name"]);
    }
    assert_eq!(uses_of(&now, "fast.go", one, "|Code()", Purpose::Read), ["use.go:4:7 Code"]);
}

/// A build that has the file of the use can never have the only declaration of the name.
#[test]
fn a_declaration_of_another_build_is_out_of_reach() {
    let main = "//go:build fast\n\npackage kit\n\nfunc g() { F() }\n";
    let mut project = Fixture::new(&[("main.go", main), ("def.go", "package kit\n\nfunc F() {}\n")]);
    assert_eq!(ask(&project.now(), "main.go", main, "|F()"), ["def.go:3:6 F"]);
    let new = project.edit("def.go", Some("//go:build !fast\n\npackage kit\n\nfunc F() {}\n"));
    assert_eq!(ask(&new, "main.go", main, "|F()"), ["Unresolved(UnknownName)"]);
    let back = project.edit("def.go", Some("//go:build fast\n\npackage kit\n\nfunc F() {}\n"));
    assert_eq!(ask(&back, "main.go", main, "|F()"), ["def.go:5:6 F"]);
}

#[test]
fn an_import_shows_a_file_of_the_package_that_it_means() {
    let main = "package main\n\nimport \"example.com/lib\"\n\nfunc main() { lib.F() }\n";
    let now = Fixture::new(&[
        ("go.mod", "module example.com\n"),
        ("lib/a.go", "//go:build ignore\n\npackage main\n\nfunc main() {}\n"),
        ("lib/b.go", "package lib\n\nfunc F() {}\n"),
        ("lib/c.go", "package lib\n\nfunc G() {}\n"),
        ("main.go", main),
    ])
    .now();
    assert_eq!(ask(&now, "main.go", main, "lib.|F"), ["lib/b.go:3:6 F"]);
    assert!(everything(&now).contains(&"/p/main.go loads [\"/p/lib/b.go\"]".to_string()));
}

/// Only the file itself can explain what a type inside a function embeds.
#[test]
fn a_type_inside_a_function_promotes_members() {
    let main = "package main\n\nfunc f() {\n\ttype inner struct{ ID int }\n\ttype outer struct{ inner }\n\tvar o outer\n\to.ID = 1\n\t_ = struct{ inner }{}.ID\n}\n";
    let now = Fixture::new(&[("main.go", main)]).now();
    assert_eq!(ask(&now, "main.go", main, "o.|ID"), ["main.go:4:21 ID"]);
    assert_eq!(ask(&now, "main.go", main, "{}.|ID"), ["main.go:4:21 ID"]);
}

/// Only a named type at the top of a file is one type for the whole package.
#[test]
fn files_of_a_package_do_not_share_unnamed_or_inner_types() {
    let one = "package p\n\nvar Left struct{ Code int }\n\nvar _ = Right.Code\n\nfunc init() {\n\ttype row struct{ ID int }\n\tvar r row\n\t_ = r.ID\n\tvar deep struct{ in struct{ Low int } }\n\t_ = deep.in.Low\n}\n";
    let other = "package p\n\nvar Right struct{ Code string }\n\nfunc init() {\n\ttype row struct{ ID string }\n\tvar r row\n\t_ = r.ID\n\tvar deep struct{ in struct{ Low string } }\n\t_ = deep.in.Low\n}\n";
    let now = Fixture::new(&[("a.go", one), ("b.go", other)]).now();
    assert_eq!(ask(&now, "a.go", one, "Right.|Code"), ["b.go:3:19 Code"]);
    assert_eq!(ask(&now, "a.go", one, "r.|ID"), ["a.go:8:19 ID"]);
    assert_eq!(ask(&now, "b.go", other, "r.|ID"), ["b.go:6:19 ID"]);
    assert_eq!(ask(&now, "a.go", one, "in.|Low"), ["a.go:11:30 Low"]);
    assert_eq!(ask(&now, "b.go", other, "in.|Low"), ["b.go:9:30 Low"]);
    for (path, text, uses) in [("a.go", one, "a.go:12:14 Low"), ("b.go", other, "b.go:10:14 Low")] {
        assert_eq!(uses_of(&now, path, text, "|Low ", Purpose::Rename), [uses]);
    }
    assert_eq!(uses_of(&now, "a.go", one, "|Code", Purpose::Read), [""; 0]);
}

#[test]
fn resolves_locals_packages_and_members() {
    let store = "package store\n\ntype Item struct{ Name string }\n\ntype base struct{}\n\nfunc (b *base) Close() error { return nil }\n\ntype Store struct {\n\t*base\n\titems map[string]*Item\n}\n\nfunc New() (*Store, error) { return &Store{items: map[string]*Item{}}, nil }\n\nfunc (s *Store) Get(key string) *Item { return s.items[key] }\n";
    let main = "package main\n\nimport \"example.com/app/store\"\n\nfunc compute(n int) int { return n }\n\nfunc main() {\n\tcompute := compute(1)\n\t_ = compute\n\ts, err := store.New()\n\tif err != nil {\n\t\tpanic(err.Error())\n\t}\n\tdefer s.Close()\n\tprintln(s.Get(\"a\").Name)\n}\n";
    let fixture = Fixture::new(&[("go.mod", MODULE), ("main.go", main), ("store/store.go", store)]);
    let now = fixture.now();
    let at = |quote: &str| ask(&now, "main.go", main, quote);
    assert_eq!(at("compute := |compute(1)"), ["main.go:5:6 compute"]);
    assert_eq!(at("_ = |compute"), ["main.go:8:2 compute"]);
    assert_eq!(at("|store.New"), ["package"]);
    assert_eq!(at("store.|New"), ["store/store.go:14:6 New"]);
    assert_eq!(at("s.|Close"), ["store/store.go:7:16 Close"]);
    assert_eq!(at("s.|Get"), ["store/store.go:16:17 Get"]);
    assert_eq!(at(").|Name"), ["store/store.go:3:19 Name"]);
    assert_eq!(at("err.|Error"), ["External"]);
    assert_eq!(ask(&now, "store/store.go", store, "&Store{|items"), ["store/store.go:11:2 items"]);
    assert_eq!(ask(&now, "store/store.go", store, "*|base\n"), ["store/store.go:5:6 base", "store/store.go:10:3 base"]);
    let open: Vec<_> =
        everything(&now).into_iter().filter(|line| line.contains("Unresolved") || line.contains("Ambiguous")).collect();
    assert_eq!(open, Vec::<String>::new());
}

/// Another package cannot use a lower-case name, so whoever tries to means nothing, and the name is in doubt.
#[test]
fn a_lower_case_name_stays_inside_its_package() {
    let util = "package util\n\nfunc hidden() int { return 1 }\n\nfunc Shown() int { return hidden() }\n";
    let main = "package main\n\nimport \"example.com/app/util\"\n\nfunc main() { util.hidden(); util.Shown() }\n";
    let now = Fixture::new(&[("go.mod", MODULE), ("util/util.go", util), ("main.go", main)]).now();
    assert_eq!(ask(&now, "main.go", main, "util.|hidden"), ["Unresolved(NoSuchMember)"]);
    assert_eq!(ask(&now, "main.go", main, "util.|Shown"), ["util/util.go:5:6 Shown"]);
    assert_eq!(ask(&now, "util/util.go", util, "return |hidden"), ["util/util.go:3:6 hidden"]);
}

/// `Table{key: value}` names a field of a struct and an expression in a map, which another file or package decides.
#[test]
fn a_literal_key_can_be_a_name_of_the_function_around_it() {
    let types = "package app\n\ntype Table map[int]int\n\ntype Row struct{ key int }\n";
    let main = "package app

import \"example.com/other/kit\"

func table(key int) Table { return Table{key: 1} }

func row(key int) Row { return Row{key: 1} }

func outside(key int) kit.Any { return kit.Any{key: 1} }
";
    let now = Fixture::new(&[("go.mod", MODULE), ("types.go", types), ("main.go", main)]).now();
    let uses = |quote: &str| uses_of(&now, "main.go", main, quote, Purpose::Rename);
    assert_eq!(uses("table(|key"), ["main.go:5:42 key"]);
    assert_eq!(uses("row(|key"), [""; 0]);
    assert_eq!(uses("outside(|key").len(), 1, "a use or a doubt");
    assert_eq!(ask(&now, "main.go", main, "Row{|key"), ["types.go:5:18 key"]);
}

/// Nobody builds the importer with this module, so the name leads nowhere. It is no outside name either.
#[test]
fn a_module_that_the_workspace_leaves_out_is_not_outside() {
    let main = "package main\n\nimport (\n\t\"example.com/lib/calc\"\n\t\"example.com/library/other\"\n)\n\nfunc main() { calc.Add(); other.Add() }\n";
    let calc = "package calc\n\nfunc Add() {}\n";
    let mut files = vec![
        ("go.work", "go 1.22\n\nuse ./app\n"),
        ("app/go.mod", "module example.com/app\n"),
        ("app/main.go", main),
        ("lib/go.mod", "module example.com/lib\n"),
        ("lib/calc/add.go", calc),
    ];
    let uses = |files: &[(&str, &str)]| {
        uses_of(&Fixture::new(files).now(), "lib/calc/add.go", calc, "func |Add", Purpose::Rename)
    };
    assert_eq!(uses(&files), ["OpenUse(UnknownReceiver) app/main.go:8:20 Add"]);
    files[0].1 = "go 1.22\n\nuse (\n\t./app\n\t./lib\n)\n";
    assert_eq!(uses(&files), ["app/main.go:8:20 Add"]);
}
