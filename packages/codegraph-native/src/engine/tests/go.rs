use super::support::{ask, everything, file_id, uses_of, Fixture};
use crate::engine::answers::{graph, EdgeLabel, Extent, Purpose};
use crate::engine::facts::{DeclKind, Flags};

const MODULE: &str = "module example.com/app\n\ngo 1.22\n";

#[test]
fn a_relative_import_cannot_look_in_vendor() {
    let user = "package main\nimport \"./kit\"\nfunc use() { kit.Run() }\n";
    let kit = "package kit\nfunc Run() {}\n";
    let mut project = Fixture::new(&[("go.mod", MODULE), ("main.go", user), ("vendor/kit/kit.go", kit)]);
    assert_eq!(ask(&project.now(), "main.go", user, "kit.|Run"), ["Unresolved(UnknownReceiver)"]);
    let local = project.edit("kit/kit.go", Some(kit));
    assert_eq!(ask(&local, "main.go", user, "kit.|Run"), ["kit/kit.go:2:6 Run"]);
    assert_eq!(everything(&local), everything(&project.fresh()));
    let removed = project.edit("kit/kit.go", None);
    assert_eq!(ask(&removed, "main.go", user, "kit.|Run"), ["Unresolved(UnknownReceiver)"]);
}

/// A use has one result. Where the language builds a project in several ways, it is what the name means in each.
#[test]
fn a_name_means_one_declaration_in_each_build() {
    let one = "//go:build fast\n\npackage kit\n\ntype Coder interface{ Code() int }\n\nvar Main Coder = nil\n\nfunc Open() *File { return nil }\n\ntype File struct{ Name string }\n";
    let other = "//go:build !fast\n\npackage kit\n\ntype plain struct{}\n\nfunc (plain) Code() int { return 1 }\n\nvar Main = plain{}\n\nfunc Open() *File { return nil }\n\ntype File struct{ Name string }\n";
    let user = "package kit\n\nfunc use() {\n\tMain.Code()\n\tOpen().Name = File{Name: \"\"}.Name\n}\n";
    let now = Fixture::new(&[("fast.go", one), ("plain.go", other), ("use.go", user)]).now();
    let at = |quote: &str| ask(&now, "use.go", user, quote);
    assert_eq!(at("|Main"), ["plain.go:9:5 Main + fast.go:7:5 Main"]);
    assert_eq!(at("Main.|Code"), ["plain.go:7:14 Code + fast.go:5:23 Code"]);
    assert_eq!(at("Open().|Name"), ["plain.go:13:19 Name + fast.go:11:19 Name"]);
    assert_eq!(at("|Name: "), ["plain.go:13:19 Name + fast.go:11:19 Name"]);
    // Every use belongs to both, so asking for one name lists the uses in all builds.
    for (path, text, twin) in
        [("fast.go", one, "Linked plain.go:13:19 Name"), ("plain.go", other, "Linked fast.go:11:19 Name")]
    {
        let uses = uses_of(&now, path, text, "|Name string", Purpose::Rename);
        assert_eq!(uses, ["use.go:5:9 Name", "use.go:5:21 Name", "use.go:5:31 Name", twin]);
    }
    assert_eq!(uses_of(&now, "fast.go", one, "|Code()", Purpose::Read), ["use.go:4:7 Code"]);
}

