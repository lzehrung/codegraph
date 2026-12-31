//! Which places a new name in C# reaches, and what stands against one.

use std::collections::BTreeSet;

use super::support::{file_id, Fixture};
use crate::engine::answers::{rename_references, Declared, References};
use crate::engine::generation::Generation;

/// Asks to give another name to the first thing that is declared behind a `|`.
fn rename(files: &[(&str, &str)], new_name: &str) -> (std::sync::Arc<Generation>, Declared, References) {
    let plain: Vec<_> = files.iter().map(|(path, text)| (*path, text.replace('|', ""))).collect();
    let all: Vec<_> = plain.iter().map(|(path, text)| (*path, text.as_str())).collect();
    let now = Fixture::new(&all).now();
    let target = files.iter().find_map(|(path, text)| {
        let file = file_id(&now, path);
        let marks = text.match_indices('|').enumerate().map(|(count, (at, _))| (at - count) as u32);
        let decls = &now.facts(file).unwrap().decls;
        marks
            .into_iter()
            .find_map(|at| Some(Declared { file, decl: decls.iter().find(|(_, decl)| decl.span.start == at)?.0 }))
    });
    let target = target.expect("something is declared behind a mark");
    let found = rename_references(&now, target, new_name, 1);
    (now, target, found)
}

/// What stands against the new name, each with the text that follows its place.
fn refused(files: &[(&str, &str)], new_name: &str) -> Vec<String> {
    let (now, _, found) = rename(files, new_name);
    let told = found.doubts.iter().chain(&found.obstacles).map(|doubt| {
        let facts = now.facts(doubt.file).unwrap();
        let kind = format!("{:?}", doubt.kind);
        let kind = kind.split('(').next().unwrap();
        let text = doubt.at.map_or("", |at| facts.text(facts.uses[at].name));
        format!("{kind} {text}")
    });
    let told: BTreeSet<_> = told.collect();
    told.into_iter().collect()
}

/// The new name has to reach every place with a `|` in front, and no other one.
fn check(files: &[(&str, &str)]) {
    let (now, target, found) = rename(files, "Fresh");
    let shown = files.iter().map(|(path, text)| format!("{path}: {text}\n")).collect::<String>();
    assert_eq!(refused(files, "Fresh"), [""; 0], "in\n{shown}");
    let declared = std::iter::once(&target).chain(&found.twins).map(|each| {
        let facts = now.facts(each.file).unwrap();
        (each.file, facts.decls[each.decl].span.start)
    });
    let used = found.sites.iter().map(|site| (site.file, now.facts(site.file).unwrap().uses[site.at].span.start));
    let places: BTreeSet<_> = declared.chain(used).collect();
    let marked = files.iter().map(|(path, text)| {
        let mut shown = text.replace('|', "");
        let file = file_id(&now, path);
        let here = places.iter().filter(|(own, _)| *own == file);
        for (_, start) in here.rev() {
            shown.insert(*start as usize, '|');
        }
        shown
    });
    let expected: Vec<_> = files.iter().map(|(_, text)| text.to_string()).collect();
    assert_eq!(marked.collect::<Vec<_>>(), expected);
}

#[test]
fn members_that_share_a_slot_take_a_name_together() {
    let shape = "interface IShape { int |Area(); }
class Shape : IShape { public virtual int |Area() => 1; }
class Square : Shape { public override int |Area() => base.|Area(); public int Area(int by) => by; }
class Decoy { public int Area() => 1; }";
    let user = "class User { int Go(Square one, IShape two, Decoy three) => one.|Area() + two.|Area() + three.Area() + one.Area(1); }";
    check(&[("shape.cs", shape), ("a.cs", user)]);
    // Whichever of them somebody asks for.
    let square = "class Square : Shape { public override int |Area => 2; }";
    let above =
        "abstract class Shape : IShape { public abstract int |Area { get; } } interface IShape { int |Area { get; } }";
    check(&[("a.cs", square), ("shape.cs", above)]);
    // Only the last class brings the two together.
    let both = "class Base { public void |Run() { } } class Low : Base { } class Both : Low, IRun { } interface IRun { void |Run(); }
class Alone : IRun { void IRun.|Run() { } public void Run() { } }";
    check(&[("a.cs", both)]);
    // `new` begins another member, and so does one that nothing asks for.
    check(&[("a.cs", "class Up { public virtual void |Go() { } } class Low : Up { public new void Go() { } }")]);
    check(&[(
        "a.cs",
        "interface IGo { void |Go(int by); } class Low : IGo { public void |Go(int by) { } public void Go() { } }",
    )]);
}

