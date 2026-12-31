//! What names of variables, types and namespaces mean in C#, and that an update gives what a fresh build gives.

use super::support::{ask, everything, file_id, uses_of, Fixture};
use crate::engine::answers::{dependencies, graph, Declared, EdgeLabel, Extent, Purpose};
use crate::engine::generation::Generation;
use crate::engine::resolve::ImportTarget;

/// Asks what names mean in `a.cs`, beside some other files. Each place is quoted with a `|` in front of its name.
fn check(others: &[(&str, &str)], text: &str, places: &[(&str, &str)]) {
    let files: Vec<_> = others.iter().copied().chain([("a.cs", text)]).collect();
    let now = Fixture::new(&files).now();
    for (quote, expected) in places {
        assert_eq!(ask(&now, "a.cs", text, quote).join(" and "), *expected, "{quote} in\n{text}");
    }
}

#[test]
fn a_variable_belongs_to_the_block_that_declares_it() {
    let text = "class Box {
  int size = 1;
  int Fill(int size, string[] names) {
    int total = size;
    if (size is int whole && whole > 0) { total += whole; }
    foreach (var name in names) { total += name.Length; }
    for (int at = 0; at < 3; at++) total += at;
    for (var at = 9; at > 3; at--) { total -= at; }
    if (!int.TryParse(names[0], out var parsed)) return total;
    total = parsed;
    switch (total) {
      case 1: int one = 1; break;
      case 2: one = 2; break;
    }
    int Twice(int by) => by * total;
    Twice(by: 2);
    var (left, right) = (1, 2);
    (int up, var down) = (left, right);
    Func<int, int> grow = more => more + up + down;
    try { } catch (Exception error) when (error != null) { throw error; }
    var all = from each in names let length = each.Length where length > 1 group each by length into sets select sets;
    again: goto again;
  }
}
";
    check(
        &[],
        text,
        &[
            ("total = |size", "a.cs:3:16 size"),
            ("&& |whole", "a.cs:5:21 whole"),
            ("+= |whole", "a.cs:5:21 whole"),
            ("(|size is", "a.cs:3:16 size"),
            ("in |names) {", "a.cs:3:31 names"),
            ("+= |name.", "a.cs:6:18 name"),
            ("total += |at", "a.cs:7:14 at"),
            ("total -= |at", "a.cs:8:14 at"),
            ("total = |parsed", "a.cs:9:41 parsed"),
            ("case 2: |one", "a.cs:12:19 one"),
            ("=> |by", "a.cs:15:19 by"),
            ("|Twice(by", "a.cs:15:9 Twice"),
            ("(|by: 2", "a.cs:15:19 by"),
            ("(|left, right);\n    Func", "a.cs:17:10 left and NotAReference"),
            ("=> |more", "a.cs:19:27 more"),
            ("+ |up +", "a.cs:18:10 up"),
            ("+ |down;", "a.cs:18:18 down"),
            ("when (|error", "a.cs:20:30 error"),
            ("throw |error", "a.cs:20:30 error"),
            ("let length = |each", "a.cs:21:20 each"),
            ("where |length", "a.cs:21:38 length"),
            ("select |sets", "a.cs:21:102 sets"),
            ("goto |again", "a.cs:22:5 again"),
        ],
    );
}

#[test]
fn a_parameter_of_a_type_is_known_in_its_body() {
    let text = "class Box(int size, Log log) : Base(size) {
  int Size { get; set; } = size;
  int width = size;
  void Fill(int size) { Use(size); }
  void Tell() { log.Write(size); }
}
record Pair(Size Size, int Count) { Pair Grown() => new(new Size(), Count); }
class Size { }
class Set { int Level { get => 1; set { Use(value); } } void Other(int value) { Use(value); } }
";
    check(
        &[],
        text,
        &[
            ("Base(|size", "a.cs:1:15 size"),
            ("= |size;\n  int", "a.cs:1:15 size"),
            ("width = |size", "a.cs:1:15 size"),
            ("{ Use(|size", "a.cs:4:17 size"),
            ("|log.Write", "a.cs:1:25 log"),
            ("Write(|size", "a.cs:1:15 size"),
            // The property has the name of its type, and code makes a type.
            ("Pair(|Size Size", "a.cs:8:7 Size"),
            ("new |Size()", "a.cs:8:7 Size"),
            ("set { Use(|value", "a.cs:9:35 value"),
            ("int value) { Use(|value", "a.cs:9:72 value"),
        ],
    );
}