/// Of several builds, a reader is shown the one that nobody has to ask for.
#[test]
fn the_build_without_options_comes_first() {
    let user = "package kit\n\nvar _ = Open()\n";
    let variant = |tag: &str| format!("//go:build {tag}\n\npackage kit\n\nfunc Open() int {{ return 1 }}\n");
    let shown = |first: &str, second: &str| {
        let files = [("a.go", &*variant(first)), ("b.go", &*variant(second)), ("use.go", user)];
        ask(&Fixture::new(&files).now(), "use.go", user, "|Open").join(" ")
    };
    let (one, other) = ("a.go:5:6 Open", "b.go:5:6 Open");
    for (first, second, expected) in [
        ("fast", "!fast", [other, one]),
        ("!fast", "fast", [one, other]),
        ("(go1.99)", "(!go1.99)", [other, one]),
        // Everybody has this release.
        ("!go1.18", "go1.18", [other, one]),
        // No release lacks what an earlier one has.
        ("go1.99", "!go1.98", [other, one]),
        // Nobody knows the platform.
        ("windows", "!windows", [one, other]),
        ("sonic && (linux || windows)", "!json && !(sonic && (linux || windows))", [other, one]),
        // Every platform has the second one, unless somebody asks for the first.
        ("windows && !slow", "!fast", [other, one]),
        // No platform has the first one by itself, and one has the other.
        ("go1.99", "!go1.99 && windows", [other, one]),
    ] {
        assert_eq!(shown(first, second), expected.join(" + "), "{first} and {second}");
    }
    let undecided = format!("one of {one} + {other}");
    // Nobody makes a build with two of them, or with none.
    assert_eq!(shown("fast", "slow"), format!("{one} + {other}"));
    assert_eq!(shown("go1.98", "!go1.99"), format!("{other} + {one}"));
    assert_eq!(shown("fast", "fast"), undecided);
    assert_eq!(shown("a b", "!fast"), undecided);
    // The old form of a constraint counts only where the new one is missing.
    let both = variant("!fast\n// +build !fast");
    let files = [("a.go", &*variant("fast")), ("b.go", &*both), ("use.go", user)];
    assert_eq!(ask(&Fixture::new(&files).now(), "use.go", user, "|Open"), ["b.go:6:6 Open + a.go:5:6 Open"]);
}

/// `type Analyzer = analysis.Analyzer` in one build and a struct in the other: keys, members and results follow both.
#[test]
fn members_of_a_type_that_is_another_one_in_each_build() {
    let own = "//go:build !go1.99\n\npackage tags\n\ntype Analyzer struct{ Mode int }\n\nfunc (Analyzer) Run() Analyzer { return Analyzer{} }\n\ntype List []Analyzer\n";
    let alias = |path: &str| {
        format!("//go:build go1.99\n\npackage tags\n\nimport \"{path}\"\n\ntype Analyzer = analysis.Analyzer\n\ntype List = []Analyzer\n")
    };
    let analysis =
        "package analysis\n\ntype Analyzer struct{ Mode int }\n\nfunc (Analyzer) Run() Analyzer { return Analyzer{} }\n";
    let user = "package use\n\nimport \"example.com/app/tags\"\n\nvar A = tags.Analyzer{Mode: 1}\n\nvar B = A.Run().Mode\n\nvar C = tags.List{{Mode: 2}}\n";
    let project = |alias: &str| {
        Fixture::new(&[
            ("go.mod", MODULE),
            ("analysis/a.go", analysis),
            ("tags/a_new.go", alias),
            ("tags/b_old.go", own),
            ("use/use.go", user),
        ])
        .now()
    };
    let now = project(&alias("example.com/app/analysis"));
    let modes = "tags/b_old.go:5:23 Mode + analysis/a.go:3:23 Mode";
    for quote in ["|Mode: 1", "Run().|Mode", "|Mode: 2"] {
        assert_eq!(ask(&now, "use/use.go", user, quote), [modes], "{quote}");
    }
    assert_eq!(ask(&now, "use/use.go", user, "A.|Run"), ["tags/b_old.go:7:17 Run + analysis/a.go:5:17 Run"]);
    // A new name for one of them would take it from the other build.
    let read = ["use/use.go:5:23 Mode", "use/use.go:7:17 Mode", "use/use.go:9:20 Mode"];
    assert_eq!(uses_of(&now, "analysis/a.go", analysis, "|Mode int", Purpose::Read), read);
    let shared = read.map(|at| format!("SharedToken {at}"));
    assert_eq!(uses_of(&now, "tags/b_old.go", own, "|Mode int", Purpose::Rename)[3..], shared);
    // The other build has the type of another module.
    let now = project(&alias("example.com/other/analysis"));
    assert_eq!(ask(&now, "use/use.go", user, "|Mode: 1"), ["tags/b_old.go:5:23 Mode + External"]);
    assert_eq!(uses_of(&now, "tags/b_old.go", own, "|Mode int", Purpose::Read), read);
    assert_eq!(uses_of(&now, "tags/b_old.go", own, "|Mode int", Purpose::Rename)[3..], shared);
    assert_eq!(uses_of(&now, "analysis/a.go", analysis, "|Mode int", Purpose::Read), [""; 0]);
}