#[test]
fn a_generic_slot_is_known_by_its_types() {
    let visit = "interface IVisitor<T> { T |Visit(Node node); T Visit(Leaf leaf); } class Node { } class Leaf { }
class Counter : IVisitor<int> { public int |Visit(Node node) => 1; public int Visit(Leaf leaf) => 2; }";
    check(&[("a.cs", visit)]);
    let store = "interface IStore<T> { void |Add2(T item); } class Users : IStore<string> { public void |Add2(string item) { } public void Add2(int item) { } }";
    check(&[("a.cs", store)]);
}

#[test]
fn a_type_takes_its_constructors_along() {
    let text = "/// <summary><see cref=\"|Box\"/>, <see cref=\"|Box.|Box(int)\"/> and <see cref=\"Box{T}\"/></summary>
public partial class |Box { static |Box() { } public |Box(int size) { } ~|Box() { }
string Name => nameof(|Box) + \"Box\"; |Box Make() => new |Box(1); |Box Short() => new(2); }
public partial class |Box { class Inner { } } class Box<T> { public Box() { } } class Low : |Box { Low() : base(1) { } |Box.Inner inner; }";
    check(&[("a.cs", text), ("b.cs", "namespace Other { class Box { public Box() { } } }")]);
    // Whoever asks at a constructor means the type.
    let text = "class Up<T> { public Up(int size) { } } class Low : Up<int> { public Low() : base(1) { } }";
    let (from_type, from_constructor) =
        (text.replace("class Up", "class |Up"), text.replace("public Up", "public |Up"));
    let places = |text: &str| {
        let (_, target, found) = rename(&[("a.cs", text)], "Fresh");
        assert!(found.is_complete() && found.obstacles.is_empty(), "{:?} {:?}", found.doubts, found.obstacles);
        let declared: BTreeSet<_> = std::iter::once(target).chain(found.twins).map(|each| each.decl.index()).collect();
        (declared, found.sites.iter().map(|site| site.at.index()).collect::<Vec<_>>())
    };
    assert_eq!(places(&from_type), places(&from_constructor));
    assert_eq!(places(&from_type).0.len(), 2);
}

#[test]
fn a_record_parameter_is_a_property_too() {
    let text = "record Row(int |Size, int Other) { int Twice => |Size * 2; }
class User { int Go(Row row) { var next = row with { |Size = 2 }; return new Row(|Size: 3, Other: 1).|Size + next.|Size; } }
record Decoy(int Size);";
    check(&[("a.cs", text)]);
}

#[test]
fn the_parts_of_a_method_take_a_name_together() {
    let one = "partial class Box { partial void |Fill(int size); void Go() => |Fill(1); }";
    check(&[("a.cs", one), ("b.cs", "partial class Box { partial void |Fill(int size) { } void Fill() { } }")]);
    // A label finds the parameter of one half, and the code the one of the other.
    let labels = "partial class Box { partial void Fill(int |size); void Go() => Fill(|size: 1); }";
    let body = "partial class Box { partial void Fill(int size) { Use(size); } void Pour(int |size) { } }";
    assert_eq!(refused(&[("a.cs", labels), ("b.cs", body)], "Fresh"), ["Linked Fill"]);
    check(&[("b.cs", body)]);
}

/// Where nobody asks for a type, the parts of a tuple take their names from what stands there, and an edit writes the old
/// one in front: `(size: width, 1)`.
#[test]
fn a_part_of_a_tuple_keeps_its_name() {
    let spelled = |text: &str| {
        check(&[("a.cs", text)]);
        rename(&[("a.cs", text)], "Fresh").2.shorthands.len()
    };
    assert_eq!(spelled("class Box { int Go(int |size) { var both = (|size, 1); return both.size; } }"), 1);
    // The type that is asked for has its own names, and so has whoever takes the tuple apart.
    assert_eq!(spelled("class Box { (int size, int) Go(int |size) => (|size, 1); }"), 0);
    assert_eq!(
        spelled("class Box { void Go(int |size) { var (one, two) = (|size, 1); (|size, one) = (two, |size); } }"),
        0
    );
    assert_eq!(spelled("class Box { int Go(int |size) => (|size, 1) switch { (2, 1) => 1, _ => |size }; }"), 0);
    let made = "class Box { public int |Size; } class User { object Go(Box box) => (box.|Size, 1); int All(Box box) { var both = (box.|Size, 1); return both.Item1; } }";
    assert_eq!(spelled(made), 0);
    let used = made.replace("both.Item1", "both.Size");
    assert_eq!(refused(&[("a.cs", &used)], "Fresh"), ["SharedToken Size"]);
}

#[test]
fn a_label_names_the_parameter_of_the_method_that_is_called() {
    let text = "class Up { public virtual void Go(int |by) { var next = |by; } }
class Low : Up { public override void Go(int by) { } void All(Up up, Low low) { up.Go(|by: 1); low.Go(by: 1); } }";
    check(&[("a.cs", text)]);
}

#[test]
fn what_others_look_for_by_its_name_keeps_it() {
    let one = |text: &str| refused(&[("a.cs", text)], "Fresh");
    // A form of the language runs it.
    assert_eq!(
        one("class Box { public void |Deconstruct(out int a, out int b) { a = b = 1; } }"),
        ["Fixed Deconstruct"]
    );
    assert_eq!(one("class Box { public Row |GetEnumerator() => null; } class Row { }"), ["Fixed GetEnumerator"]);
    assert_eq!(one("class Row { public bool |MoveNext() => false; public int Current => 1; }"), ["Fixed MoveNext"]);
    // `MoveNext` alone is an ordinary name.
    assert_eq!(one("class Row { public bool |MoveNext() => false; }"), [""; 0]);
    assert_eq!(
        one("static class More { public static int |Select(this Box box, int by) => by; } class Box { }"),
        ["Fixed Select"]
    );
    // A package or the platform asks for it.
    let disposes =
        "using System; class Box : IDisposable, IMissing { public void Dispose() { } public void |Close() { } }";
    assert_eq!(one(disposes), ["Outside Close"]);
    assert_eq!(
        one("using System; class Box : IDisposable { public void Dispose() { } public void |Close() { } }"),
        [""; 0]
    );
    let page = "class Page : Controller { public void |Index() { } private void Own() { } }";
    assert_eq!(one(page), ["Outside Index"]);
    assert_eq!(one(&page.replace('|', "").replace("Own", "|Own")), [""; 0]);
    // A string can say the name of a parameter to the compiler.
    let named = "class Box { [return: NotNullIfNotNull(\"text\")] string Go(string |text) => text; void Say(string text2) { var it = \"text2\"; } }";
    assert_eq!(one(named), ["Quoted "]);
    // A package looks for the value by the name of the parameter: `"/box/{id}"`. The first function here takes a number too.
    let route = "class Kit { int Add(int one, int two) => one; void Go() { Web.Map((int |id) => id); } }";
    assert_eq!(one(route), ["Outside Map"]);
    assert_eq!(one(&format!("{route} class Web {{ public static void Map(object it) {{ }} }}")), [""; 0]);
    // The name of an anonymous property comes from here.
    assert_eq!(one("class Box { int |Size; object Go() => new { Size }; }"), ["SharedToken Size"]);
    // The file of a project has it.
    let project =
        [("a.cs", "namespace Kit { class |Box { } class Lid { } }"), (".csproj", "static Kit.Box\nShort=Kit.Tool")];
    assert_eq!(refused(&project, "Fresh"), ["Configured Box"]);
}

/// A project with a serializer, ASP.NET or a mapper finds properties by their names, and nothing says which ones.
#[test]
fn what_code_can_look_up_keeps_its_name() {
    let box_ = "public enum Color { Red } public class Box { public int Size { get; set; } public int Wide; int own; internal int near;
public static int All; public void Go() { } public Color Tone; }";
    let refuses = |others: &[(&str, &str)]| {
        let all = ["Size", "Wide", "own", "near", "All", "Go", "Tone", "Red", "Box"];
        let is_refused = |name: &&str| {
            let marked = box_.replacen(&format!(" {name}"), &format!(" |{name}"), 1);
            let files: Vec<_> = [("box.cs", marked.as_str())].into_iter().chain(others.iter().copied()).collect();
            let told = refused(&files, "Fresh");
            assert!(told.iter().all(|each| each.starts_with("Exposed")), "{told:?}");
            !told.is_empty()
        };
        all.into_iter().filter(is_refused).collect::<Vec<_>>()
    };
    let public = ["Size", "Wide", "Tone", "Red"];
    assert_eq!(refuses(&[("a.cs", "using System; class Use { }")]), [""; 0]);
    for code in [
        "using System.Text.Json; class Use { }",
        "class Page : Microsoft.AspNetCore.Mvc.ControllerBase { }",
        "class ShopDb : DbContext { }",
        "static class Copy { static void To<T>(T it) { foreach (var each in typeof(T).GetProperties()) { } } }",
        "#if OLD\nusing System.Runtime.Serialization;\n#endif\n",
    ] {
        assert_eq!(refuses(&[("a.cs", code)]), public, "{code}");
    }
    assert_eq!(refuses(&[(".csproj", "System.Text.Json")]), public);
    // This only finds the names of enums, and a function of the project can do it for all of them.
    let parse =
        "using System; class Texts { static T Of<T>(string text) where T : struct, Enum => Enum.Parse<T>(text); }";
    assert_eq!(refuses(&[("a.cs", parse)]), ["Red"]);
    assert_eq!(refuses(&[("a.cs", "class Use { int Of(string text) => int.Parse(text); }")]), [""; 0]);
    // An object without a type is written for others. The names in a tuple are gone when the code runs.
    let made = |form: &str| {
        let text = format!(
            "using System.Text.Json; class Use {{ string Go() {{ if (true) {{ var it = {form}; }} return null; }} }}"
        );
        refused(&[("a.cs", &text)], "Fresh")
    };
    assert_eq!(made("new { |Size = 1 }"), ["Exposed Json"]);
    assert_eq!(made("(|Size: 1, Wide: 2)"), [""; 0]);
}