#[test]
fn a_type_is_looked_for_outwards() {
    let near = ("near.cs", "namespace App.Core; class Box { } class Lid<T> { } class Lid { } enum Kind { One }");
    let around = ("around.cs", "namespace App { class Box { } class Lamp { } }");
    let tools = ("tools.cs", "namespace Tools { public class Saw { public class Tooth { } } class Lamp { } }");
    let top = ("top.cs", "class Box { } class Alone { }");
    let text = "using Tools;
using Hand = Tools.Saw;
using static Tools.Saw;
namespace App.Core;
class User<T> : Base where T : Lamp {
  Box box; Lamp lamp; Saw saw; Hand hand; Tooth tooth; Alone alone; Lid lid; Lid<int> filled; T other;
  global::Box first; App.Box second; Core.Box third; Tools.Lamp far; Saw.Tooth inner; Missing gone;
  object Make() => new Lid<Box>();
  Kind kind = Kind.One;
  class Alone { }
}
";
    check(
        &[near, around, tools, top],
        text,
        &[
            ("using |Tools;", "tools.cs:1:11 Tools"),
            ("Tools.|Saw;", "tools.cs:1:32 Saw"),
            ("T : |Lamp", "around.cs:1:37 Lamp"),
            ("|Box box", "near.cs:1:27 Box"),
            ("|Lamp lamp", "around.cs:1:37 Lamp"),
            ("|Saw saw", "tools.cs:1:32 Saw"),
            ("|Hand hand", "a.cs:2:7 Hand"),
            ("|Tooth tooth", "tools.cs:1:51 Tooth"),
            ("|Alone alone", "a.cs:10:9 Alone"),
            ("|Lid lid", "near.cs:1:58 Lid"),
            ("|Lid<int>", "near.cs:1:41 Lid"),
            ("|T other", "a.cs:5:12 T"),
            ("global::|Box", "top.cs:1:7 Box"),
            ("App.|Box", "around.cs:1:23 Box"),
            ("|Core.Box", "a.cs:4:15 Core"),
            ("Core.|Box", "near.cs:1:27 Box"),
            ("Tools.|Lamp", "tools.cs:1:69 Lamp"),
            ("Saw.|Tooth", "tools.cs:1:51 Tooth"),
            ("|Missing gone", "External"),
            ("new |Lid<Box>", "near.cs:1:41 Lid"),
            ("Lid<|Box>()", "near.cs:1:27 Box"),
            ("= |Kind.One", "near.cs:1:71 Kind"),
        ],
    );
}

#[test]
fn a_base_gives_its_inner_types() {
    let base = ("base.cs", "class Base : Root { protected class Lid { } } class Root { public class Box { } }");
    let text = "class Box { }
class Lid { }
class User : Base { Box box; Lid lid; class Inner { Lid deep; } }
class Other { Box box; }
interface IShape { }
class Round : IShape { IShape shape; }
";
    check(
        &[base],
        text,
        &[
            ("User : Base { |Box", "base.cs:1:73 Box"),
            ("|Lid lid", "base.cs:1:37 Lid"),
            ("|Lid deep", "base.cs:1:37 Lid"),
            ("Other { |Box", "a.cs:1:7 Box"),
            ("{ |IShape shape", "a.cs:5:11 IShape"),
        ],
    );
}

/// A package can have what a name means only where it is asked before the project.
#[test]
fn a_package_is_a_doubt_only_where_it_is_asked_first() {
    let kit = ("kit.cs", "namespace Kit { class Box { } class Tool { public static int Count; } }");
    let beside = "using Package; using Kit; class A { Box box; Outer all; }";
    check(&[kit], beside, &[("|Box box", "kit.cs:1:23 Box"), ("|Outer all", "External")]);
    let inside = "using Kit; namespace App { using Package; class A { Box box; Mine own; } class Mine { } }";
    let doubt = "one of kit.cs:1:23 Box";
    check(&[kit], inside, &[("|Box box", doubt), ("|Mine own", "a.cs:1:80 Mine")]);
    // A class from a package can have a member of the name, but hardly a type that code writes alone.
    let extended = "using Kit; class A(int size) : Outer { Box box; int Get() => Tool.Count + size + Gone; }";
    check(&[kit], extended, &[("|Box box", "kit.cs:1:23 Box"), ("|Tool.Count", "kit.cs:1:37 Tool")]);
    // `Tool` has nothing of this name, so the base has something else that is called `Tool`.
    let other = extended.replace("Tool.Count", "Tool.Other");
    check(&[kit], &other, &[("|Tool.Other", "External")]);
    check(&[kit], extended, &[("+ |size", "a.cs:1:24 size"), ("|Gone;", "External")]);
}

#[test]
fn parts_of_a_type_are_one() {
    let two = ("b/two.cs", "namespace App { partial class Box { class Lid { } } class User { Box box; } }");
    let text = "namespace App { partial class Box { Lid lid; } class Box<T> { } }";
    let now = Fixture::new(&[two, ("a.cs", text)]).now();
    assert_eq!(ask(&now, "b/two.cs", two.1, "|Box box"), ["a.cs:1:31 Box + b/two.cs:1:31 Box"]);
    assert_eq!(ask(&now, "a.cs", text, "|Lid lid"), ["b/two.cs:1:43 Lid"]);
    let uses = uses_of(&now, "a.cs", text, "class |Box {", Purpose::Read);
    assert_eq!(uses, ["b/two.cs:1:66 Box"]);
}

#[test]
fn a_name_has_one_spelling() {
    let text = "class @class { } class Use { @class one; void Go(int @in) { Do(@in); Do(\\u0069ndex: 1); int index; } }
[Shape(1, Name = 2)] class A { } [ShapeAttribute] class B { } class ShapeAttribute { }
";
    let shape = "a.cs:2:69 ShapeAttribute";
    check(&[], text, &[("{ |@class", "a.cs:1:7 class"), ("(|@in)", "a.cs:1:54 in")]);
    let first = |quote| {
        let now = Fixture::new(&[("a.cs", text)]).now();
        ask(&now, "a.cs", text, quote).swap_remove(0)
    };
    assert_eq!((first("[|Shape(1"), first("[|ShapeAttribute]")), (shape.into(), shape.into()));
}