/// `Box[Row]` hands out rows: what a member is written with stands for the arguments of its receiver.
#[test]
fn members_of_a_generic_type_have_the_types_of_its_arguments() {
    let kit = "package kit

type Keyed[K comparable, V any] map[K]V

type Box[T any] struct {
	Value T
	many  []T
}

func (b *Box[Q]) Get() (Q, bool) { return b.Value, true }

func (b *Box[Q]) All() []Q { return b.many }

func Make[S, T any]() *Box[T] { return nil }

type Outer struct{ Box[int] }

type Pair[T any] struct{ Box[int] }

func (b *Box[Q]) Of(q Q) { q.ID() }
";
    let main = "package main

import \"example.com/app/kit\"

type Row struct{ ID int }

type Col struct{ ID int }

var M = kit.Keyed[Row, *Col]{{ID: 1}: {ID: 2}}

func use(b kit.Box[Row], o kit.Outer, p kit.Pair[Row]) {
	_ = b.Value.ID + 1
	r, _ := b.Get()
	_ = r.ID
	_ = b.All()[0].ID
	_ = kit.Make[Row, Col]().Value.ID + 2
	_ = M[Row{}].ID
	_ = o.Value.ID + 3
	_ = p.Value.ID + 4
}
";
    let now = Fixture::new(&[("go.mod", MODULE), ("kit/kit.go", kit), ("main.go", main)]).now();
    let (row, col, open) = ("main.go:5:18 ID", "main.go:7:18 ID", "Unresolved(UnknownReceiver)");
    for (quote, expected) in [
        ("|ID: 1", row),
        ("|ID: 2", col),
        ("Value.|ID + 1", row),
        ("r.|ID", row),
        ("[0].|ID", row),
        ("Value.|ID + 2", col),
        ("Row{}].|ID", col),
        // Nobody works out what a promoted member is written with.
        ("Value.|ID + 3", open),
        ("Value.|ID + 4", open),
    ] {
        assert_eq!(ask(&now, "main.go", main, quote), [expected], "{quote}");
    }
    assert_eq!(ask(&now, "main.go", main, "b.|Get"), ["kit/kit.go:10:18 Get"]);
    assert_eq!(ask(&now, "kit/kit.go", kit, "q.|ID"), [open]);
}

#[test]
fn receiver_neighbours_leave_the_ordinary_call_and_its_result_alone() {
    for receiver in ["Box[T]", "b Box[T]"] {
        let text = format!("package kit\ntype Row struct{{ ID int }}\ntype Box[T any] struct{{}}\nfunc ({receiver}) Before() {{}}\nfunc New() Row {{ return Row{{}} }}\nfunc ({receiver}) After() {{}}\nfunc use() int {{ return New().ID }}\n");
        let g = Fixture::new(&[("kit.go", &text)]).now();
        assert_eq!(ask(&g, "kit.go", &text, "return |New"), ["kit.go:5:6 New"]);
        assert_eq!(ask(&g, "kit.go", &text, "New().|ID"), ["kit.go:2:18 ID"]);
    }
}

#[test]
fn a_method_receiver_parameter_inherits_its_types_constraint() {
    let types = "package kit\n\ntype First interface{ Other() int }\ntype Old interface{ Hello() int }\ntype New interface{ Hello() int }\ntype Box[A First, T Old] struct{}\n";
    let methods = "package kit\n\ntype Q struct{}\nfunc (Q) Hello() int { return 0 }\nfunc (*Box[_, Q]) Get(x Q) int { return x.Hello() }\n";
    let mut project = Fixture::new(&[("types.go", types), ("methods.go", methods)]);
    let answer = |now: &_| ask(now, "methods.go", methods, "x.|Hello");
    assert_eq!(answer(&project.now()), ["types.go:4:21 Hello"]);

    let edited = types.replace("T Old", "T New");
    let updated = project.edit("types.go", Some(&edited));
    assert_eq!(answer(&updated), ["types.go:5:21 Hello"]);
    assert_eq!(answer(&updated), answer(&project.fresh()));
}