/// An attribute says that a tool or a package reads the member: Unity stores a field under its name, and the MVVM toolkit makes
/// `Title` from `_title`.
#[test]
fn an_attribute_keeps_the_name_of_its_member() {
    let refuses = |text: &str| {
        let told = refused(&[("a.cs", text)], "Fresh");
        assert!(told.iter().all(|each| each.starts_with("Exposed")), "{told:?}");
        !told.is_empty()
    };
    for text in [
        "class Mover { [SerializeField] private float |speed; }",
        "class Mover { [field: SerializeField] float |Speed { get; set; } }",
        "partial class Page { [Toolkit.ObservableProperty] private string |_title; }",
        "partial class Page { [RelayCommand] private void |Save() { } }",
        "class Clock { [DllImport(\"kernel32\")] static extern int |GetTickCount(); }",
    ] {
        assert!(refuses(text), "{text}");
    }
    for text in [
        "class Mover { private float |speed; [SerializeField] float other; }",
        "class Mover { [System.Obsolete, NonSerialized] public float |speed; }",
        "class Tests { [Fact] public void |Adds() { } }",
        "partial class Words { [GeneratedRegex(\"a\")] private static partial Regex |Word(); }",
        "class Clock { [DllImport(\"kernel32\", EntryPoint = \"GetTickCount\")] static extern int |Ticks(); }",
    ] {
        assert!(!refuses(text), "{text}");
    }
}