#[test]
fn documentation_names_what_the_code_does() {
    let text = "/// <summary>See <see cref=\"Box\"/>, <see cref=\"Lid{T}\"/> and <c>Lid</c>.</summary>
/// <typeparam name=\"T\">size</typeparam>
class Use<T> {
  /// <param name=\"size\">Not <paramref name=\"other\"/>.</param>
  /// <exception cref=\"T:System.Exception\"/>
  void Go(int size) { }
}
class Box { } class Lid<T> { }
";
    check(
        &[],
        text,
        &[
            ("cref=\"|Box", "a.cs:8:7 Box"),
            ("cref=\"|Lid{", "a.cs:8:21 Lid and External"),
            ("name=\"|T\"", "a.cs:3:11 T"),
            ("name=\"|size", "a.cs:6:15 size"),
            ("name=\"|other", "NotAReference"),
        ],
    );
    // Behind `{T}` can stand a type or a function.
    let both = "/// <see cref=\"Make{T}\"/> <see cref=\"Make{T}(int)\"/> <see cref=\"Lid{T}\"/>
class Use { void Make<T>(int by) { } } class Lid<T> { } class Lid { }\n";
    assert_eq!(listed(&[], both, "void |Make").len(), 2);
    assert_eq!(listed(&[], both, "class |Lid<"), ["a.cs:1:65 Lid"]);
    // A base from a package can have members, but no type or method that documentation would mean first.
    let above = "class Use : Missing { /// <see cref=\"|Make{T}\"/> <see cref=\"Use.|Make{T}\"/> <see cref=\"|Lid{T}\"/> <param name=\"|at\"/>
int this[int at] => 1; void Make<T>(int by) { } } class Lid<T> { }\n";
    check(
        &[],
        &above.replace('|', ""),
        &[
            ("cref=\"|Make", "Unresolved(Unsupported) and a.cs:2:29 Make"),
            ("Use.|Make", "Unresolved(Unsupported) and a.cs:2:29 Make"),
            ("cref=\"|Lid", "a.cs:2:57 Lid and External"),
            ("name=\"|at", "a.cs:2:14 at"),
        ],
    );
    // `Open{T}` makes up the name for the types behind it.
    let made = "class Use<T> { /// <see cref=\"Open{T}(T, Lid)\"/>\nvoid Go() { } void Open<U>(U one, Lid two) { } T own; } class Lid { }\n";
    assert_eq!(listed(&[], made, "class Use<|T>"), ["a.cs:2:48 T"]);
}

/// The words of a part that the build leaves out can be anything there.
#[test]
fn what_a_build_leaves_out_is_a_doubt() {
    let text = "class Box { } class Lid { }
class Use {
#if NET8_0_OR_GREATER
  Box one;
#else
  Lid two; string text = \"Box\";
#endif
#if DEBUG
  Lid three;
#endif
}
";
    let now = Fixture::new(&[("a.cs", text)]).now();
    let uses = |quote| uses_of(&now, "a.cs", text, quote, Purpose::Read);
    let own = uses("class |Box");
    // The word in the string counts too: nobody reads there, so nobody knows that it is one.
    assert!(own[0] == "a.cs:4:3 Box" && own.iter().skip(1).all(|doubt| doubt.contains("a.cs:6:27 Box")), "{own:?}");
    let lid = uses("class |Lid");
    assert!(!lid.is_empty() && lid.iter().all(|doubt| doubt.starts_with("OpenUse")), "{lid:?}");
    assert!(["a.cs:6:3", "a.cs:9:3"].iter().all(|at| lid.iter().any(|doubt| doubt.contains(at))), "{lid:?}");
}

/// The arm that is read can end the function, and then the other one stands behind it. It belongs to the function all the same.
#[test]
fn an_arm_behind_the_end_of_a_function_is_a_part_of_it() {
    let is_open = |text: &str, quote: &str| {
        let now = Fixture::new(&[("a.cs", text)]).now();
        uses_of(&now, "a.cs", text, quote, Purpose::Read).iter().any(|each| each.starts_with("OpenUse"))
    };
    let arms = |one: &str, other: &str| format!("#if NET8_0_OR_GREATER\n{one}\n#else\n{other}\n#endif\n");
    for (one, other) in [("size;", "size + 1;"), ("size + 1;", "\n#if OLD\nsize;\n#else\n-size;\n#endif")] {
        let text = format!("class Use {{\n int Go(int size) =>\n{}\n}}\n", arms(one, other));
        assert!(is_open(&text, "int |size"), "{text}");
    }
    let made = format!("class Use {{\n T[] Go<T>() =>\n{}\n}}\n", arms("null;", "new T[0];"));
    assert!(is_open(&made, "Go<|T>"));
    // Another function with the same name for a parameter has nothing to do with it.
    let two =
        format!("class Use {{\n int Own(int size) => size;\n int Go(int size) =>\n{}\n}}\n", arms("size;", "-size;"));
    assert!(!is_open(&two, "Own(int |size"));
    // An arm between two functions belongs to neither.
    let between = format!("class Use {{\n int Own(int size) => size;\n{}\n}}\n", arms("int a;", "int size;"));
    assert!(!is_open(&between, "Own(int |size"));
}

/// So it is where the arm also has what makes the name known, or a sign in front of it.
#[test]
fn no_word_of_an_unread_part_is_settled() {
    let kit =
        "namespace App.Old { public static class Kit { public static int Run() => 1; public static int @event; } }";
    let uses = |user: &str, quote: &str| {
        let now = Fixture::new(&[("kit.cs", kit), ("user.cs", user)]).now();
        uses_of(&now, "kit.cs", kit, quote, Purpose::Read)
    };
    let user = "#if NETFRAMEWORK\nusing App.Old;\nclass User { int Go() => Kit.Run() + it.@event; }\n#endif\n";
    for (quote, at) in [("class |Kit", "3:26 Kit"), ("|Run", "3:30 Run"), ("|@event", "3:42 event")] {
        assert_eq!(uses(user, quote), [format!("OpenUse(Unsupported) user.cs:{at}")], "{quote}");
    }
    // Nobody can tell which arm counts, so none of them does.
    let deep = format!(
        "#if {}NET\nclass One {{ int it = Kit.Run(); }}\n#else\nclass Two : Kit {{ }}\n#endif\n",
        "(".repeat(99)
    );
    let own = uses(&deep, "class |Kit");
    assert_eq!(own, ["OpenUse(Unsupported) user.cs:2:22 Kit", "OpenUse(Unsupported) user.cs:4:13 Kit"]);
    // What the text says about a symbol itself comes first, also behind a byte order mark.
    let user = "#define OLD\n#undef NET\n#if NET || !OLD\nusing Gone;\n#else\nusing App.Old;\n#endif\nclass User { int Go() => Kit.Run(); }\n";
    assert_eq!(uses(user, "|Run"), ["user.cs:8:30 Run"]);
    let marked = "\u{feff}#if NET\nclass User { int Go() => App.Old.Kit.Run(); }\n#else\nclass User { int Go() => Run(); }\n#endif\n";
    assert_eq!(uses(marked, "|Run"), ["user.cs:2:38 Run", "OpenUse(Unsupported) user.cs:4:26 Run"]);
}