/// The type of another module may be a struct, whose fields are none of ours, or a map, whose keys are expressions.
#[test]
fn a_key_of_an_outside_type_is_at_most_the_name_in_scope() {
    let user = "package use\n\nimport \"example.com/other/kit\"\n\nvar Label = 1\n\nvar A = kit.Row{Label: 1, Size: 2}\n\nfunc f(Size int) { _ = kit.Row{Size: Size} }\n";
    let own = "package own\n\ntype Row struct{ Label, Size int }\n";
    let now = Fixture::new(&[("go.mod", MODULE), ("own/own.go", own), ("use/use.go", user)]).now();
    assert_eq!(ask(&now, "use/use.go", user, "|Label: 1"), ["one of use/use.go:5:5 Label"]);
    assert_eq!(ask(&now, "use/use.go", user, "|Size: 2"), ["External"]);
    assert_eq!(ask(&now, "use/use.go", user, "|Size: Size"), ["Ambiguous(KeyOrName)"]);
    let doubt = ["OpenUse(KeyOrName) use/use.go:7:17 Label"];
    assert_eq!(uses_of(&now, "use/use.go", user, "|Label = 1", Purpose::Read), doubt);
    assert_eq!(uses_of(&now, "own/own.go", own, "|Label", Purpose::Rename), [""; 0]);
}

#[test]
fn literal_keys_do_not_follow_embedded_pointers_or_methods() {
    let source = "package kit

type Base struct{ Value int }
func (Base) Run() {}
type Direct struct{ Base }
type Pointer struct{ *Base }
var _ = Direct{Value: 1}
var _ = Pointer{Value: 2}
var _ = Pointer{Base: nil}
var _ = Direct{Run: 4}
func use(p Pointer) int { p.Run(); return p.Value }
type Other struct{ Value int }
type Both struct{ *Base; Other }
var _ = Both{Value: 5}
";
    let now = Fixture::new(&[("kit.go", source)]).now();
    let at = |quote: &str| ask(&now, "kit.go", source, quote).join(" ");
    assert_eq!(at("Direct{|Value: 1}"), "kit.go:3:19 Value");
    assert_eq!(at("Pointer{|Base: nil}"), "kit.go:6:23 Base");
    assert_eq!(at("p.|Value"), "kit.go:3:19 Value");
    assert_eq!(at("p.|Run"), "kit.go:4:13 Run");
    assert_eq!(at("Pointer{|Value: 2}"), "Unresolved(NoSuchMember)");
    assert_eq!(at("Direct{|Run: 4}"), "Unresolved(NoSuchMember)");
    assert_eq!(at("Both{|Value: 5}"), "Ambiguous(SeveralMembers)");
}

/// Every platform that has the use has one of the declarations, and nothing else with their name is one of them.
#[test]
fn a_name_for_each_platform_leaves_all_lists_complete() {
    let variant = "package tags\n\ntype Analyzer struct{}\n";
    let other = "package other\n\ntype Analyzer struct{}\n";
    let user = "package use\n\nimport \"example.com/app/tags\"\n\nvar A tags.Analyzer\n";
    let now = Fixture::new(&[
        ("go.mod", MODULE),
        ("other/o.go", other),
        ("tags/t_linux.go", variant),
        ("tags/t_windows.go", variant),
        ("use/use.go", user),
    ])
    .now();
    let variants = "tags/t_linux.go:3:6 Analyzer + tags/t_windows.go:3:6 Analyzer";
    assert_eq!(ask(&now, "use/use.go", user, "tags.|Analyzer"), [variants]);
    assert_eq!(uses_of(&now, "other/o.go", other, "|Analyzer", Purpose::Rename), [""; 0]);
    let own = |purpose| uses_of(&now, "tags/t_linux.go", variant, "|Analyzer", purpose);
    assert_eq!(own(Purpose::Read), ["use/use.go:5:12 Analyzer"]);
    // A new name for one of them would take it from the other platform.
    assert_eq!(own(Purpose::Rename), ["use/use.go:5:12 Analyzer", "SharedToken use/use.go:5:12 Analyzer"]);
}

#[test]
fn a_duplicate_name_does_not_have_a_complete_reference_list() {
    let first = "package kit\n\nfunc Run() {}\n";
    let rival = "//go:build extra\n\npackage kit\n\nfunc Run() {}\n";
    let mut project = Fixture::new(&[("first.go", first), ("rival.go", rival), ("other/decoy.go", first)]);
    let read = |now: &_| uses_of(now, "first.go", first, "|Run", Purpose::Read);
    assert_eq!(read(&project.now()), ["Linked rival.go:5:6 Run"]);
    let repaired = project.edit("rival.go", Some(&rival.replace("Run", "Check")));
    assert!(read(&repaired).is_empty());
    assert_eq!(read(&repaired), read(&project.fresh()));
}