#[test]
fn a_new_name_must_not_mean_something_already() {
    // Only what kind of doubt it is: each has a place, but of either name.
    let to = |text: &str, name: &str| {
        let told = refused(&[("a.cs", text)], name);
        let kinds: BTreeSet<_> = told.iter().map(|each| each.split(' ').next().unwrap().to_string()).collect();
        kinds.into_iter().collect::<Vec<_>>().join(" ")
    };
    // A variable takes it over, or nothing does.
    let captured =
        "class Box { int |size; int Go(int width) => size + width; int Other() { int depth = 1; return depth; } }";
    assert_eq!(to(captured, "width"), "Captured");
    assert_eq!(to(captured, "depth"), "");
    let local = "class Box { int Size; int Go(int |by) => by + Size; int Other(int by) => by; }";
    assert_eq!(to(local, "Size"), "Captured");
    assert_eq!(
        to("class Box { int Go(int |by) { int size = by; return size; } int Other(int most) => most; }", "size"),
        "Captured"
    );
    // A namespace of the name comes before what `using static` brings.
    let brought = "namespace Kit { static class Tools { public static int |Run() => 1; } }
namespace App { using static Kit.Tools; class User { int Go() => Run(); } }";
    assert_eq!(to(brought, "Kit"), "Captured");
    assert_eq!(to(brought, "Far"), "");
    // The language makes one of these itself, and the other one is no name.
    assert_eq!(to("record Row(int |Size);", "Deconstruct"), "Taken");
    assert_eq!(to("class Box { int Go() { int |size = 1; return size; } }", "_"), "Taken");
    let parts =
        "partial record |Split(string Name); partial record Split { public int Size; } class Other { int Depth; }";
    assert_eq!([to(parts, "Name"), to(parts, "Size"), to(parts, "Depth")], ["Taken", "Taken", ""]);
    // A type around it, above it or below it has the name.
    let above = "class Up { public int Width; } class Low : Up { public int |Size; } class Other { public int Depth; }";
    assert_eq!(to(above, "Width"), "Taken");
    assert_eq!(to(above, "Depth"), "");
    assert_eq!(to("class Up { public int |Size; } class Low : Up { public int Width; }", "Width"), "Taken");
    assert_eq!(to("class Box { int |Size; }", "Box"), "Taken");
    // In a type, its members come before the parameters of its head, and a type parameter is known like a member.
    let head = "class Box(int |size) { int Read() => size; } class Other { int Depth; }";
    assert_eq!(to(head, "Read"), "Taken");
    assert_eq!(to(head, "Depth"), "");
    assert_eq!(to("class Box<|T> { int Size; } class Lid { int Depth; }", "Size"), "Taken");
    assert_eq!(to("class Box<|T> { int Size; } class Lid { int Depth; }", "Depth"), "");
    assert_eq!(to("class Box<T> { int |Size; }", "T"), "Taken");
    assert_eq!(to("class |Box<T> { }", "T"), "Taken");
    assert_eq!(to("class Box { void |Go<T>(T by) { } }", "T"), "Taken");
    assert_eq!(to("class Box { string |Say() => null; }", "ToString"), "Taken");
    // Another overload could run.
    let overload = "class Box { void |Fill(int size) { } void Pour(object any) { } void Go() { Fill(1); Pour(1); } }";
    assert_eq!(to(overload, "Pour"), "Taken");
    // A member counts before a function of the project that extends its type.
    let extension =
        "static class More { public static int |Last(this Box box) => 1; } class Box { public int First() => 2; }
class User { int Go(Box box) => box.Last(); }";
    assert_eq!(to(extension, "First"), "Captured");
    assert_eq!(to(extension, "Second"), "");
    // The namespace has a type of the name, or another one that both are in sight of.
    let beside = "namespace Kit { class |Box { } class Lid { } } namespace More { class Tool { } }
namespace App { using Kit; using More; class User { Box box; Tool tool; } } namespace Far { class Saw { } }";
    assert_eq!(to(beside, "Lid"), "Captured Taken");
    assert_eq!(to(beside, "Tool"), "Captured");
    assert_eq!(to(beside, "Saw"), "");
    // A namespace of the name would come before the type.
    assert_eq!(to(beside, "Far"), "Taken");
    // A label could then mean another function, or another label this one.
    let labels =
        "class Box { void Fill(int |size, int most = 1) { } void Go() { Fill(size: 1); } void Fill(int by) { } }";
    assert_eq!(to(labels, "by"), "Captured");
    let labels = "class Box { void Fill(int |size) { } void Go() { Fill(by: 1, most: 2); Pour(to: 1); } void Fill(int by, int most) { } void Pour(int to) { } }";
    assert_eq!(to(labels, "by"), "Captured");
    assert_eq!(to(labels, "to"), "");
}