const FIRST: &str = "using Kit; namespace App; partial class Box { Tool tool; Lid lid; }";
const KIT: &str = "namespace Kit; public class Tool { }";

/// A change of what other files say about names reaches exactly the files that asked.
#[test]
fn an_update_gives_what_a_fresh_build_gives() {
    let files = [
        ("a.cs", FIRST),
        ("kit/tool.cs", KIT),
        ("user.cs", "class User : App.Box { Lid lid; Tool tool; Kit.Tool other; Saw saw; }"),
        ("app/.csproj", "Kit\nstatic Kit.Tool"),
        ("app/own.cs", "class Own { Tool tool; Grip grip; Saw saw; }"),
    ];
    let mut project = Fixture::new(&files);
    let steps: [(&str, &[Option<&str>]); 6] = [
        // A `using` comes, goes and leads elsewhere.
        ("a.cs", &[Some("namespace App; partial class Box { Tool tool; Lid lid; }"), Some(FIRST)]),
        // A second part brings a base and an inner type.
        (
            "app/two.cs",
            &[Some("namespace App; partial class Box : Lids { } class Lids { public class Lid { } }"), None],
        ),
        // One `global using` holds for its project, and another project has none of it.
        ("all.cs", &[Some("global using Kit; global using Saw = Kit.Tool;"), None]),
        ("app/all.cs", &[Some("global using Kit.More;"), None]),
        // The namespace loses its last file and gets another one.
        ("kit/tool.cs", &[None, Some("namespace Kit { class Tool { public class Grip { } } class Saw { } }")]),
        ("app/.csproj", &[Some("Kit.More"), None, Some("Kit")]),
    ];
    for (path, texts) in steps {
        for text in texts {
            everything(&project.now());
            project.edit(path, *text);
            assert_eq!(everything(&project.now()), everything(&project.fresh()), "{path} {text:?}");
        }
    }
}

/// Thousands of files can stand in one namespace, and a `using` of it asks for no more than the names that a file writes.
#[test]
fn a_new_file_in_a_namespace_is_news_for_those_who_miss_its_names() {
    let mut files: Vec<_> =
        (0..20).map(|at| (format!("u{at}.cs"), format!("using Kit; class U{at} {{ Tool tool; }}"))).collect();
    files.push(("kit.cs".into(), KIT.into()));
    files.push(("late.cs".into(), "using Kit; class Late { Later later; }".into()));
    let files: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    let mut project = Fixture::new(&files);
    everything(&project.now());
    project.edit("kit/more.cs", Some("namespace Kit; class More { }"));
    assert_eq!(project.last.dropped_results, 0);
    everything(&project.now());
    project.edit("kit/later.cs", Some("namespace Kit; class Later { }"));
    assert_eq!(project.last.dropped_results, 1);
}

#[test]
fn what_a_loop_goes_over_does_not_see_its_variable() {
    let text = "class Box { Box each; void Go(Box all) { foreach (var all2 in all) { Use(all2); }
  foreach (var item in Get(out var item2)) { Use(item2); }
  { var it = 1; foreach (var one in Get(it)) { var other = one; } }
} }
";
    check(&[], text, &[("Use(|all2", "a.cs:1:55 all2"), ("Use(|item2", "a.cs:2:36 item2"), ("Get(|it", "a.cs:3:9 it")]);
    let shadow = "class Box { void Go(Box value) { foreach (var value in value.Items) { Use(value); } } }\n";
    check(&[], shadow, &[("in |value", "a.cs:1:25 value"), ("Use(|value", "a.cs:1:47 value")]);
}

/// Asks which places a list of uses has. The last item is empty if they are all.
pub(super) fn listed(files: &[(&str, &str)], text: &str, quote: &str) -> Vec<String> {
    let files: Vec<_> = files.iter().copied().chain([("a.cs", text)]).collect();
    let text = files.iter().find(|(_, text)| text.contains(&quote.replacen('|', "", 1))).unwrap();
    uses_of(&Fixture::new(&files).now(), text.0, text.1, quote, Purpose::Read)
}