/// What a function does with other declarations: a value of a generic type, a function in a field, a name of a dot import.
#[test]
fn the_graph_follows_generic_types_fields_and_dot_imports() {
    let kit = "package kit\n\ntype Box[T any] struct{ Run func() T }\n\ntype Outer struct{ Box[int] }\n";
    let main = "package main\n\nimport . \"example.com/app/kit\"\n\nfunc use(outer Outer) {\n\t_ = Box[int]{}\n\touter.Run()\n}\n";
    let now = Fixture::new(&[("go.mod", MODULE), ("kit/kit.go", kit), ("main.go", main)]).now();
    let labels = [" Calls ", " Instantiates ", " Uses ", " Implements "];
    let edges = everything(&now).into_iter().filter(|line| labels.iter().any(|label| line.contains(label)));
    let expected = [
        "kit/kit.go:5:6 Outer Implements kit/kit.go:3:6 Box",
        "main.go:5:6 use Uses kit/kit.go:5:6 Outer",
        "main.go:5:6 use Instantiates kit/kit.go:3:6 Box",
        "main.go:5:6 use Uses kit/kit.go:3:6 Box",
        "main.go:5:6 use Calls kit/kit.go:3:25 Run",
    ];
    assert_eq!(edges.collect::<Vec<_>>(), expected);
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let embeds = graph.edges.iter().find(|edge| edge.label == EdgeLabel::Implements).and_then(|edge| edge.site);
    let at = embeds.map(|site| &kit[site.start as usize..site.end as usize]);
    assert_eq!(at, Some("Box"), "without the arguments");
}