/// A bare call finds a namespace of its name before what a `using static` further out brings.
#[test]
fn a_method_cannot_take_the_name_of_a_namespace_in_reach() {
    let kit = "namespace Kit; static class Tools { public static int |Run() => 1; }";
    let of = |user: &str, name: &str| refused(&[("kit.cs", kit), ("a.cs", user)], name);
    let user = "using static Kit.Tools; namespace App { class User { int Go() => Run(); } }";
    assert_eq!(of(user, "Kit"), ["Captured Run"]);
    assert_eq!(of("namespace App { using static Kit.Tools; class User { int Go() => Run(); } }", "Kit"), [""; 0]);
}

/// A call that passes over something of its name can run a method behind that. So nobody says that all uses of the method are
/// known, and it keeps its name.
#[test]
fn a_method_behind_something_of_its_name_keeps_it() {
    let arms = "\n#if OLD\nint Fill(int by) => 1;\n#else\nint Fill;\n#endif\n";
    let outer = |near: &str| {
        format!("class Host {{ static int |Fill(int by) => by; class Low {{ {near} int Go() => Fill(1); }} }}")
    };
    let above = |near: &str| {
        format!("class Up {{ public int |Fill(int by) => by; }} class Low : Up {{ {near} int Go() => this.Fill(1) + Fill(2); }}")
    };
    for near in ["int Fill;", "int Fill => 1;", "class Fill { }", arms] {
        for text in [outer(near), above(near)] {
            let told = refused(&[("a.cs", &text)], "Fresh");
            assert!(told.contains(&"OpenUse Fill".to_string()), "{text} {told:?}");
        }
    }
    let typed = "class Host { static int |Fill<T>(T by) => 1; class Low { int Fill(int by) => by; int Go() => Fill<int>(1); } }";
    assert_eq!(refused(&[("a.cs", typed)], "Fresh"), ["OpenUse Fill"]);
    // The field has no other use than its own, and a nearer method leaves nothing open.
    check(&[(
        "a.cs",
        "class Host { static int Fill(int by) => by; class Low { int |Fill; int Go() => Fill(1) + |Fill; } }",
    )]);
    check(&[("a.cs", "class Host { static int |Fill(int by) => |Fill(1); class Low { int Fill(int by) => by; int Go() => Fill(1); } }")]);
}