#[test]
fn a_list_knows_what_else_can_be_meant() {
    // A record has a property for each parameter.
    let record = "/// <param name=\"Size\">How much.</param>
record Pair(int Size) { int Twice(Pair other) => other.Size; }
class Decoy { int Size; int Get() => Size; }
";
    let found = listed(&[], record, "Pair(int |Size");
    assert!(found.contains(&"a.cs:1:18 Size".to_string()), "{found:?}");
    assert!(found.contains(&"a.cs:2:56 Size".to_string()), "{found:?}");
    // In front of a dot, a name can mean a field or its type.
    let both = "class Size { static int Empty; } class Box { Size Size; int Get() => Size.Empty; }\n";
    assert_eq!(listed(&[], both, "class |Size"), ["a.cs:1:46 Size", "a.cs:1:70 Size"]);
    // The one of a type is what its documentation names, also where a field has the name.
    let plain = "/// <param name=\"size\">How much.</param>\nclass Box(int size) { int size = size; }\n";
    assert_eq!(listed(&[], plain, "Box(int |size"), ["a.cs:1:18 size", "a.cs:2:34 size"]);
    // `new Box()` runs one of them, and an abstract function is none of another one.
    let maker = "abstract class Box { public Box() { } public abstract int Get(int at); int Get() => 1; Box Make() => new Box(); }\n";
    assert_eq!(listed(&[], maker, "public |Box()").len(), 1);
    check(&[], maker, &[("abstract int |Get", "a.cs:1:59 Get"), ("int |Get()", "a.cs:1:76 Get")]);
    // Every value of an outside type can have the function, but none has an ordinary one.
    let more = "static class More { public static int Last(this DateTime it, int by) => by; static int First(int by) => by; }\n";
    let user = "class User { void Go(DateTime at) { at.Last(by: 1); at.First(by: 1); } }\n";
    assert_eq!(listed(&[("more.cs", more)], user, "int |Last"), ["a.cs:1:40 Last"]);
    assert_eq!(listed(&[("more.cs", more)], user, "it, int |by"), ["more.cs:1:73 by", "a.cs:1:45 by"]);
    assert_eq!(listed(&[("more.cs", more)], user, "int |First"), [""; 0]);
    // A type of a package gives back what it is given.
    let carried = "class Rule { public int Size; } class Use { void Go(List<Rule> all, List<int> none, dynamic any) {
  all[0].Size = 1; foreach (var each in all) { each.Size = 1; }
  none.Size = 1; none.Select(at => new Rule()).Size = 1; any.Size = 1;
} }\n";
    let found = listed(&[], carried, "int |Size");
    assert_eq!(found, ["a.cs:2:10 Size", "a.cs:2:53 Size", "OpenUse(UnknownReceiver) a.cs:3:62 Size"]);
}

#[test]
fn the_parts_of_a_type_share_its_parameters() {
    let other = "namespace Kit; partial class Box<T> { T last; } class Lid<T> { T own; }\n";
    let text = "namespace Kit; partial class Box<T> : Base<T> { T first; } class Sub : Box<int> { T none; }\n";
    check(
        &[("other.cs", other)],
        text,
        &[("Base<|T", "a.cs:1:34 T"), ("{ |T first", "a.cs:1:34 T"), ("|T none", "External")],
    );
    let uses = ["a.cs:1:44 T", "a.cs:1:49 T", "other.cs:1:39 T"];
    assert_eq!(listed(&[("other.cs", other)], text, "partial class Box<|T> : "), uses);
    assert_eq!(listed(&[("other.cs", other)], text, "class Lid<|T"), ["other.cs:1:64 T"]);
}

/// A project file can bring names to all of its files, some of them only to some builds.
#[test]
fn a_project_file_brings_names() {
    let kit = (
        "kit.cs",
        "namespace Kit { class Tool { } class Box { public class Lid { } } } namespace More { class Saw { } class Box { } }",
    );
    let text = "class User { Tool tool; Saw saw; Lid lid; Box box; Gone gone; Short own; }\n";
    let found = |usings: &str| {
        let now = Fixture::new(&[(".csproj", usings), kit, ("a.cs", text)]).now();
        ["|Tool tool", "|Saw saw", "|Lid lid", "|Box box", "|Gone", "|Short"]
            .map(|quote| ask(&now, "a.cs", text, quote).join(" "))
    };
    let (tool, lid) = ("kit.cs:1:23 Tool", "kit.cs:1:57 Lid");
    let (first, second) = ("kit.cs:1:38 Box", "kit.cs:1:106 Box");
    assert_eq!(found(""), ["External"; 6]);
    assert_eq!(found("Kit\nstatic Kit.Box"), [tool, "External", lid, first, "External", "External"]);
    // Another build can have a `using` more, so whatever nothing else brings stays open.
    let open = "Unresolved(Unsupported)";
    assert_eq!(found("Kit\n?More\n?static Kit.Box"), [tool, open, open, first, open, open]);
    assert_eq!(found("More\nShort=Kit.Tool")[3..], [second, "External", "Unresolved(Unsupported)"]);
    // An alias that only some builds have leaves no other name open.
    assert_eq!(found("Kit\n?Short=Kit.Tool"), [tool, "External", "External", first, "External", open]);
    assert_eq!(
        found("Kit\n?"),
        [
            tool,
            "Unresolved(Unsupported)",
            "Unresolved(Unsupported)",
            first,
            "Unresolved(Unsupported)",
            "Unresolved(Unsupported)"
        ]
    );
}

/// The grammar has no node for `this`, so whatever stands beside it must not take its place.
#[test]
fn what_stands_beside_this_keeps_its_meaning() {
    let text = "record Box(int Wide) {
void Fill(int size, int part) {
var made = this with { Wide = size };
var picked = this switch { Box one => one, _ => null };
var several = new { All = this, part = size, size };
var asked = this?.Wide;
Fill(this, size);
}
void Fill(Box box, int size) { }
}
";
    let (size, part) = ("a.cs:2:15 size", "a.cs:2:25 part");
    check(
        &[],
        text,
        &[
            ("Wide = |size }", size),
            ("{ |Box one", "a.cs:1:8 Box"),
            ("=> |one", "a.cs:4:32 one"),
            ("part = |size, size", size),
            // A property of the new object as well.
            ("part = size, |size", "a.cs:2:15 size and a.cs:5:46 size"),
            ("this, |size)", size),
        ],
    );
    let now = Fixture::new(&[("a.cs", text)]).now();
    assert_eq!(uses_of(&now, "a.cs", text, "int |part", Purpose::Read), Vec::<String>::new(), "{part}");
}