/// `Type(value)` is written like a call and runs nothing.
#[test]
fn a_conversion_is_a_use_of_the_type_and_no_call() {
    let kit = "package kit\n\ntype View struct{}\n\ntype Handler func() View\n\ntype Box[T any] struct{}\n\nfunc Pass[T any](v T) T { return v }\n";
    let main = "package main\n\nimport \"example.com/app/kit\"\n\ntype row struct{}\n\nfunc run(r row, h kit.Handler) {\n\t_ = kit.View(r)\n\t_ = (*row)(nil)\n\t_ = row(r)\n\tkit.Handler(h)()\n\th()\n\t_ = kit.Box[int](r)\n\t_ = kit.Pass[int](1)\n}\n\nvar last = kit.View(row{})\n";
    let now = Fixture::new(&[("go.mod", MODULE), ("kit/kit.go", kit), ("main.go", main)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let called = graph.edges.iter().filter(|edge| edge.label == EdgeLabel::Calls).map(|edge| edge.to);
    let called = called.chain(graph.outer_calls.iter().map(|call| call.to)).filter_map(|to| to.get(&now));
    let kinds: Vec<_> = called.map(|decl| decl.kind).collect();
    assert_eq!(kinds, [DeclKind::Variable, DeclKind::Function], "the parameter and the generic function");
    let uses = uses_of(&now, "kit/kit.go", kit, "|View struct", Purpose::Read);
    assert_eq!(uses, ["kit/kit.go:5:21 View", "main.go:8:10 View", "main.go:17:16 View"]);
    // The brackets say which type the function gives back.
    let made = "package kit\n\ntype Row struct{ Name string }\n\nfunc Make[T any](v any) *T { return nil }\n\nvar name = Make[Row](nil).Name\n";
    let now = Fixture::new(&[("go.mod", MODULE), ("made.go", made)]).now();
    assert_eq!(ask(&now, "made.go", made, "(nil).|Name"), ["made.go:3:18 Name"]);
}

/// A blank function is checked like any other and declares nothing. A receiver only repeats the parameters of its type.
#[test]
fn blank_functions_and_receivers_declare_nothing_that_others_see() {
    let text = "package p\n\nfunc _() { helper() }\n\nfunc helper() {}\n\ntype Box[T any] struct{ value T }\n\nfunc (b *Box[Q]) _() { helper() }\n\nfunc (b *Box[Q]) Get() Q { return Q(b.value) }\n";
    let now = Fixture::new(&[("p.go", text)]).now();
    assert_eq!(ask(&now, "p.go", text, "func |_()"), ["NotAReference"]);
    assert_eq!(ask(&now, "p.go", text, ") |_()"), ["NotAReference"]);
    assert_eq!(uses_of(&now, "p.go", text, "|helper() {}", Purpose::Rename), ["p.go:3:12 helper", "p.go:9:24 helper"]);
    assert_eq!(ask(&now, "p.go", text, "|Q(b.value)"), ["p.go:11:14 Q"]);
    let facts = now.facts(file_id(&now, "p.go")).unwrap();
    let listed = facts.decls.iter().filter(|(_, decl)| !decl.flags.has(Flags::UNLISTED));
    let listed: Vec<_> = listed.map(|(_, decl)| facts.text(decl.name)).collect();
    assert_eq!(listed, ["helper", "Box", "T", "value", "b", "b", "Get"]);
    // The compiler checks their references, but a blank function never runs.
    let graph: Vec<_> =
        everything(&now).into_iter().filter(|line| line.contains("Calls") || line.contains(" calls ")).collect();
    assert!(graph.is_empty());
}

#[test]
fn a_call_result_cannot_type_an_assignment_with_the_wrong_arity() {
    let source = "package p\ntype Box struct{}\nfunc (Box) Read() {}\nfunc make() (Box, int, error) { return Box{}, 0, nil }\nfunc f() { a, _, _ := make(); a.Read(); b, _ := make(); b.Read() }\n";
    let now = Fixture::new(&[("p.go", source)]).now();
    assert_eq!(ask(&now, "p.go", source, "a.|Read"), ["p.go:3:12 Read"]);
    assert_eq!(ask(&now, "p.go", source, "b.|Read"), ["Unresolved(UnknownReceiver)"]);
}

/// What the nearer type has depends on the build, so a member that is further away does not have to be the one.
#[test]
fn an_embedded_type_that_is_another_one_in_each_build_can_hide_a_member() {
    let job = "package kit\n\ntype Job struct {\n\tImpl\n\tbase\n}\n\ntype base struct{ deep }\n\ntype deep struct{}\n\nfunc (deep) Run() {}\n\nfunc use(j Job) { j.Run() }\n";
    let variant = |tag: &str, name: &str| {
        format!("//go:build {tag}\n\npackage kit\n\ntype Impl = {name}\n\ntype {name} struct{{}}\n\nfunc ({name}) Run() {{}}\n")
    };
    let now = Fixture::new(&[("job.go", job), ("a.go", &variant("fast", "one")), ("b.go", &variant("!fast", "two"))]);
    assert_eq!(ask(&now.now(), "job.go", job, "j.|Run"), ["Unresolved(MayBeHidden)"]);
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

/// `len` means the declaration in some builds and the language's own function in the others, so neither is the answer, and
/// a new name for the declaration would leave the call behind in one of them.
#[test]
fn a_name_that_only_some_builds_declare_has_no_certain_target() {
    let user = "package p\n\nfunc Count(ids []int) int { return len(ids) }\n";
    let own = "package p\n\nfunc len(ids []int) int { return 3 }\n";
    let tagged = |tag: &str, text: &str| format!("//go:build {tag}\n\n{text}");
    let open = "OpenUse(BuildVariants)";
    for (path, conditional, using) in [
        ("len_windows.go", own.to_string(), user.to_string()),
        ("len.go", tagged("slow", own), user.to_string()),
        ("len.go", tagged("slow", own), tagged("!slow || !bench", user)),
        ("len_test.go", own.to_string(), user.to_string()),
    ] {
        let now = Fixture::new(&[("use.go", &using), (path, &conditional)]).now();
        assert_eq!(ask(&now, "use.go", &using, "|len(ids)"), ["Ambiguous(BuildVariants)"], "{path}");
        let uses = uses_of(&now, path, &conditional, "|len", Purpose::Read);
        assert!(uses.len() == 1 && uses[0].starts_with(open), "{path} {uses:?}");
    }
    // No build has both files.
    for conditional in [tagged("slow", own), tagged("slow || bench", own)] {
        let using = tagged("!slow && !bench", user);
        let now = Fixture::new(&[("use.go", &using), ("len.go", &conditional)]).now();
        assert_eq!(ask(&now, "use.go", &using, "|len(ids)"), ["External"]);
        assert_eq!(uses_of(&now, "len.go", &conditional, "|len", Purpose::Read), [""; 0]);
    }
    // Every build with the file of the call has the declaration.
    for (path, using, declaring, conditional) in [
        ("use_windows_amd64.go", user.to_string(), "len_windows.go", own.to_string()),
        ("use_windows.go", user.to_string(), "len.go", tagged("windows", own)),
        ("use.go", tagged("a || b", user), "len.go", tagged("a || b", own)),
        ("use_test.go", user.to_string(), "len_test.go", own.to_string()),
        ("use_test.go", user.to_string(), "len.go", own.to_string()),
    ] {
        let now = Fixture::new(&[(path, &using), (declaring, &conditional)]).now();
        let line = if conditional.starts_with("//") { 5 } else { 3 };
        assert_eq!(ask(&now, path, &using, "|len(ids)"), [format!("{declaring}:{line}:6 len")], "{path}");
        let uses = uses_of(&now, declaring, &conditional, "|len", Purpose::Rename);
        assert!(uses.len() == 1 && uses[0].starts_with(path), "{path} {uses:?}");
    }
}

/// Declarations for two platforms have nothing to do with each other, unlike those for a tag and its opposite.
#[test]
fn a_declaration_for_another_platform_is_no_twin() {
    let text = "package p\n\nfunc open() {}\n\nfunc use() { open() }\n";
    let now = Fixture::new(&[("open_linux.go", text), ("open_windows.go", text)]).now();
    assert_eq!(uses_of(&now, "open_linux.go", text, "|open() {}", Purpose::Rename), ["open_linux.go:5:14 open"]);
}

/// A program that compiles in a build declares every name there. So a name that nothing else could mean is certain.
#[test]
fn a_name_that_nothing_else_could_mean_is_certain_in_every_build() {
    let kit = "//go:build !tiny\n\npackage kit\n\ntype Coder struct{ Size int }\n\nfunc (Coder) Code() {}\n\nvar Main = Coder{}\n";
    let main =
        "package main\n\nimport \"example.com/app/kit\"\n\nfunc main() {\n\tkit.Main.Code()\n\t_ = kit.Main.Size\n}\n";
    let mut project = Fixture::new(&[("go.mod", MODULE), ("kit/kit.go", kit), ("main.go", main)]);
    let shown = |now: &_| {
        ["kit.|Main.Code", "Main.|Code", "Main.|Size"].map(|quote| ask(now, "main.go", main, quote).join(" "))
    };
    let certain = ["kit/kit.go:9:5 Main", "kit/kit.go:7:14 Code", "kit/kit.go:5:20 Size"];
    assert_eq!(shown(&project.now()), certain);
    // Another file could declare the name for the other builds.
    let inside = "package kit\n\nvar _ = Main\n";
    project.edit("kit/use.go", Some(inside));
    let in_kit = |now: &_| ask(now, "kit/use.go", inside, "|Main").join(" ");
    assert_eq!(in_kit(&project.now()), certain[0]);
    let damaged = project.edit("kit/tiny.go", Some("package kit\n\nfunc broken( {\n"));
    let open = format!("{} + Ambiguous(BuildVariants)", certain[0]);
    assert_eq!([shown(&damaged)[0].clone(), in_kit(&damaged)], [open.clone(), open]);
    // The type is another one there, which gets both from what it embeds.
    let other = "//go:build tiny\n\npackage kit\n\ntype Coder struct{ base }\n\ntype base struct{ Size int }\n\nfunc (base) Code() {}\n\nvar Main = Coder{}\n";
    let twins = project.edit("kit/tiny.go", Some(other));
    let promoted = ["kit/tiny.go:9:13 Code", "kit/tiny.go:7:19 Size"];
    let own = [1, 2].map(|at| format!("{} + {}", certain[at], promoted[at - 1]));
    assert_eq!(shown(&twins)[1..], own);
    // A type is there with everything that its own declaration brings along, also from what it embeds.
    let coder = "//go:build !tiny\n\npackage kit\n\ntype Sized interface{ Size() }\n\ntype Coder interface {\n\tSized\n\tCode()\n}\n\nvar Main Coder\n";
    let mut project = Fixture::new(&[("go.mod", MODULE), ("kit/kit.go", coder), ("main.go", main)]);
    assert_eq!(shown(&project.now()), ["kit/kit.go:12:5 Main", "kit/kit.go:9:2 Code", "kit/kit.go:5:23 Size"]);
    // A build where it has nothing of that does not compile, so nobody makes one.
    let other = "//go:build tiny\n\npackage kit\n\ntype Coder struct{}\n\nvar Main = &Coder{}\n";
    let whole = ["kit/kit.go:9:2 Code", "kit/kit.go:5:23 Size"];
    assert_eq!(shown(&project.edit("kit/tiny.go", Some(other)))[1..], whole);
    // Nobody knows what a method is called that comes from a file with a mistake.
    let other = "//go:build tiny\n\npackage kit\n\ntype Coder struct{ missing }\n\nvar Main = &Coder{}\n";
    let open = whole.map(|each| format!("{each} + Unresolved(UnknownReceiver)"));
    assert_eq!(shown(&project.edit("kit/tiny.go", Some(other)))[1..], open);
    // Nor is a method certain that only one platform adds to a type of every build, if the type embeds another one.
    let file = "package kit\n\ntype base struct{}\n\nfunc (base) Close() {}\n\ntype File struct{ base }\n\nfunc use(f File) { f.Close() }\n";
    let windows = "package kit\n\nfunc (File) Close() {}\n";
    let close = |file: &str, other: &str| {
        let files = [("file.go", file), ("file_windows.go", windows), ("other.go", other)];
        ask(&Fixture::new(&files).now(), "file.go", file, "f.|Close").join(" ")
    };
    let alone = file.replace("struct{ base }", "struct{}");
    assert_eq!(close(file, "package kit\n"), "Ambiguous(BuildVariants)");
    assert_eq!(close(&alone, "package kit\n"), "file_windows.go:3:13 Close");
    assert_eq!(close(&alone, "package kit\n\nfunc broken( {\n"), "Ambiguous(BuildVariants)");
    // Nor is a name that a dot import could bring along, or that one brings along in some builds.
    let own = ("open_windows.go", "package kit\n\nfunc Open() {}\n", "example.com/other/dsl");
    let imported = ("dsl/open_windows.go", "package dsl\n\nfunc Open() {}\n", "example.com/app/dsl");
    for (path, text, from) in [own, imported] {
        let user = format!("package kit\n\nimport . \"{from}\"\n\nfunc use() {{ Open() }}\n");
        let now = Fixture::new(&[("go.mod", MODULE), ("use.go", &user), (path, text)]).now();
        assert_eq!(ask(&now, "use.go", &user, "|Open()"), ["Ambiguous(BuildVariants)"], "{path}");
    }
    // Production code does not get its names from the tests, and nobody else declares this one.
    let user = "package kit\n\nfunc use() { helper() }\n";
    let files = [("use.go", user), ("use_test.go", "package kit\n\nfunc helper() {}\n")];
    assert_eq!(ask(&Fixture::new(&files).now(), "use.go", user, "|helper"), ["one of use_test.go:3:6 helper"]);
}

/// A directory can hold programs of its own beside the package, which only run by themselves.
#[test]
fn files_that_every_build_has_decide_what_an_import_means() {
    let main = "package main\n\nimport kit \"example.com/app/lib\"\n\nfunc main() { kit.F() }\n";
    let program = "//go:build ignore\n\npackage main\n\nfunc F() {}\n\nfunc main() {}\n";
    let target = |files: &[(&str, &str)]| {
        let all: Vec<_> = [("go.mod", MODULE), ("main.go", main)].iter().chain(files).copied().collect();
        ask(&Fixture::new(&all).now(), "main.go", main, "kit.|F").join(" ")
    };
    let library = ("lib/b.go", "package lib\n\nfunc F() {}\n");
    assert_eq!(target(&[("lib/a.go", program), library]), "lib/b.go:3:6 F");
    assert_eq!(target(&[("lib/a.go", program), library, ("lib/c.go", program)]), "lib/b.go:3:6 F");
    // Two packages that nothing sets apart.
    assert_eq!(target(&[("lib/a.go", "package other\n\nfunc F() {}\n"), library]), "Unresolved(UnknownReceiver)");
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