/// A query can give a variable the name of what it comes from.
#[test]
fn what_a_query_takes_does_not_see_its_variable() {
    let text = "class Box { int[] all; int[] rest; void Fill() {
var found = from all in all where all > 1 let rest = rest[all] group all by rest into all select all;
var both = from one in all join all in all on one equals all select all;
} }
";
    let (all, rest) = ("a.cs:1:19 all", "a.cs:1:30 rest");
    let places = [
        ("from all in |all where", all),
        ("where |all", "a.cs:2:18 all"),
        ("= |rest[", rest),
        ("rest[|all]", "a.cs:2:18 all"),
        ("group |all", "a.cs:2:18 all"),
        ("by |rest", "a.cs:2:47 rest"),
        ("into all select |all", "a.cs:2:87 all"),
        ("one in |all", all),
        ("join all in |all", all),
        ("on |one", "a.cs:3:17 one"),
        ("equals |all", "a.cs:3:33 all"),
        ("equals all select |all", "a.cs:3:33 all"),
    ];
    check(&[], text, &places);
}

/// A class counts where code makes a value of it, also inside of itself.
#[test]
fn a_class_is_used_where_it_is_made() {
    let text = "class Box { public Box() { } public Box(int size) { } static Box Empty = new Box(); Box Next() => new Box(1); }";
    let now = Fixture::new(&[("a.cs", text)]).now();
    let at = ["a.cs:1:62 Box", "a.cs:1:78 Box", "a.cs:1:85 Box", "a.cs:1:103 Box"];
    assert_eq!(uses_of(&now, "a.cs", text, "class |Box", Purpose::Read), at);
}

/// Which files and packages a file depends on, each with the name that brings it. A `+` says that a `using` is needed.
fn depends(project: &Fixture, path: &str) -> Vec<String> {
    let now = project.now();
    let file = file_id(&now, path);
    let mut found = dependencies(&now, &[file], 1);
    let each = found.remove(&file).unwrap().into_iter().map(|each| {
        let target = match each.target {
            ImportTarget::File(file) => now.file(file).path["/p/".len()..].to_string(),
            other => format!("{other:?}"),
        };
        format!("{target} {}{}", if each.is_brought { "+" } else { "" }, each.from)
    });
    each.collect()
}

/// Nobody imports a file, so what its names mean says on which it depends. A `using` that nobody needs says nothing.
#[test]
fn a_file_depends_on_what_its_names_mean() {
    let user = "using System.Text; using Kit; using Kit.Unused; using Text = System.Text.Json.JsonElement; using Lid = Kit.Lid;
namespace App.Core;
/// <summary>Like <see cref=\"Told\"/>.</summary>
class User { Box box; Near near; Lid lid; Half half; Plain plain; void Go() { box.Open(); box.Open(); } }";
    let mut project = Fixture::new(&[
        ("app/user.cs", user),
        ("kit/box.cs", "namespace Kit; public class Box { public void Open() { } }"),
        ("kit/lid.cs", "namespace Kit; public class Lid { }"),
        ("kit/told.cs", "namespace Kit; public class Told { }"),
        ("kit/unused.cs", "namespace Kit.Unused; public class Unused { }"),
        ("app/near.cs", "namespace App.Core; class Near { }"),
        ("app/half1.cs", "namespace App; partial class Half { }"),
        ("app/half2.cs", "namespace App; partial class Half { }"),
        ("app/plain.cs", "class Plain { }"),
    ]);
    let packages = ["Outside +System.Text", "Outside +System.Text.Json.JsonElement"];
    let lid = "kit/lid.cs +Kit";
    let files =
        ["kit/box.cs +Kit", "app/near.cs App.Core", "app/half1.cs App", "app/half2.cs App", "app/plain.cs Plain"];
    assert_eq!(depends(&project, "app/user.cs"), [&packages[..], &[lid], &files[..]].concat());
    // An edit elsewhere moves what a name means, and the file says something new without a change of its own.
    let before = project.now();
    project.edit("app/near.cs", Some("namespace App.Core; class Far { }"));
    project.edit("app/other.cs", Some("namespace App; class Near { }"));
    let (now, user) = (project.now(), file_id(&project.now(), "app/user.cs"));
    dependencies(&before, &[user], 1);
    assert_eq!(now.news_since(&before, [user].into_iter()), [user]);
    assert!(depends(&project, "app/user.cs").contains(&"app/other.cs App".to_string()));
}

/// The edges of a function: a constructor counts for its type, an alias for what it stands for, and a type of another file
/// is a relation. Documentation runs nothing.
#[test]
fn a_graph_holds_what_a_reader_can_list() {
    let user = "using Lid = Kit.Box;
class User { User() { Fill(); } void Fill() { new Lid(); Kit.Color shade; }
/// <summary><see cref=\"Kit.Color\"/></summary>
void Told() { } }";
    let kit = "namespace Kit; public class Box { public Box() { } } public enum Color { Red }";
    let now = Fixture::new(&[("a.cs", user), ("kit.cs", kit)]).now();
    let name = |at: Declared| {
        let facts = now.facts(at.file).unwrap();
        format!("{:?} {}", facts.decls[at.decl].kind, facts.text(facts.decls[at.decl].name))
    };
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let edges = graph.edges.iter().map(|edge| format!("{} {:?} {}", name(edge.from), edge.label, name(edge.to)));
    let mut edges: Vec<_> = edges.collect();
    edges.sort();
    let expected = [
        "Class User Calls Function Fill",
        "Function Fill Instantiates Class Box",
        "Function Fill MemberOf Class User",
        "Function Fill Uses Class Box",
        "Function Fill Uses Enum Color",
        "Function Told MemberOf Class User",
    ];
    assert_eq!(edges, expected);
}

/// A member belongs to every part of its type, also to one that another file adds later.
#[test]
fn a_member_belongs_to_each_part_of_its_type() {
    let part = |name: &str| {
        format!("namespace Kit; partial class Box {{ void {name}() {{ }} }} class Decoy {{ void {name}() {{ }} }}")
    };
    let members = |now: &Generation| {
        let graph = graph(now, now.listed(), Extent::All, 1);
        let name = |at: Declared| {
            let facts = now.facts(at.file).unwrap();
            format!("{} {}", now.file(at.file).path.trim_start_matches("/p/"), facts.text(facts.decls[at.decl].name))
        };
        let of_box =
            graph.edges.iter().filter(|edge| edge.label == EdgeLabel::MemberOf && name(edge.to).ends_with("Box"));
        let mut all: Vec<_> = of_box.map(|edge| format!("{} of {}", name(edge.from), name(edge.to))).collect();
        all.sort();
        all
    };
    let mut project = Fixture::new(&[("a.cs", &part("One")), ("b.cs", &part("Two"))]);
    let two = ["a.cs One of a.cs Box", "a.cs One of b.cs Box", "b.cs Two of a.cs Box", "b.cs Two of b.cs Box"];
    assert_eq!(members(&project.now()), two);
    project.edit("c.cs", Some("namespace Kit; partial class Box { }"));
    assert_eq!(members(&project.now()).len(), 6);
    project.edit("c.cs", None);
    assert_eq!(members(&project.now()), two);
}

/// Somebody changed the parameters. The old calls still lead to the method, but nothing runs there.
#[test]
fn a_call_with_wrong_arguments_is_no_call() {
    let user =
        "class Box { void Fill(int by) { } void Two(int by) { } void Go(Box box) { Fill(); box.Fill(); box.Two(1); } }";
    let now = Fixture::new(&[("a.cs", user)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let calls = graph.edges.iter().filter(|edge| edge.label == EdgeLabel::Calls);
    let called: Vec<_> = calls.map(|edge| edge.to.get(&now).unwrap().span.start as usize).collect();
    assert_eq!(called, [user.find("Two").unwrap()]);
    assert_eq!(uses_of(&now, "a.cs", user, "void |Fill", Purpose::Read), ["a.cs:1:75 Fill", "a.cs:1:87 Fill"]);
}

/// The grammar takes this word of the language for the name of a parameter.
#[test]
fn a_list_of_any_arguments_has_no_name() {
    let text = "class Use { static int Any(__arglist) => 1; int Go() => Any(__arglist(1, 2)); }";
    check(&[], text, &[("Any(|__arglist)", "NotAReference"), ("=> |Any", "a.cs:1:24 Any")]);
}

/// Code writes the name of a type to run one of its constructors, and the number of arguments says which one.
#[test]
fn a_constructor_has_the_places_that_run_it() {
    let text = "/// <see cref=\"Box.Box(int)\"/>
class Box {
public Box(int size) { }
public Box() { }
static Box() { } ~Box() { }
Box One() =>
new Box(1);
object None() =>
new Box();
}
[Mark(1)]
class Row(int by) {
public Row() : this(1) { }
object One() =>
new Row(1);
object None() =>
new Row();
}
class MarkAttribute : System.Attribute {
public MarkAttribute(int by) { } }
class Open {
public Open(int by) { }
public Open(string by) { }
object One() =>
new Open(1);
}";
    let own = |quote| listed(&[], text, quote);
    assert_eq!(own("|Box(int size)"), ["a.cs:1:20 Box", "a.cs:7:5 Box"]);
    assert_eq!(own("public |Box()"), ["a.cs:9:5 Box"]);
    assert_eq!(own("static |Box()"), [""; 0]);
    assert_eq!(own("~|Box()"), [""; 0]);
    assert_eq!(own("public |Row()"), ["a.cs:17:5 Row"]);
    assert_eq!(own("public |MarkAttribute"), ["a.cs:11:2 Mark"]);
    assert_eq!(own("|Open(int by)"), ["OpenUse(SeveralMembers) a.cs:25:5 Open"]);
}

/// What nobody can read about a project hides neither a type that .NET certainly has nor anything that an interface has.
#[test]
fn an_unread_source_of_a_project_leaves_little_open() {
    let text = "using System; interface IOwn { } class Size : IGone, IComparable { int Get() => Get(1); int Get(int by) => 1; }
class Other : Gone { int Get() => Get(1); } class Far { int Get(int by) => 1; IComparable own; Kind kind; }";
    let files = [(".csproj", "?"), ("a.cs", text)];
    let now = Fixture::new(&files).now();
    let of = |quote: &str| ask(&now, "a.cs", text, quote).join(" ");
    assert_eq!(of("=> |Get(1); int"), "a.cs:1:93 Get");
    assert_eq!([of("|IComparable own"), of("|Kind kind")], ["External", "Unresolved(Unsupported)"]);
    // Only what `Gone` is can matter for another type.
    assert_eq!(listed(&files[..1], text, "Far { int |Get"), ["OpenUse(Unsupported) a.cs:2:35 Get"]);
}

/// The first base of a class can be a class, whatever its name is. A package has none that is spelled like an interface. If
/// nobody can read a part of the project, only the place, a declaration or .NET itself proves that a base is an interface.
#[test]
fn only_a_proven_interface_leaves_the_names_around_a_class_certain() {
    let outer = "class Outer { static int Fill(int by) => by;";
    let own = "interface IOwn { } class IClass { } class IFull { public static int Fill(int by) => 2; }";
    // In a project of which everything is read, and in one with a source that nobody can read.
    let is_certain = |using: &str, kind: &str, bases: &str| {
        let text = format!("{using}\n{outer} {kind} Inner : {bases} {{ int Go() => Fill(1); }} }}");
        ["", "?"].map(|project| {
            let now = Fixture::new(&[(".csproj", project), ("own.cs", own), ("a.cs", &text)]).now();
            let found = ask(&now, "a.cs", &text, "=> |Fill(1)");
            assert_eq!(bases == "IFull", found == ["own.cs:1:69 Fill"], "{bases} {found:?}");
            found == ["a.cs:2:26 Fill"]
        })
    };
    let proven = [
        ("using System;", "class", "IComparable"),
        ("using System;", "class", "IEquatable<Outer>"),
        ("", "class", "System.IComparable"),
        ("using System.Collections.Generic;", "record", "IEnumerable<int>"),
        ("", "class", "IOwn"),
        ("", "class", "IOwn, IGone"),
        ("", "class", "IClass, IGone"),
        ("", "struct", "IGone"),
        ("", "record struct", "IGone, IFar"),
    ];
    for (using, kind, bases) in proven {
        assert_eq!(is_certain(using, kind, bases), [true, true], "{using} {kind} {bases}");
    }
    for (kind, bases) in
        [("class", "IGone"), ("class", "IGone, IOwn"), ("class", "Far.IGone<int>"), ("record", "IComparable")]
    {
        assert_eq!(is_certain("", kind, bases), [true, false], "{kind} {bases}");
    }
    for bases in ["IPv4InterfaceProperties", "Gone", "IFull"] {
        assert_eq!(is_certain("using System.Net.NetworkInformation;", "class", bases), [false, false], "{bases}");
    }
}

/// A method that only another build has can be nearer than the one that this build has. Then a call can run either.
#[test]
fn a_call_can_run_what_another_build_declares_nearer() {
    let user = "partial class Outer { static int Fill(int by) => by; partial class Inner { int Go() => Fill(1); } }";
    let part = |arm: &str, rest: &str| {
        format!("partial class Outer {{ partial class Inner {{\n#if OLD\n{arm}\n#endif\n{rest} }} }}")
    };
    let mut project = Fixture::new(&[("a.cs", user), ("part.cs", &part("", ""))]);
    let mut is_certain = |arm: &str, rest: &str| {
        everything(&project.now());
        project.edit("part.cs", Some(&part(arm, rest)));
        assert_eq!(everything(&project.now()), everything(&project.fresh()), "{arm}");
        ask(&project.now(), "a.cs", user, "=> |Fill(1)") == ["a.cs:1:34 Fill"]
    };
    let callable = [
        "int Fill(int by) => 1;",
        "static List<int> Fill<T>(T by) { }",
        "(int, int) Fill(int by) => (1, 2);",
        "string?[] Fill(int by) => null;",
        "/// Calls it if (nobody\n[Mark(1)]\nstatic int // if\n  Fill(int by) => 1;",
        "string at = \"http://a.b/(\"; int Fill(int by) => 1;",
        "Action<int> Fill;",
        "event Handler Fill;",
        "Handler Fill { get; }",
        "dynamic Fill = 1;",
        "void Other() { } int Fill(int by) { return by; }",
        "#if NET\nint Fill(int by) => 1;\n#endif",
        "int other = 1;\n#else\nint own;\n#endif\n#if OLDER\nint Fill(int by) => 1;",
    ];
    for arm in callable {
        assert!(!is_certain(arm, "int Fill;"), "{arm}");
    }
    let others = [
        "int Fill;",
        "int Fill { get; }",
        "string Fill = \"\";",
        "int[] Fill;",
        "class Fill { }",
        "record Fill(int By);",
        "int Other() => Fill(1);",
        "int other = 1 +\n  Fill(1);",
        "void Other() {\n  if (true)\n    Fill(1);\n  return Fill(1);\n}",
        "[Mark(Fill)] void Other(Action Fill) { }",
        "// Calls Fill(1) twice.",
    ];
    for arm in others {
        assert!(is_certain(arm, "int Fill;"), "{arm}");
    }
}

/// The same for a function inside of a method. One that this build has as well is no other one.
#[test]
fn a_call_can_run_a_function_that_another_build_declares_in_the_method() {
    let of = |arm: &str, quote: &str| {
        let text = format!("class Box {{ int Fill(int by) => by; int Go() {{\n#if OLD\n{arm}\n#endif\nreturn Fill(1); }} int Far() => Fill(2); }}");
        ask(&Fixture::new(&[("a.cs", &text)]).now(), "a.cs", &text, quote) == ["a.cs:1:17 Fill"]
    };
    assert!(!of("int Fill(int by) => 1;", "return |Fill(1)"));
    assert!(!of("var Fill = Make();", "return |Fill(1)"));
    assert!(of("int Fill(int by) => 1;", "=> |Fill(2)"));
    for call in [
        "Fill(3);",
        "if (true) Fill(3);",
        "for (;;)\n  Fill(3);",
        "again: Fill(3);",
        "Use();\nFill(3);",
        "await Fill(3);",
    ] {
        assert!(of(call, "return |Fill(1)"), "{call}");
    }
    let both = "class Box { int Fill(int by) => by; int Go() { int Fill(int by) => 2;\n#if OLD\nint Fill(int by) => 1;\n#endif\nreturn Fill(1); } }";
    assert_eq!(ask(&Fixture::new(&[("a.cs", both)]).now(), "a.cs", both, "return |Fill(1)"), ["a.cs:1:52 Fill"]);
}
